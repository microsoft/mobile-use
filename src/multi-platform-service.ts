import { checkCancelled, MobileUseError, publicError } from "./errors.js";
import type { ErrorCode } from "./errors.js";
import {
  getIosErrorBinding,
  isManagedIosEndpointId,
  setupForIosDevices,
  setupForIosDoctor,
  setupForIosError,
  type IosSetupBinding,
} from "./ios/setup.js";
import type { IosRuntimeAction, IosRuntimeStatus } from "./ios/runtime.js";
import type {
  AndroidMobileService,
  AndroidPlatformDevices,
  AndroidPlatformDoctor,
  IosAppOperationResult,
  IosForegroundApp,
  IosInstalledApps,
  IosMobileService,
  IosPlatformDevices,
  IosPlatformDoctor,
  IosSelectedTarget,
  IosSetupMode,
  MobilePlatform,
  MultiPlatformDeviceList,
  MultiPlatformDoctor,
  MultiPlatformService,
  PlatformFilterOptions,
  TargetDisposition,
} from "./mobile-service.js";
import type { AndroidSetupGuidance } from "./prompts/android/setup.js";
import type { IosSetupGuidance } from "./prompts/multi-platform/ios-setup.js";
import {
  buildMultiPlatformSelectDeviceSetup,
  multiPlatformHostSetup,
  type MultiPlatformSetupGuidance,
} from "./prompts/multi-platform/setup.js";
import { phoneSetup, setupForDevices, setupForError } from "./setup.js";
import type {
  ActionResult,
  AdbServerResult,
  AppOperationResult,
  DeviceEndpoint,
  ForegroundApp,
  InstalledApps,
  ObservedScreen,
  PreparedGestures,
  PreparedTextInput,
  RecordingAction,
  RecordingResult,
  SelectedTarget,
  WakeResult,
} from "./types.js";

const MAX_RETIRED_TOKENS = 256;

const unconfiguredIosCodes = new Set<ErrorCode>([
  "IOS_RUNTIME_CONFIG_INVALID",
  "WDA_CONFIG_INVALID",
  "IOS_USB_UNAVAILABLE",
  "UNSUPPORTED_HOST",
]);

interface ActiveTokenRecord {
  platform: MobilePlatform;
  endpointId: string;
  deviceKey: string | null;
  iosManaged: IosSetupBinding;
}

interface RetiredTokenRecord {
  platform: MobilePlatform;
  iosManaged: IosSetupBinding;
}

export interface RoutedErrorContext {
  platform: MobilePlatform;
  iosManaged?: IosSetupBinding;
}

export interface MultiPlatformServiceOptions {
  hasExplicitIosConfig?: boolean;
}

const routedErrors = new WeakMap<MobileUseError, RoutedErrorContext>();

export function tagErrorPlatform(
  error: unknown,
  platform: MobilePlatform,
  iosManaged?: IosSetupBinding,
): MobileUseError {
  const failure = publicError(error);
  const existing = routedErrors.get(failure);
  const resolvedIosManaged =
    iosManaged ??
    existing?.iosManaged ??
    (platform === "ios" ? (getIosErrorBinding(error) ?? getIosErrorBinding(failure)) : undefined);
  routedErrors.set(failure, {
    platform,
    ...(resolvedIosManaged !== undefined ? { iosManaged: resolvedIosManaged } : {}),
  });
  return failure;
}

export function getRoutedErrorContext(error: unknown): RoutedErrorContext | undefined {
  return error instanceof MobileUseError ? routedErrors.get(error) : undefined;
}

export function getRoutedErrorPlatform(error: unknown): MobilePlatform | undefined {
  return getRoutedErrorContext(error)?.platform;
}

export class MultiPlatformFailureError extends MobileUseError {
  constructor(
    base: MobileUseError,
    readonly platforms: {
      android?: AndroidPlatformDoctor | AndroidPlatformDevices;
      ios?: IosPlatformDoctor | IosPlatformDevices;
    },
    readonly setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance,
  ) {
    super(
      base.code,
      base.message,
      base.remediation,
      base.retryable,
      base.actionMayHaveRun,
      base.visualGuard,
    );
    this.name = "MultiPlatformFailureError";
  }
}

function normalizeFilterArgs(
  optionsOrSignal?: PlatformFilterOptions | AbortSignal,
  maybeSignal?: AbortSignal,
): { platform: MobilePlatform | undefined; signal: AbortSignal | undefined } {
  if (optionsOrSignal instanceof AbortSignal) {
    return { platform: undefined, signal: optionsOrSignal };
  }
  return { platform: optionsOrSignal?.platform, signal: maybeSignal };
}

function rethrowIfAbortOrStop(error: unknown, signal?: AbortSignal): void {
  checkCancelled(signal);
  if (error instanceof MobileUseError && (error.code === "CANCELLED" || error.code === "SERVER_STOPPED")) {
    throw error;
  }
}

function normalizeEndpointPlatform(endpoint: DeviceEndpoint, platform: MobilePlatform): DeviceEndpoint {
  return endpoint.platform === platform ? endpoint : { ...endpoint, platform };
}

export class MultiPlatformMobileService implements MultiPlatformService {
  readonly platform = "multi-platform" as const;
  private readonly activeTokens = new Map<string, ActiveTokenRecord>();
  private readonly retiredTokens = new Map<string, RetiredTokenRecord>();
  private readonly pendingDisposed = new Map<string, { disposition: TargetDisposition; iosManaged?: IosSetupBinding }>();
  private inFlightSelections = 0;
  private readonly hasExplicitIosConfig: boolean;
  private stopped = false;

  constructor(
    private readonly androidService: AndroidMobileService,
    private readonly iosService: IosMobileService,
    options: MultiPlatformServiceOptions = {},
  ) {
    this.hasExplicitIosConfig = options.hasExplicitIosConfig ?? false;
    const previousAndroidDisposed = this.androidService.onTargetDisposed;
    this.androidService.onTargetDisposed = (token, disposition, meta) => {
      previousAndroidDisposed?.(token, disposition, meta);
      this.handleBackendTargetDisposed(token, "android", disposition, meta);
    };
    const previousIosDisposed = this.iosService.onTargetDisposed;
    this.iosService.onTargetDisposed = (token, disposition, meta) => {
      previousIosDisposed?.(token, disposition, meta);
      this.handleBackendTargetDisposed(token, "ios", disposition, meta);
    };
  }

  get iosManaged(): boolean {
    return this.iosService.iosRuntime !== undefined;
  }

  get defaultIosManaged(): boolean {
    return this.iosManaged && !Boolean(this.iosService.prefersExternalSetup);
  }

  get defaultIosMode(): IosSetupBinding {
    if (this.iosService.setupMode === "coredevice") {
      return "coredevice";
    }
    return this.defaultIosManaged;
  }

  private ensureRunning(signal?: AbortSignal): void {
    if (this.stopped) {
      throw new MobileUseError(
        "SERVER_STOPPED",
        "The mobile-use service has stopped.",
        "Restart the MCP server before continuing.",
      );
    }
    checkCancelled(signal);
  }

  private handleBackendTargetDisposed(
    token: string,
    platform: MobilePlatform,
    disposition: TargetDisposition,
    meta?: { iosManaged?: boolean; iosMode?: IosSetupMode },
  ): void {
    const metaBinding: IosSetupBinding | undefined = meta?.iosMode ?? meta?.iosManaged;
    if (disposition === "cleared") {
      this.activeTokens.delete(token);
      this.retiredTokens.delete(token);
      if (this.inFlightSelections > 0) {
        this.pendingDisposed.set(token, { disposition });
      }
      return;
    }
    const active = this.activeTokens.get(token);
    const retired = this.retiredTokens.get(token);
    if (active || retired) {
      this.recordRetired(
        token,
        platform,
        metaBinding ?? active?.iosManaged ?? retired?.iosManaged ?? false,
      );
    } else if (this.inFlightSelections > 0) {
      this.pendingDisposed.set(token, {
        disposition,
        ...(metaBinding !== undefined ? { iosManaged: metaBinding } : {}),
      });
    }
  }

  private recordRetired(token: string, platform: MobilePlatform, iosManaged: IosSetupBinding = false): void {
    this.activeTokens.delete(token);
    this.retiredTokens.delete(token);
    this.retiredTokens.set(token, { platform, iosManaged });
    while (this.retiredTokens.size > MAX_RETIRED_TOKENS) {
      const oldest = this.retiredTokens.keys().next().value;
      if (oldest === undefined) break;
      this.retiredTokens.delete(oldest);
    }
  }

  private resolveTokenOwner(targetToken: string): RetiredTokenRecord {
    const active = this.activeTokens.get(targetToken);
    if (active) return { platform: active.platform, iosManaged: active.iosManaged };
    const retired = this.retiredTokens.get(targetToken);
    if (retired) return retired;
    throw new MobileUseError(
      "TARGET_NOT_SELECTED",
      "No device is selected.",
      "Call mobile_list_devices, ask the user if needed, and call mobile_select_device.",
    );
  }

  private async routeByToken<T>(
    targetToken: string,
    signal: AbortSignal | undefined,
    handlers: {
      android: () => Promise<T>;
      ios: () => Promise<T>;
    },
  ): Promise<T> {
    this.ensureRunning(signal);
    const owner = this.resolveTokenOwner(targetToken);
    try {
      return owner.platform === "ios" ? await handlers.ios() : await handlers.android();
    } catch (error) {
      const failure = tagErrorPlatform(
        error,
        owner.platform,
        owner.platform === "ios" ? owner.iosManaged : undefined,
      );
      if (failure.code === "TARGET_NOT_SELECTED") {
        this.activeTokens.delete(targetToken);
        this.retiredTokens.delete(targetToken);
      } else if (failure.code === "STALE_TARGET" || failure.code === "TRANSPORT_LOST") {
        if (this.activeTokens.has(targetToken)) {
          this.recordRetired(targetToken, owner.platform, owner.iosManaged);
        }
      }
      throw failure;
    }
  }

  private chooseDualFailurePrimary(
    androidFailure: MobileUseError,
    iosFailure: MobileUseError,
    iosFailureManaged: IosSetupBinding,
  ): {
    primary: MobileUseError;
    setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance;
  } {
    const androidConfigured = androidFailure.code !== "ADB_NOT_FOUND";
    const iosConfigured = this.hasExplicitIosConfig || !unconfiguredIosCodes.has(iosFailure.code);

    if (androidConfigured && !iosConfigured) {
      return {
        primary: androidFailure,
        setup: setupForError(androidFailure.code, androidFailure.actionMayHaveRun) ?? multiPlatformHostSetup,
      };
    }
    if (iosConfigured && !androidConfigured) {
      return {
        primary: iosFailure,
        setup: setupForIosError(iosFailure.code, iosFailureManaged) ?? multiPlatformHostSetup,
      };
    }
    return {
      primary: this.hasExplicitIosConfig ? iosFailure : androidFailure,
      setup: multiPlatformHostSetup,
    };
  }

  async doctor(options?: PlatformFilterOptions | AbortSignal, maybeSignal?: AbortSignal): Promise<MultiPlatformDoctor> {
    const { platform, signal } = normalizeFilterArgs(options, maybeSignal);
    this.ensureRunning(signal);

    if (platform === "android") {
      try {
        const android = await this.androidService.doctor(signal);
        return {
          ...android,
          platforms: { android: { ...android, setup: phoneSetup } },
          setup: phoneSetup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "android");
      }
    }

    if (platform === "ios") {
      try {
        const ios = await this.iosService.doctor(signal);
        const setup = setupForIosDoctor(ios);
        return {
          ...ios,
          platforms: { ios: { ...ios, setup } },
          setup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "ios", getIosErrorBinding(error) ?? this.defaultIosMode);
      }
    }

    const [androidSettled, iosSettled] = await Promise.allSettled([
      this.androidService.doctor(signal),
      this.iosService.doctor(signal),
    ]);

    this.ensureRunning(signal);
    if (androidSettled.status === "rejected") {
      rethrowIfAbortOrStop(androidSettled.reason, signal);
    }
    if (iosSettled.status === "rejected") {
      rethrowIfAbortOrStop(iosSettled.reason, signal);
    }

    const androidEntry: AndroidPlatformDoctor = androidSettled.status === "fulfilled"
      ? { ...androidSettled.value, setup: phoneSetup }
      : (() => {
          const failure = publicError(androidSettled.reason);
          const setup = setupForError(failure.code, failure.actionMayHaveRun);
          return {
            status: "unavailable" as const,
            platform: "android" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    const iosFailureManaged = iosSettled.status === "rejected"
      ? (getIosErrorBinding(iosSettled.reason) ?? this.defaultIosMode)
      : this.defaultIosMode;

    const iosEntry: IosPlatformDoctor = iosSettled.status === "fulfilled"
      ? { ...iosSettled.value, setup: setupForIosDoctor(iosSettled.value) }
      : (() => {
          const failure = tagErrorPlatform(iosSettled.reason, "ios", iosFailureManaged);
          const setup = setupForIosError(failure.code, iosFailureManaged);
          return {
            status: "unavailable" as const,
            platform: "ios" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    if (androidSettled.status === "rejected" && iosSettled.status === "rejected") {
      const androidFailure = publicError(androidSettled.reason);
      const iosFailure = tagErrorPlatform(iosSettled.reason, "ios", iosFailureManaged);
      const { primary, setup } = this.chooseDualFailurePrimary(androidFailure, iosFailure, iosFailureManaged);
      throw new MultiPlatformFailureError(primary, { android: androidEntry, ios: iosEntry }, setup);
    }

    const bothReady = androidSettled.status === "fulfilled" && iosSettled.status === "fulfilled";
    const setup = bothReady
      ? multiPlatformHostSetup
      : androidSettled.status === "fulfilled"
        ? phoneSetup
        : setupForIosDoctor(iosSettled.status === "fulfilled" ? iosSettled.value : ({ status: "runtime-not-ready" } as never));

    return {
      status: bothReady ? "ready" : "partial",
      platforms: { android: androidEntry, ios: iosEntry },
      setup,
    };
  }

  async startAdbServer(signal?: AbortSignal): Promise<AdbServerResult> {
    this.ensureRunning(signal);
    try {
      const started = await this.androidService.startAdbServer(signal);
      if (started.startupAttempted) {
        for (const [token, entry] of [...this.activeTokens.entries()]) {
          if (entry.platform === "android") {
            this.recordRetired(token, "android");
          }
        }
      }
      return {
        ...started,
        devices: started.devices.map((device) => normalizeEndpointPlatform(device, "android")),
      };
    } catch (error) {
      const failure = tagErrorPlatform(error, "android");
      if (failure.actionMayHaveRun) {
        for (const [token, entry] of [...this.activeTokens.entries()]) {
          if (entry.platform === "android") {
            this.recordRetired(token, "android");
          }
        }
      }
      throw failure;
    }
  }

  async iosRuntime(action: IosRuntimeAction, signal?: AbortSignal): Promise<IosRuntimeStatus> {
    this.ensureRunning(signal);
    if (!this.iosService.iosRuntime) {
      if (this.iosService.setupMode === "coredevice") {
        throw tagErrorPlatform(
          new MobileUseError(
            "UNSUPPORTED_OPERATION",
            "mobile_ios_runtime is not used when MOBILE_USE_IOS_RUNTIME=coredevice.",
            "Signing-free Xcode 27 CoreDevice mode needs no WebDriverAgent runtime. Call mobile_list_devices and select a ready ios:usb:<UDID> endpoint directly with mobile_select_device.",
          ),
          "ios",
          "coredevice",
        );
      }
      throw tagErrorPlatform(
        new MobileUseError(
          "IOS_RUNTIME_CONFIG_INVALID",
          "Managed USB iOS runtime is disabled because MOBILE_USE_IOS_RUNTIME is set to external.",
          "Remove MOBILE_USE_IOS_RUNTIME=external (or set MOBILE_USE_IOS_RUNTIME=managed) and configure MOBILE_USE_IOS_RUNNER_BUNDLE_ID before calling mobile_ios_runtime.",
        ),
        "ios",
        true,
      );
    }
    try {
      return await this.iosService.iosRuntime(action, signal);
    } catch (error) {
      throw tagErrorPlatform(error, "ios", true);
    }
  }

  async listDevices(
    options?: PlatformFilterOptions | AbortSignal,
    maybeSignal?: AbortSignal,
  ): Promise<MultiPlatformDeviceList> {
    const { platform, signal } = normalizeFilterArgs(options, maybeSignal);
    this.ensureRunning(signal);

    if (platform === "android") {
      try {
        const devices = (await this.androidService.listDevices(signal))
          .map((device) => normalizeEndpointPlatform(device, "android"));
        const setup = setupForDevices(devices);
        return {
          devices,
          platforms: { android: { status: "ok", platform: "android", deviceCount: devices.length, setup } },
          setup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "android");
      }
    }

    if (platform === "ios") {
      try {
        const devices = (await this.iosService.listDevices(signal))
          .map((device) => normalizeEndpointPlatform(device, "ios"));
        const setup = setupForIosDevices(devices, this.defaultIosMode);
        return {
          devices,
          platforms: { ios: { status: "ok", platform: "ios", deviceCount: devices.length, setup } },
          setup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "ios", getIosErrorBinding(error) ?? this.defaultIosMode);
      }
    }

    const [androidSettled, iosSettled] = await Promise.allSettled([
      this.androidService.listDevices(signal),
      this.iosService.listDevices(signal),
    ]);

    this.ensureRunning(signal);
    if (androidSettled.status === "rejected") {
      rethrowIfAbortOrStop(androidSettled.reason, signal);
    }
    if (iosSettled.status === "rejected") {
      rethrowIfAbortOrStop(iosSettled.reason, signal);
    }

    const androidDevices = androidSettled.status === "fulfilled"
      ? androidSettled.value.map((device) => normalizeEndpointPlatform(device, "android"))
      : [];
    const iosDevices = iosSettled.status === "fulfilled"
      ? iosSettled.value.map((device) => normalizeEndpointPlatform(device, "ios"))
      : [];

    const androidEntry: AndroidPlatformDevices = androidSettled.status === "fulfilled"
      ? { status: "ok", platform: "android", deviceCount: androidDevices.length, setup: setupForDevices(androidDevices) }
      : (() => {
          const failure = publicError(androidSettled.reason);
          const setup = setupForError(failure.code, failure.actionMayHaveRun);
          return {
            status: "unavailable" as const,
            platform: "android" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    const iosFailureManaged = iosSettled.status === "rejected"
      ? (getIosErrorBinding(iosSettled.reason) ?? this.defaultIosMode)
      : this.defaultIosMode;

    const iosEntry: IosPlatformDevices = iosSettled.status === "fulfilled"
      ? {
          status: "ok",
          platform: "ios",
          deviceCount: iosDevices.length,
          setup: setupForIosDevices(iosDevices, this.defaultIosMode),
        }
      : (() => {
          const failure = tagErrorPlatform(iosSettled.reason, "ios", iosFailureManaged);
          const setup = setupForIosError(failure.code, iosFailureManaged);
          return {
            status: "unavailable" as const,
            platform: "ios" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    if (androidSettled.status === "rejected" && iosSettled.status === "rejected") {
      const androidFailure = publicError(androidSettled.reason);
      const iosFailure = tagErrorPlatform(iosSettled.reason, "ios", iosFailureManaged);
      const { primary, setup } = this.chooseDualFailurePrimary(androidFailure, iosFailure, iosFailureManaged);
      throw new MultiPlatformFailureError(primary, { android: androidEntry, ios: iosEntry }, setup);
    }

    const devices = [...androidDevices, ...iosDevices];
    const selectableCount = devices.filter((device) => device.selectable).length;
    let setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance;
    if (selectableCount > 0) {
      setup = buildMultiPlatformSelectDeviceSetup(selectableCount);
    } else if (devices.length > 0 && androidDevices.length === 0) {
      setup = setupForIosDevices(iosDevices, this.defaultIosMode);
    } else if (devices.length > 0 && iosDevices.length === 0) {
      setup = setupForDevices(androidDevices);
    } else if (androidSettled.status === "fulfilled" && iosSettled.status === "rejected") {
      setup = setupForDevices(androidDevices);
    } else if (iosSettled.status === "fulfilled" && androidSettled.status === "rejected") {
      setup = setupForIosDevices(iosDevices, this.defaultIosMode);
    } else {
      setup = multiPlatformHostSetup;
    }

    return {
      devices,
      platforms: { android: androidEntry, ios: iosEntry },
      setup,
    };
  }

  async selectDevice(endpointId: string, signal?: AbortSignal): Promise<SelectedTarget | IosSelectedTarget> {
    this.ensureRunning(signal);
    const targetPlatform: MobilePlatform = endpointId.startsWith("ios:") ? "ios" : "android";
    this.inFlightSelections += 1;
    try {
      if (targetPlatform === "ios") {
        const requestedManaged: IosSetupBinding = this.iosService.setupMode === "coredevice"
          ? "coredevice"
          : (isManagedIosEndpointId(endpointId) ? this.iosManaged : false);
        try {
          const selected = await this.iosService.selectDevice(endpointId, signal);
          const endpointManaged: IosSetupBinding = this.iosService.setupMode === "coredevice"
            ? "coredevice"
            : (isManagedIosEndpointId(selected.endpoint.endpointId) || selected.identity.udid !== undefined);
          const deviceKey = selected.identity.udid ?? null;
          for (const [existingToken, entry] of [...this.activeTokens.entries()]) {
            if (
              entry.platform === "ios" &&
              existingToken !== selected.targetToken &&
              (entry.endpointId === selected.endpoint.endpointId || (deviceKey !== null && entry.deviceKey === deviceKey))
            ) {
              this.recordRetired(existingToken, "ios", entry.iosManaged);
            }
          }
          const pending = this.pendingDisposed.get(selected.targetToken);
          this.pendingDisposed.delete(selected.targetToken);
          if (pending?.disposition === "retired") {
            this.recordRetired(selected.targetToken, "ios", pending.iosManaged ?? endpointManaged);
          } else if (pending?.disposition !== "cleared") {
            this.retiredTokens.delete(selected.targetToken);
            this.activeTokens.set(selected.targetToken, {
              platform: "ios",
              endpointId: selected.endpoint.endpointId,
              deviceKey,
              iosManaged: endpointManaged,
            });
          }
          return {
            ...selected,
            endpoint: normalizeEndpointPlatform(selected.endpoint, "ios"),
          };
        } catch (error) {
          throw tagErrorPlatform(error, "ios", getIosErrorBinding(error) ?? requestedManaged);
        }
      }

      try {
        const selected = await this.androidService.selectDevice(endpointId, signal);
        const deviceKey = selected.identity.hardwareSerial;
        for (const [existingToken, entry] of [...this.activeTokens.entries()]) {
          if (
            entry.platform === "android" &&
            existingToken !== selected.targetToken &&
            (entry.endpointId === selected.endpoint.endpointId || (deviceKey !== null && entry.deviceKey === deviceKey))
          ) {
            this.recordRetired(existingToken, "android");
          }
        }
        const pending = this.pendingDisposed.get(selected.targetToken);
        this.pendingDisposed.delete(selected.targetToken);
        if (pending?.disposition === "retired") {
          this.recordRetired(selected.targetToken, "android");
        } else if (pending?.disposition !== "cleared") {
          this.retiredTokens.delete(selected.targetToken);
          this.activeTokens.set(selected.targetToken, {
            platform: "android",
            endpointId: selected.endpoint.endpointId,
            deviceKey,
            iosManaged: false,
          });
        }
        return {
          ...selected,
          endpoint: normalizeEndpointPlatform(selected.endpoint, "android"),
        };
      } catch (error) {
        throw tagErrorPlatform(error, "android");
      }
    } finally {
      this.inFlightSelections -= 1;
      if (this.inFlightSelections === 0) {
        this.pendingDisposed.clear();
      }
    }
  }

  observe(targetToken: string, signal?: AbortSignal, includeScreenshot?: boolean): Promise<ObservedScreen> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.observe(targetToken, signal, includeScreenshot),
      ios: () => this.iosService.observe(targetToken, signal, includeScreenshot),
    });
  }

  wake(targetToken: string, signal?: AbortSignal): Promise<WakeResult> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.wake(targetToken, signal),
      ios: () => this.iosService.wake(targetToken, signal),
    });
  }

  prepareGestures(targetToken: string, signal?: AbortSignal): Promise<PreparedGestures> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.prepareGestures(targetToken, signal),
      ios: () => this.iosService.prepareGestures(targetToken, signal),
    });
  }

  prepareTextInput(targetToken: string, signal?: AbortSignal): Promise<PreparedTextInput> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.prepareTextInput(targetToken, signal),
      ios: () => this.iosService.prepareTextInput(targetToken, signal),
    });
  }

  act(targetToken: string, observationId: string, input: unknown, signal?: AbortSignal): Promise<ActionResult> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.act(targetToken, observationId, input, signal),
      ios: () => this.iosService.act(targetToken, observationId, input, signal),
    });
  }

  listApps(targetToken: string, signal?: AbortSignal): Promise<InstalledApps | IosInstalledApps> {
    return this.routeByToken<InstalledApps | IosInstalledApps>(targetToken, signal, {
      android: () => this.androidService.listApps(targetToken, signal),
      ios: () => this.iosService.listApps(targetToken, signal),
    });
  }

  getForegroundApp(targetToken: string, signal?: AbortSignal): Promise<ForegroundApp | IosForegroundApp | null> {
    return this.routeByToken<ForegroundApp | IosForegroundApp | null>(targetToken, signal, {
      android: () => this.androidService.getForegroundApp(targetToken, signal),
      ios: () => this.iosService.getForegroundApp(targetToken, signal),
    });
  }

  launchApp(
    targetToken: string,
    packageName: string,
    signal?: AbortSignal,
  ): Promise<AppOperationResult | IosAppOperationResult> {
    return this.routeByToken<AppOperationResult | IosAppOperationResult>(targetToken, signal, {
      android: () => this.androidService.launchApp(targetToken, packageName, signal),
      ios: () => this.iosService.launchApp(targetToken, packageName, signal),
    });
  }

  terminateApp(
    targetToken: string,
    packageName: string,
    signal?: AbortSignal,
  ): Promise<AppOperationResult | IosAppOperationResult> {
    return this.routeByToken<AppOperationResult | IosAppOperationResult>(targetToken, signal, {
      android: () => this.androidService.terminateApp(targetToken, packageName, signal),
      ios: () => this.iosService.terminateApp(targetToken, packageName, signal),
    });
  }

  installApp(
    targetToken: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<AppOperationResult | IosAppOperationResult> {
    return this.routeByToken<AppOperationResult | IosAppOperationResult>(targetToken, signal, {
      android: () => this.androidService.installApp(targetToken, filePath, signal),
      ios: () => this.iosService.installApp(targetToken, filePath, signal),
    });
  }

  uninstallApp(
    targetToken: string,
    packageName: string,
    signal?: AbortSignal,
  ): Promise<AppOperationResult | IosAppOperationResult> {
    return this.routeByToken<AppOperationResult | IosAppOperationResult>(targetToken, signal, {
      android: () => this.androidService.uninstallApp(targetToken, packageName, signal),
      ios: () => this.iosService.uninstallApp(targetToken, packageName, signal),
    });
  }

  screenRecording(targetToken: string, action: RecordingAction, signal?: AbortSignal): Promise<RecordingResult> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.screenRecording(targetToken, action, signal),
      ios: () => this.iosService.screenRecording(targetToken, action, signal),
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const settled = await Promise.allSettled([
      Promise.resolve().then(() => this.androidService.stop()),
      Promise.resolve().then(() => this.iosService.stop()),
    ]);
    this.activeTokens.clear();
    this.retiredTokens.clear();
    const rejected = settled.filter((item): item is PromiseRejectedResult => item.status === "rejected");
    if (rejected.length > 0) {
      throw publicError(rejected[rejected.length - 1]!.reason);
    }
  }
}
