import { checkCancelled, MobileUseError, publicError } from "./errors.js";
import type { ErrorCode } from "./errors.js";
import { iosSetup, managedIosSetup, setupForIosDevices, setupForIosError } from "./ios/setup.js";
import type { IosRuntimeAction, IosRuntimeStatus } from "./ios/runtime.js";
import type {
  AndroidMobileService,
  AndroidPlatformDevices,
  AndroidPlatformDoctor,
  IosAppOperationResult,
  IosForegroundApp,
  IosMobileService,
  IosPlatformDevices,
  IosPlatformDoctor,
  IosSelectedTarget,
  MobilePlatform,
  MultiPlatformDeviceList,
  MultiPlatformDoctor,
  MultiPlatformService,
  PlatformFilterOptions,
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
}

export interface MultiPlatformServiceOptions {
  hasExplicitIosConfig?: boolean;
}

const routedErrorPlatforms = new WeakMap<MobileUseError, MobilePlatform>();

export function tagErrorPlatform(error: unknown, platform: MobilePlatform): MobileUseError {
  const failure = publicError(error);
  routedErrorPlatforms.set(failure, platform);
  return failure;
}

export function getRoutedErrorPlatform(error: unknown): MobilePlatform | undefined {
  return error instanceof MobileUseError ? routedErrorPlatforms.get(error) : undefined;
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

function isAbortOrStopError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof MobileUseError && (error.code === "CANCELLED" || error.code === "SERVER_STOPPED");
}

function normalizeEndpointPlatform(endpoint: DeviceEndpoint, platform: MobilePlatform): DeviceEndpoint {
  return endpoint.platform === platform ? endpoint : { ...endpoint, platform };
}

export class MultiPlatformMobileService implements MultiPlatformService {
  readonly platform = "multi-platform" as const;
  private readonly activeTokens = new Map<string, ActiveTokenRecord>();
  private readonly retiredTokens = new Map<string, MobilePlatform>();
  private readonly hasExplicitIosConfig: boolean;
  private stopped = false;

  constructor(
    private readonly androidService: AndroidMobileService,
    private readonly iosService: IosMobileService,
    options: MultiPlatformServiceOptions = {},
  ) {
    this.hasExplicitIosConfig = options.hasExplicitIosConfig ?? false;
  }

  get iosManaged(): boolean {
    return this.iosService.iosRuntime !== undefined;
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

  private recordRetired(token: string, platform: MobilePlatform): void {
    this.activeTokens.delete(token);
    this.retiredTokens.delete(token);
    this.retiredTokens.set(token, platform);
    while (this.retiredTokens.size > MAX_RETIRED_TOKENS) {
      const oldest = this.retiredTokens.keys().next().value;
      if (oldest === undefined) break;
      this.retiredTokens.delete(oldest);
    }
  }

  private resolveTokenOwner(targetToken: string): MobilePlatform {
    const active = this.activeTokens.get(targetToken);
    if (active) return active.platform;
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
      return owner === "ios" ? await handlers.ios() : await handlers.android();
    } catch (error) {
      const failure = tagErrorPlatform(error, owner);
      if (failure.code === "TARGET_NOT_SELECTED") {
        this.activeTokens.delete(targetToken);
        this.retiredTokens.delete(targetToken);
      } else if (failure.code === "STALE_TARGET" || failure.code === "TRANSPORT_LOST") {
        if (this.activeTokens.has(targetToken)) {
          this.recordRetired(targetToken, owner);
        }
      }
      throw failure;
    }
  }

  private chooseDualFailurePrimary(androidFailure: MobileUseError, iosFailure: MobileUseError): {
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
        setup: setupForIosError(iosFailure.code, this.iosManaged) ?? multiPlatformHostSetup,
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
      const defaultIosSetup = this.iosManaged ? managedIosSetup : iosSetup;
      try {
        const ios = await this.iosService.doctor(signal);
        return {
          ...ios,
          platforms: { ios: { ...ios, setup: defaultIosSetup } },
          setup: defaultIosSetup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "ios");
      }
    }

    const [androidSettled, iosSettled] = await Promise.allSettled([
      this.androidService.doctor(signal),
      this.iosService.doctor(signal),
    ]);

    if (androidSettled.status === "rejected" && isAbortOrStopError(androidSettled.reason, signal)) {
      throw publicError(androidSettled.reason);
    }
    if (iosSettled.status === "rejected" && isAbortOrStopError(iosSettled.reason, signal)) {
      throw publicError(iosSettled.reason);
    }

    const defaultIosSetup = this.iosManaged ? managedIosSetup : iosSetup;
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

    const iosEntry: IosPlatformDoctor = iosSettled.status === "fulfilled"
      ? { ...iosSettled.value, setup: defaultIosSetup }
      : (() => {
          const failure = publicError(iosSettled.reason);
          const setup = setupForIosError(failure.code, this.iosManaged);
          return {
            status: "unavailable" as const,
            platform: "ios" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    if (androidSettled.status === "rejected" && iosSettled.status === "rejected") {
      const androidFailure = publicError(androidSettled.reason);
      const iosFailure = publicError(iosSettled.reason);
      const { primary, setup } = this.chooseDualFailurePrimary(androidFailure, iosFailure);
      throw new MultiPlatformFailureError(primary, { android: androidEntry, ios: iosEntry }, setup);
    }

    const bothReady = androidSettled.status === "fulfilled" && iosSettled.status === "fulfilled";
    const setup = bothReady
      ? multiPlatformHostSetup
      : androidSettled.status === "fulfilled"
        ? phoneSetup
        : defaultIosSetup;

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
      throw tagErrorPlatform(
        new MobileUseError(
          "IOS_RUNTIME_CONFIG_INVALID",
          "Managed USB iOS runtime is disabled because MOBILE_USE_IOS_RUNTIME is set to external.",
          "Remove MOBILE_USE_IOS_RUNTIME=external (or set MOBILE_USE_IOS_RUNTIME=managed) and configure MOBILE_USE_IOS_RUNNER_BUNDLE_ID before calling mobile_ios_runtime.",
        ),
        "ios",
      );
    }
    try {
      return await this.iosService.iosRuntime(action, signal);
    } catch (error) {
      throw tagErrorPlatform(error, "ios");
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
        const setup = setupForIosDevices(devices, this.iosManaged);
        return {
          devices,
          platforms: { ios: { status: "ok", platform: "ios", deviceCount: devices.length, setup } },
          setup,
        };
      } catch (error) {
        throw tagErrorPlatform(error, "ios");
      }
    }

    const [androidSettled, iosSettled] = await Promise.allSettled([
      this.androidService.listDevices(signal),
      this.iosService.listDevices(signal),
    ]);

    if (androidSettled.status === "rejected" && isAbortOrStopError(androidSettled.reason, signal)) {
      throw publicError(androidSettled.reason);
    }
    if (iosSettled.status === "rejected" && isAbortOrStopError(iosSettled.reason, signal)) {
      throw publicError(iosSettled.reason);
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

    const iosEntry: IosPlatformDevices = iosSettled.status === "fulfilled"
      ? { status: "ok", platform: "ios", deviceCount: iosDevices.length, setup: setupForIosDevices(iosDevices, this.iosManaged) }
      : (() => {
          const failure = publicError(iosSettled.reason);
          const setup = setupForIosError(failure.code, this.iosManaged);
          return {
            status: "unavailable" as const,
            platform: "ios" as const,
            error: failure.toJSON(),
            ...(setup ? { setup } : {}),
          };
        })();

    if (androidSettled.status === "rejected" && iosSettled.status === "rejected") {
      const androidFailure = publicError(androidSettled.reason);
      const iosFailure = publicError(iosSettled.reason);
      const { primary, setup } = this.chooseDualFailurePrimary(androidFailure, iosFailure);
      throw new MultiPlatformFailureError(primary, { android: androidEntry, ios: iosEntry }, setup);
    }

    const devices = [...androidDevices, ...iosDevices];
    const selectableCount = devices.filter((device) => device.selectable).length;
    let setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance;
    if (selectableCount > 0) {
      setup = buildMultiPlatformSelectDeviceSetup(selectableCount);
    } else if (devices.length > 0 && androidDevices.length === 0) {
      setup = setupForIosDevices(iosDevices, this.iosManaged);
    } else if (devices.length > 0 && iosDevices.length === 0) {
      setup = setupForDevices(androidDevices);
    } else if (androidSettled.status === "fulfilled" && iosSettled.status === "rejected") {
      setup = setupForDevices(androidDevices);
    } else if (iosSettled.status === "fulfilled" && androidSettled.status === "rejected") {
      setup = setupForIosDevices(iosDevices, this.iosManaged);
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

    if (targetPlatform === "ios") {
      try {
        const selected = await this.iosService.selectDevice(endpointId, signal);
        const deviceKey = selected.identity.udid ?? null;
        for (const [existingToken, entry] of [...this.activeTokens.entries()]) {
          if (
            entry.platform === "ios" &&
            existingToken !== selected.targetToken &&
            (entry.endpointId === selected.endpoint.endpointId || (deviceKey !== null && entry.deviceKey === deviceKey))
          ) {
            this.recordRetired(existingToken, "ios");
          }
        }
        this.retiredTokens.delete(selected.targetToken);
        this.activeTokens.set(selected.targetToken, {
          platform: "ios",
          endpointId: selected.endpoint.endpointId,
          deviceKey,
        });
        return {
          ...selected,
          endpoint: normalizeEndpointPlatform(selected.endpoint, "ios"),
        };
      } catch (error) {
        throw tagErrorPlatform(error, "ios");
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
      this.retiredTokens.delete(selected.targetToken);
      this.activeTokens.set(selected.targetToken, {
        platform: "android",
        endpointId: selected.endpoint.endpointId,
        deviceKey,
      });
      return {
        ...selected,
        endpoint: normalizeEndpointPlatform(selected.endpoint, "android"),
      };
    } catch (error) {
      throw tagErrorPlatform(error, "android");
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

  listApps(targetToken: string, signal?: AbortSignal): Promise<InstalledApps> {
    return this.routeByToken(targetToken, signal, {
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

  terminateApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.terminateApp(targetToken, packageName, signal),
      ios: () => this.iosService.terminateApp(targetToken, packageName, signal),
    });
  }

  installApp(targetToken: string, filePath: string, signal?: AbortSignal): Promise<AppOperationResult> {
    return this.routeByToken(targetToken, signal, {
      android: () => this.androidService.installApp(targetToken, filePath, signal),
      ios: () => this.iosService.installApp(targetToken, filePath, signal),
    });
  }

  uninstallApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult> {
    return this.routeByToken(targetToken, signal, {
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
