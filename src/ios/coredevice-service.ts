import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { decodePng } from "../android.js";
import { OBSERVATION_MAX_AGE_MS } from "../device-session.js";
import { checkCancelled, MobileUseError, publicError } from "../errors.js";
import type {
  IosAppOperationResult,
  IosDoctor,
  IosForegroundApp,
  IosInstalledApps,
  IosMobileService,
  IosSelectedTarget,
  TargetDisposedHandler,
} from "../mobile-service.js";
import { recordingDestination, validateRecordingFile, type RecordingPathOptions } from "../recording.js";
import { compareScreens, containsPoint, interactionRegion, intersects } from "../screen-guard.js";
import {
  actionSchema,
  MAX_RECORDING_TIME_SECONDS,
  recordingActionSchema,
  type ActionResult,
  type AdbServerResult,
  type DeviceEndpoint,
  type MobileAction,
  type ObservedScreen,
  type PreparedGestures,
  type PreparedTextInput,
  type RecordingAction,
  type RecordingCapabilities,
  type RecordingResult,
  type RecordingStatus,
  type Rect,
  type ScreenRecording,
  type WakeResult,
} from "../types.js";
import { localIpaFile, parseIosInstalledApps } from "./apps.js";
import {
  coreDeviceFailure,
  isNativeUsbHidIosVersion,
  isSupportedCoreDeviceIosVersion,
  NATIVE_UHID_XCODE_MAJOR,
  parseMajorMinorVersion,
  type BridgeRecordingState,
  type CoreDeviceBridge,
  type CoreDeviceDisplay,
  type CoreDeviceRawDevice,
} from "./coredevice-bridge.js";
import { nodeSignature, parseCoreDeviceHierarchy, type IosNode } from "./hierarchy.js";
import { tagIosErrorBinding } from "./setup.js";
import { iosBundleIdSchema } from "./wda.js";

const MAX_RETIRED_TOKENS = 256;
const coreDeviceUnsupported = ["adb", "BACK", "helper-prepare"] as const;
const invalidatingCodes = new Set([
  "TRANSPORT_LOST",
  "DEVICE_NOT_FOUND",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_UNSUPPORTED",
  "IOS_RUNTIME_NOT_READY",
  "UNSUPPORTED_HOST",
]);

interface ActiveRecording {
  readonly recordingId: string;
  readonly startedAt: string;
  readonly outputPath: string;
  readonly stagingPath: string;
  readonly timeLimitSeconds: number | null;
  state: BridgeRecordingState | "saved";
  savedBytes: number | null;
  stagingCleaned: boolean;
  errorMessage?: string;
}

interface CoreDeviceSnapshot {
  screen: ObservedScreen;
  nodes: IosNode[];
  secureFieldFocused: boolean;
  app: { bundleId: string; pid: number };
  display: CoreDeviceDisplay;
  createdAt: number;
}

interface CoreDeviceTargetSession {
  readonly token: string;
  readonly endpointId: string;
  readonly udid: string;
  readonly coreDeviceId: string;
  readonly deviceName: string;
  readonly model: string;
  readonly iosVersion: string;
  readonly controller: AbortController;
  snapshot: CoreDeviceSnapshot | undefined;
  recording: ActiveRecording | undefined;
  lost: boolean;
  queue: Promise<void>;
}

async function awaitTargetQueue(queue: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await queue;
    return;
  }
  checkCancelled(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new MobileUseError("CANCELLED", "The operation was cancelled.", "Observe again before continuing."));
    signal.addEventListener("abort", onAbort, { once: true });
    queue.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    );
  });
  checkCancelled(signal);
}

function resolveXcodeMajor(xcodeVersion: string, explicitMajor?: number): number {
  if (explicitMajor !== undefined) return explicitMajor;
  return parseMajorMinorVersion(xcodeVersion)?.major ?? NATIVE_UHID_XCODE_MAJOR;
}

function classifyDeviceEndpoint(raw: CoreDeviceRawDevice, xcodeMajor = NATIVE_UHID_XCODE_MAJOR): DeviceEndpoint {
  const endpointId = `ios:usb:${raw.udid}`;
  if (raw.transport !== "wired") {
    return {
      platform: "ios",
      endpointId,
      transportId: raw.udid,
      kind: "unknown",
      state: "offline",
      model: raw.model,
      selectable: false,
      reason: "Signing-free CoreDevice mode requires a wired USB cable connection; Wi-Fi-only CoreDevice endpoints are not selectable.",
    };
  }
  if (!raw.pairingState.includes("paired")) {
    return {
      platform: "ios",
      endpointId,
      transportId: raw.udid,
      kind: "usb",
      state: "unauthorized",
      model: raw.model,
      selectable: false,
      reason: "Unlock the iPhone and tap Trust This Computer to complete USB pairing with this Mac.",
    };
  }
  if (!isSupportedCoreDeviceIosVersion(raw.iosVersion)) {
    return {
      platform: "ios",
      endpointId,
      transportId: raw.udid,
      kind: "usb",
      state: "offline",
      model: raw.model,
      selectable: false,
      reason: `Signing-free CoreDevice mode requires iOS 18.0+ (found iOS ${raw.iosVersion || "unknown"}); use MOBILE_USE_IOS_RUNTIME=managed or external for iOS 17.`,
    };
  }
  if (raw.developerMode !== "enabled" || !raw.ddiServicesAvailable) {
    return {
      platform: "ios",
      endpointId,
      transportId: raw.udid,
      kind: "usb",
      state: "offline",
      model: raw.model,
      selectable: false,
      reason: "Enable Developer Mode on the iPhone (Settings > Privacy & Security > Developer Mode) and unlock it while connected to Xcode 16+ so DDI services mount.",
    };
  }
  const usesNativeUsbHid = isNativeUsbHidIosVersion(raw.iosVersion) && xcodeMajor >= NATIVE_UHID_XCODE_MAJOR;
  if (!usesNativeUsbHid && raw.btPaired === false) {
    return {
      platform: "ios",
      endpointId,
      transportId: raw.udid,
      kind: "usb",
      state: "unauthorized",
      model: raw.model,
      selectable: false,
      reason: "iOS 18–26 compatibility mode dispatches input via macOS Bluetooth HID: pair this Mac with the iPhone in Bluetooth settings and enable Settings > Accessibility > Touch > AssistiveTouch (or set MOBILE_USE_IOS_BT_ADDRESS).",
    };
  }
  return {
    platform: "ios",
    endpointId,
    transportId: raw.udid,
    kind: "usb",
    state: "device",
    model: raw.model,
    selectable: true,
    reason: usesNativeUsbHid
      ? "Signing-free Xcode 27 CoreDevice + UniversalHID USB endpoint verified via devicectl and Apple DDI (iOS 27+)."
      : "Signing-free CoreDevice USB + macOS Bluetooth HID compatibility endpoint verified via devicectl and Apple DDI (iOS 18+).",
  };
}

async function validateCoreDeviceRecordingFile(filePath: string, signal?: AbortSignal): Promise<number> {
  try {
    return await validateRecordingFile(filePath, signal);
  } catch (error) {
    if (error instanceof MobileUseError && error.code === "RECORDING_EXPORT_FAILED") {
      throw new MobileUseError(
        "RECORDING_EXPORT_FAILED",
        "CoreDevice did not produce a finalized MP4 with valid movie, video-track, and sample metadata.",
        error.remediation,
      );
    }
    throw error;
  }
}

export interface CoreDeviceServiceOptions {
  recordingPathOptions?: RecordingPathOptions;
}

export class CoreDeviceIosService implements IosMobileService {
  readonly platform = "ios" as const;
  readonly setupMode = "coredevice" as const;
  onTargetDisposed?: TargetDisposedHandler;

  private readonly targets = new Map<string, CoreDeviceTargetSession>();
  private readonly retiredTokens = new Map<string, "stale" | "lost">();
  private hostQueue: Promise<void> = Promise.resolve();
  private stopped = false;
  private hostLost = false;
  private readonly lifetime = new AbortController();
  private closing: Promise<void> | undefined;

  constructor(
    private readonly bridge: CoreDeviceBridge,
    private readonly now: () => number = Date.now,
    private readonly options: CoreDeviceServiceOptions = {},
  ) {
    this.bridge.onLost = (udid) => this.handleBridgeLost(udid);
  }

  private tagError<T>(error: T): T {
    return tagIosErrorBinding(error, "coredevice");
  }

  private recordRetiredToken(token: string, reason: "stale" | "lost") {
    if (this.retiredTokens.has(token)) this.retiredTokens.delete(token);
    this.retiredTokens.set(token, reason);
    while (this.retiredTokens.size > MAX_RETIRED_TOKENS) {
      const oldest = this.retiredTokens.keys().next().value;
      if (oldest === undefined) break;
      this.retiredTokens.delete(oldest);
    }
    this.onTargetDisposed?.(token, "retired", { iosManaged: false, iosMode: "coredevice" });
  }

  private retireTarget(token: string, reason: "stale" | "lost") {
    const session = this.targets.get(token);
    if (!session) return;
    this.targets.delete(token);
    session.lost = reason === "lost";
    session.snapshot = undefined;
    session.controller.abort();
    this.cleanupSessionRecordingBestEffort(session);
    this.recordRetiredToken(token, reason);
  }

  private cleanupSessionRecordingBestEffort(session: CoreDeviceTargetSession) {
    const rec = session.recording;
    if (!rec) return;
    session.recording = undefined;
    void (async () => {
      try {
        if (rec.state === "starting" || rec.state === "recording") {
          await this.bridge.recordingStop(rec.recordingId);
        }
      } catch {
        // Best-effort stop during retirement/shutdown
      }
      if (!rec.stagingCleaned) {
        await rm(rec.stagingPath, { force: true }).catch(() => undefined);
      }
    })();
  }

  private handleBridgeLost(udid?: string) {
    if (!udid) this.hostLost = true;
    for (const session of [...this.targets.values()]) {
      if (!udid || session.udid === udid) {
        this.retireTarget(session.token, "lost");
      }
    }
  }

  private serializeHost<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = this.hostQueue.then(async () => {
      if (this.stopped) throw this.tagError(coreDeviceFailure("SERVER_STOPPED", "The mobile-use service has stopped."));
      checkCancelled(signal);
      try {
        return await operation();
      } catch (error) {
        throw this.tagError(error);
      }
    });
    this.hostQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireTarget(token: string): CoreDeviceTargetSession {
    const active = this.targets.get(token);
    if (active) {
      if (active.lost) {
        this.retireTarget(token, "lost");
        throw this.tagError(coreDeviceFailure("TRANSPORT_LOST"));
      }
      return active;
    }
    const retired = this.retiredTokens.get(token);
    if (retired === "lost") throw this.tagError(coreDeviceFailure("TRANSPORT_LOST"));
    if (retired === "stale") {
      throw this.tagError(
        new MobileUseError(
          "STALE_TARGET",
          "This target token was superseded by a newer selection for the same iOS device.",
          "Use the newest targetToken returned by mobile_select_device.",
        ),
      );
    }
    throw this.tagError(
      this.hostLost
        ? coreDeviceFailure("TRANSPORT_LOST")
        : new MobileUseError(
            "TARGET_NOT_SELECTED",
            "No iOS device is selected for this target token.",
            "Call mobile_list_devices and mobile_select_device before interacting with an iOS device.",
          ),
    );
  }

  private serializeTarget<T>(
    token: string,
    operation: (target: CoreDeviceTargetSession) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.stopped) {
      return Promise.reject(this.tagError(coreDeviceFailure("SERVER_STOPPED", "The mobile-use service has stopped.")));
    }
    try {
      checkCancelled(signal);
    } catch (error) {
      return Promise.reject(this.tagError(error));
    }
    const existing = this.targets.get(token);
    if (!existing) {
      return this.serializeHost(async () => {
        const resolved = this.requireTarget(token);
        return operation(resolved);
      }, signal);
    }
    const result = existing.queue.then(async () => {
      if (this.stopped) throw this.tagError(coreDeviceFailure("SERVER_STOPPED", "The mobile-use service has stopped."));
      checkCancelled(signal);
      const current = this.requireTarget(token);
      try {
        return await operation(current);
      } catch (error) {
        if (error instanceof MobileUseError && invalidatingCodes.has(error.code)) {
          this.retireTarget(current.token, "lost");
        }
        throw this.tagError(error);
      }
    }, (error) => {
      throw this.tagError(error);
    });
    existing.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private signal(target: CoreDeviceTargetSession, request?: AbortSignal): AbortSignal {
    return AbortSignal.any([target.controller.signal, this.lifetime.signal, ...(request ? [request] : [])]);
  }

  private async ensure(target: CoreDeviceTargetSession, signal: AbortSignal): Promise<CoreDeviceRawDevice> {
    this.requireTarget(target.token);
    const host = await this.bridge.hostInfo(signal);
    const xcodeMajor = resolveXcodeMajor(host.xcodeVersion, host.xcodeMajor);
    const devices = await this.bridge.listDevices(signal);
    const match = devices.find((entry) => entry.udid === target.udid);
    if (!match) {
      throw coreDeviceFailure("TRANSPORT_LOST", `USB device ${target.udid} is no longer connected.`);
    }
    const endpoint = classifyDeviceEndpoint(match, xcodeMajor);
    if (!endpoint.selectable || match.coreDeviceId !== target.coreDeviceId || match.iosVersion !== target.iosVersion) {
      throw coreDeviceFailure("TRANSPORT_LOST", endpoint.reason ?? "The selected USB iOS 18+ device is no longer ready.");
    }
    this.requireTarget(target.token);
    checkCancelled(signal);
    return match;
  }

  doctor(signal?: AbortSignal): Promise<IosDoctor> {
    return this.serializeHost(async () => {
      const host = await this.bridge.hostInfo(signal);
      const xcodeMajor = resolveXcodeMajor(host.xcodeVersion, host.xcodeMajor);
      const rawDevices = await this.bridge.listDevices(signal);
      this.reconcileInventory(rawDevices, xcodeMajor);
      const selectableRaw = rawDevices.find((entry) => classifyDeviceEndpoint(entry, xcodeMajor).selectable);
      const fallbackRaw = selectableRaw ?? rawDevices[0];
      return {
        status: "ready",
        platform: "ios",
        mode: "coredevice",
        xcodeVersion: host.xcodeVersion,
        bridgePath: host.bridgePath,
        deviceCount: rawDevices.length,
        ...(fallbackRaw?.iosVersion ? { iosVersion: fallbackRaw.iosVersion } : {}),
        ...(fallbackRaw?.model ? { model: fallbackRaw.model } : {}),
      };
    }, signal);
  }

  private reconcileInventory(rawDevices: readonly CoreDeviceRawDevice[], xcodeMajor = NATIVE_UHID_XCODE_MAJOR) {
    const readyByUdid = new Map<string, CoreDeviceRawDevice>();
    for (const raw of rawDevices) {
      if (classifyDeviceEndpoint(raw, xcodeMajor).selectable) {
        readyByUdid.set(raw.udid, raw);
      }
    }
    for (const session of [...this.targets.values()]) {
      const live = readyByUdid.get(session.udid);
      if (!live || live.coreDeviceId !== session.coreDeviceId || live.iosVersion !== session.iosVersion) {
        this.retireTarget(session.token, "lost");
      }
    }
  }

  listDevices(signal?: AbortSignal): Promise<DeviceEndpoint[]> {
    return this.serializeHost(async () => {
      const host = await this.bridge.hostInfo(signal);
      const xcodeMajor = resolveXcodeMajor(host.xcodeVersion, host.xcodeMajor);
      const rawDevices = await this.bridge.listDevices(signal);
      this.reconcileInventory(rawDevices, xcodeMajor);
      return rawDevices.map((raw) => classifyDeviceEndpoint(raw, xcodeMajor));
    }, signal);
  }

  selectDevice(endpointId: string, request?: AbortSignal): Promise<IosSelectedTarget> {
    return this.serializeHost(async () => {
      const signal = AbortSignal.any([this.lifetime.signal, ...(request ? [request] : [])]);
      if (!endpointId.startsWith("ios:usb:")) {
        throw coreDeviceFailure("DEVICE_NOT_FOUND", `Signing-free CoreDevice mode only selects wired ios:usb:<UDID> endpoints (got ${endpointId}).`);
      }
      const udid = endpointId.slice("ios:usb:".length);
      if (!udid) throw coreDeviceFailure("DEVICE_NOT_FOUND");

      const host = await this.bridge.hostInfo(signal);
      const xcodeMajor = resolveXcodeMajor(host.xcodeVersion, host.xcodeMajor);
      const rawDevices = await this.bridge.listDevices(signal);
      this.reconcileInventory(rawDevices, xcodeMajor);
      const raw = rawDevices.find((entry) => entry.udid === udid);
      if (!raw) throw coreDeviceFailure("DEVICE_NOT_FOUND");

      if (raw.transport !== "wired") {
        throw new MobileUseError(
          "TRANSPORT_UNVERIFIED",
          "Signing-free CoreDevice mode requires a wired USB cable connection.",
          "Connect the iPhone to this Mac with a data-capable USB cable and retry mobile_select_device.",
        );
      }
      if (!raw.pairingState.includes("paired")) {
        throw coreDeviceFailure("DEVICE_UNAUTHORIZED");
      }
      if (!isSupportedCoreDeviceIosVersion(raw.iosVersion)) {
        throw coreDeviceFailure(
          "DEVICE_UNSUPPORTED",
          `Signing-free CoreDevice mode requires iOS 18.0+ (device ${udid} is running iOS ${raw.iosVersion || "unknown"}).`,
        );
      }
      if (raw.developerMode !== "enabled" || !raw.ddiServicesAvailable) {
        throw coreDeviceFailure("IOS_RUNTIME_NOT_READY");
      }
      const usesNativeUsbHid = isNativeUsbHidIosVersion(raw.iosVersion) && xcodeMajor >= NATIVE_UHID_XCODE_MAJOR;
      if (!usesNativeUsbHid && raw.btPaired === false) {
        throw new MobileUseError(
          "DEVICE_UNAUTHORIZED",
          "iOS 18–26 signing-free compatibility mode requires macOS Bluetooth pairing with the USB-connected iPhone.",
          "Pair this Mac and iPhone in Bluetooth settings, enable Settings > Accessibility > Touch > AssistiveTouch on the iPhone, or set MOBILE_USE_IOS_BT_ADDRESS if names differ.",
        );
      }

      const matchingActive = [...this.targets.values()].filter(
        (session) => session.endpointId === endpointId || session.udid === udid,
      );
      for (const existing of matchingActive) {
        let settled: Promise<void>;
        do {
          settled = existing.queue;
          await awaitTargetQueue(settled, signal);
        } while (existing.queue !== settled);
        this.retireTarget(existing.token, "stale");
      }

      const endpoint = classifyDeviceEndpoint(raw, xcodeMajor);
      const target: CoreDeviceTargetSession = {
        token: randomUUID(),
        endpointId,
        udid: raw.udid,
        coreDeviceId: raw.coreDeviceId,
        deviceName: raw.name,
        model: raw.model,
        iosVersion: raw.iosVersion,
        controller: new AbortController(),
        snapshot: undefined,
        recording: undefined,
        lost: false,
        queue: Promise.resolve(),
      };
      this.targets.set(target.token, target);
      try {
        await this.ensure(target, signal);
        this.hostLost = false;
        return {
          targetToken: target.token,
          endpoint,
          identity: {
            platform: "ios",
            vendorId: raw.coreDeviceId,
            iosVersion: raw.iosVersion,
            model: raw.model,
            udid: raw.udid,
          },
          capabilities: {
            tap: true,
            swipe: true,
            text: true,
            home: true,
            enter: true,
            wake: true,
            appLaunch: true,
            appTerminate: true,
            appList: true,
            appInstall: true,
            appUninstall: true,
            screenshot: true,
            unsupported: coreDeviceUnsupported,
          },
        };
      } catch (error) {
        this.targets.delete(target.token);
        this.onTargetDisposed?.(target.token, "cleared");
        target.controller.abort();
        throw error;
      }
    }, request);
  }

  private async readVerifiedUnlockedContext(target: CoreDeviceTargetSession, signal: AbortSignal) {
    await this.ensure(target, signal);
    const context = await this.bridge.readContext(target.udid, target.deviceName, signal);
    if (context.locked) {
      throw new MobileUseError(
        "MANUAL_UNLOCK_REQUIRED",
        "The iOS device is locked.",
        "Ask the user to unlock the iPhone manually on the device (or call mobile_wake for an unsecured screen); never enter passcodes in chat or automation.",
      );
    }
    checkCancelled(signal);
    return context;
  }

  private requiresVisualGuard(action: MobileAction, previous: CoreDeviceSnapshot): boolean {
    if (action.kind === "tap" || action.kind === "double_tap" || action.kind === "long_press") {
      if ("elementRef" in action.target) return false;
      const point = action.target;
      const candidates = previous.nodes.filter((item) => item.element.clickable && containsPoint(item.element.bounds, point));
      return candidates.length === 0;
    }
    if (action.kind === "swipe") {
      if (action.elementRef) {
        const index = previous.screen.observation.elements.findIndex((element) => element.ref === action.elementRef);
        const surface = previous.nodes[index];
        return Boolean(surface && !surface.name);
      }
      const candidates = previous.nodes.filter(
        (node) => node.element.scrollable && containsPoint(node.element.bounds, action.from),
      );
      if (candidates.length > 1) return false;
      const surface = candidates[0];
      return !surface || !surface.name;
    }
    return false;
  }

  private async capture(
    target: CoreDeviceTargetSession,
    signal: AbortSignal,
    includeScreenshot: boolean,
  ): Promise<CoreDeviceSnapshot> {
    const startedAt = new Date(this.now()).toISOString();
    const start = performance.now();
    const beforeCtx = await this.readVerifiedUnlockedContext(target, signal);
    let hierarchyDurationMs = 0;
    let screenshotDurationMs: number | null = null;

    const hierarchyPromise = (async () => {
      const hStart = performance.now();
      const rawRoot = await this.bridge.readHierarchy(target.udid, signal);
      const parsed = parseCoreDeviceHierarchy(rawRoot, beforeCtx.display.scale, beforeCtx.app.bundleId, beforeCtx.display);
      hierarchyDurationMs = Math.round(performance.now() - hStart);
      return parsed;
    })();

    const screenshotPromise = includeScreenshot
      ? (async () => {
          const sStart = performance.now();
          const captured = await this.bridge.captureScreenshot(target.udid, target.deviceName, signal);
          const decoded = decodePng(captured.png);
          if (decoded.width !== beforeCtx.display.width || decoded.height !== beforeCtx.display.height) {
            throw new MobileUseError(
              "STALE_OBSERVATION",
              "Captured screenshot dimensions do not match the CoreDevice display geometry.",
              "Observe again after rotation or display transitions settle.",
              true,
            );
          }
          screenshotDurationMs = Math.round(performance.now() - sStart);
          return captured.png;
        })()
      : Promise.resolve(null);

    const [hierarchyResult, screenshotResult] = await Promise.allSettled([hierarchyPromise, screenshotPromise]);
    if (hierarchyResult.status === "rejected") throw hierarchyResult.reason;
    if (screenshotResult.status === "rejected") throw screenshotResult.reason;

    const hierarchy = hierarchyResult.value;
    const image = screenshotResult.value;

    const afterCtx = await this.readVerifiedUnlockedContext(target, signal);
    if (
      beforeCtx.app.bundleId !== afterCtx.app.bundleId ||
      beforeCtx.app.pid !== afterCtx.app.pid ||
      JSON.stringify(beforeCtx.display) !== JSON.stringify(afterCtx.display)
    ) {
      throw new MobileUseError(
        "STALE_OBSERVATION",
        "The foreground iOS app or display geometry changed during observation.",
        "Observe again once the screen stabilizes.",
        true,
      );
    }

    const createdAt = this.now();
    const warnings = [
      "CoreDevice DDI active-app hierarchy and CoreMediaIO capture are non-atomic.",
      "Coordinates and element bounds are screenshot pixels, converted to normalized hardware digitizer coordinates at dispatch.",
      "iOS clickable/scrollable eligibility is inferred from native AX/XCUI roles and revalidated before dispatch.",
      ...(hierarchy.protectedContentOmitted
        ? ["Secure editor subtrees omitted from the hierarchy; screenshots are not redacted."]
        : []),
      ...(!includeScreenshot ? ["Screenshot capture skipped; coordinate gestures are not permitted."] : []),
    ];

    return {
      screen: {
        image,
        observation: {
          platform: "ios",
          observationId: randomUUID(),
          targetToken: target.token,
          capturedAt: new Date(createdAt).toISOString(),
          captureTiming: {
            startedAt,
            durationMs: Math.round(performance.now() - start),
            screenshotDurationMs,
            hierarchyDurationMs,
          },
          nonAtomic: true,
          display: beforeCtx.display,
          displayState: { status: "ok", error: null },
          screenshot: { status: includeScreenshot ? "ok" : "skipped", error: null },
          hierarchy: { status: "ok", error: null },
          hierarchyScope: "active-window",
          windows: [],
          elements: hierarchy.nodes.map((node, index) => ({ ...node.element, ref: `e${index + 1}` })),
          warnings,
        },
      },
      nodes: hierarchy.nodes,
      secureFieldFocused: hierarchy.secureFieldFocused,
      app: beforeCtx.app,
      display: beforeCtx.display,
      createdAt,
    };
  }

  observe(token: string, request?: AbortSignal, includeScreenshot = true): Promise<ObservedScreen> {
    return this.serializeTarget(
      token,
      async (target) => {
        target.snapshot = undefined;
        const snapshot = await this.capture(target, this.signal(target, request), includeScreenshot);
        target.snapshot = snapshot;
        return snapshot.screen;
      },
      request,
    );
  }

  private verifyNode(previous: CoreDeviceSnapshot, live: CoreDeviceSnapshot, before: IosNode | undefined): IosNode {
    const matches = before ? live.nodes.filter((node) => nodeSignature(node) === nodeSignature(before)) : [];
    const node = matches.length === 1 ? matches[0] : undefined;
    if (!before || !node || node.element.enabled !== true) {
      throw new MobileUseError(
        "ELEMENT_CHANGED",
        "The target iOS control is missing, ambiguous, disabled, or changed before input.",
        "Observe again and select one unchanged enabled control.",
      );
    }
    return node;
  }

  private visualGuard(previous: CoreDeviceSnapshot, live: CoreDeviceSnapshot, bounds: Rect) {
    const region = interactionRegion(previous.display, bounds);
    const before = previous.screen.image;
    const after = live.screen.image;
    if (!before || !after) {
      throw new MobileUseError(
        "CAPTURE_UNAVAILABLE",
        "Visual fallback requires usable screenshots from both observation and live revalidation.",
        "Observe again with includeScreenshot=true or use an actionable elementRef.",
      );
    }
    const difference = compareScreens(before, after, region);
    const metadata = (snapshot: CoreDeviceSnapshot) =>
      JSON.stringify(snapshot.nodes.filter((node) => intersects(node.element.bounds, region)).map(nodeSignature).sort());
    if (difference.regionChangedPixels || metadata(previous) !== metadata(live)) {
      throw new MobileUseError(
        "STALE_OBSERVATION",
        "The visual target or its surrounding metadata changed before input.",
        "Observe again. No input was sent.",
        false,
        false,
        {
          ...difference,
          protectedRegion: region,
          previousCapture: previous.screen.observation.captureTiming,
          currentCapture: live.screen.observation.captureTiming,
        },
      );
    }
  }

  private requirePixelPoint(point: { x: number; y: number }, snapshot: CoreDeviceSnapshot) {
    if (
      !Number.isSafeInteger(point.x) ||
      !Number.isSafeInteger(point.y) ||
      !containsPoint({ x: 0, y: 0, width: snapshot.display.width, height: snapshot.display.height }, point)
    ) {
      throw new MobileUseError(
        "INVALID_INPUT",
        "Requested coordinates are outside the verified iOS display bounds.",
        "Provide integer pixel coordinates within observation.display.",
      );
    }
  }

  private verifyFocusedEditor(previous: CoreDeviceSnapshot, live: CoreDeviceSnapshot): IosNode {
    if (previous.secureFieldFocused || live.secureFieldFocused) {
      throw new MobileUseError(
        "TEXT_INPUT_UNSUPPORTED",
        "Cannot type or press ENTER while a secure password field is focused.",
        "Authenticate manually on the iPhone; never enter or submit credentials through automation.",
      );
    }
    const liveFocused = live.nodes.filter((node) => node.element.editable && node.element.focused === true);
    const prevFocused = previous.nodes.filter((node) => node.element.editable && node.element.focused === true);
    const current = liveFocused.length === 1 ? liveFocused[0] : undefined;
    const before = prevFocused.length === 1 ? prevFocused[0] : undefined;
    if (!current || !before || nodeSignature(current) !== nodeSignature(before)) {
      throw new MobileUseError(
        "ELEMENT_CHANGED",
        "A unique unchanged focused non-password native iOS text field is required.",
        "Tap an approved non-sensitive text field, observe again, and verify focused=true before typing.",
      );
    }
    return this.verifyNode(previous, live, before);
  }

  private async assertContextUnchanged(target: CoreDeviceTargetSession, snapshot: CoreDeviceSnapshot, signal: AbortSignal) {
    const ctx = await this.readVerifiedUnlockedContext(target, signal);
    if (
      ctx.app.bundleId !== snapshot.app.bundleId ||
      ctx.app.pid !== snapshot.app.pid ||
      JSON.stringify(ctx.display) !== JSON.stringify(snapshot.display)
    ) {
      throw new MobileUseError(
        "STALE_OBSERVATION",
        "The foreground iOS app or display geometry changed before input dispatch.",
        "Observe again before dispatching input.",
      );
    }
  }

  private normalizePoint(point: { x: number; y: number }, display: CoreDeviceDisplay): { normX: number; normY: number } {
    return {
      normX: Math.min(1, Math.max(0, point.x / display.width)),
      normY: Math.min(1, Math.max(0, point.y / display.height)),
    };
  }

  private async dispatch(
    target: CoreDeviceTargetSession,
    action: MobileAction,
    previous: CoreDeviceSnapshot,
    live: CoreDeviceSnapshot,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    const refNode = (ref: string) => {
      const index = previous.screen.observation.elements.findIndex((element) => element.ref === ref);
      return previous.nodes[index];
    };
    const requireScreenshotForCoords = () => {
      if (!previous.screen.image) {
        throw new MobileUseError(
          "CAPTURE_UNAVAILABLE",
          "Screenshot capture was skipped for this observation; coordinate gestures are not permitted.",
          "Observe with includeScreenshot=true or target an enabled clickable elementRef.",
        );
      }
    };
    const verifyStartOverlap = (point: { x: number; y: number }, swipe = false) => {
      const sigs = (snapshot: CoreDeviceSnapshot) =>
        JSON.stringify(
          snapshot.nodes
            .filter((node) => (node.element.clickable || (swipe && node.element.scrollable)) && containsPoint(node.element.bounds, point))
            .map(nodeSignature)
            .sort(),
        );
      if (sigs(previous) !== sigs(live)) {
        throw new MobileUseError(
          "ELEMENT_CHANGED",
          "Controls or scrollable surfaces overlapping the gesture start point changed before input.",
          "Observe again and verify the intended uncovered target.",
        );
      }
    };

    const inputMeta = {
      iosVersion: target.iosVersion,
      ...(target.deviceName ? { deviceName: target.deviceName } : {}),
    };

    if (action.kind === "tap" || action.kind === "double_tap" || action.kind === "long_press") {
      let point: { x: number; y: number };
      if ("elementRef" in action.target) {
        const node = this.verifyNode(previous, live, refNode(action.target.elementRef));
        if (node.element.clickable !== true) {
          throw new MobileUseError(
            "ELEMENT_CHANGED",
            "The referenced iOS element is not an actionable tap target.",
            "Select an enabled clickable elementRef or provide explicit visual fallback bounds.",
          );
        }
        point = {
          x: Math.floor(node.element.bounds.x + node.element.bounds.width / 2),
          y: Math.floor(node.element.bounds.y + node.element.bounds.height / 2),
        };
      } else {
        requireScreenshotForCoords();
        point = action.target;
        this.requirePixelPoint(point, previous);
        const candidates = previous.nodes.filter((item) => item.element.clickable && containsPoint(item.element.bounds, point));
        if (candidates.length > 1) {
          throw new MobileUseError(
            "ELEMENT_CHANGED",
            "Multiple clickable iOS controls overlap the requested coordinate.",
            "Select an explicit elementRef instead of an ambiguous coordinate.",
          );
        }
        if (candidates[0]) {
          this.verifyNode(previous, live, candidates[0]);
        } else {
          const bounds = action.target.bounds;
          if (!bounds || !containsPoint(bounds, point)) {
            throw new MobileUseError(
              "INVALID_INPUT",
              "Coordinate input without a unique clickable metadata control requires complete target.bounds containing the point.",
              "Provide target.bounds covering the visible control or use an actionable elementRef.",
            );
          }
          this.visualGuard(previous, live, bounds);
        }
      }
      this.requirePixelPoint(point, live);
      verifyStartOverlap(point);
      await this.assertContextUnchanged(target, live, signal);
      const { normX, normY } = this.normalizePoint(point, live.display);
      if (action.kind === "double_tap") {
        return this.bridge.doubleTap(target.udid, normX, normY, action.delayMs, signal, inputMeta);
      }
      if (action.kind === "long_press") {
        await this.bridge.longPress(target.udid, normX, normY, signal, inputMeta);
        return undefined;
      }
      await this.bridge.tap(target.udid, normX, normY, signal, inputMeta);
      return undefined;
    }

    if (action.kind === "swipe") {
      requireScreenshotForCoords();
      this.requirePixelPoint(action.from, previous);
      this.requirePixelPoint(action.to, previous);
      const candidates = action.elementRef
        ? [refNode(action.elementRef)]
        : previous.nodes.filter((node) => node.element.scrollable && containsPoint(node.element.bounds, action.from));
      if (candidates.length > 1) {
        throw new MobileUseError(
          "ELEMENT_CHANGED",
          "Multiple scrollable iOS surfaces contain the swipe start point.",
          "Specify the intended scrollable elementRef.",
        );
      }
      const surface = candidates[0];
      if (surface || action.elementRef) {
        const node = this.verifyNode(previous, live, surface);
        if (
          !node.element.scrollable ||
          !containsPoint(node.element.bounds, action.from) ||
          !containsPoint(node.element.bounds, action.to)
        ) {
          throw new MobileUseError(
            "ELEMENT_CHANGED",
            "The swipe endpoints must remain inside an unchanged enabled scrollable surface.",
            "Choose in-bounds swipe endpoints inside the observed scrollable container.",
          );
        }
        verifyStartOverlap(action.from, true);
        if (!node.name) {
          this.visualGuard(previous, live, node.element.bounds);
        }
      } else {
        if (!action.bounds || !containsPoint(action.bounds, action.from) || !containsPoint(action.bounds, action.to)) {
          throw new MobileUseError(
            "INVALID_INPUT",
            "Swiping without a unique scrollable metadata surface requires explicit bounds containing both endpoints.",
            "Provide complete swipe surface bounds or an enabled scrollable elementRef.",
          );
        }
        this.visualGuard(previous, live, action.bounds);
      }
      await this.assertContextUnchanged(target, live, signal);
      const fromNorm = this.normalizePoint(action.from, live.display);
      const toNorm = this.normalizePoint(action.to, live.display);
      await this.bridge.swipe(
        target.udid,
        fromNorm.normX,
        fromNorm.normY,
        toNorm.normX,
        toNorm.normY,
        action.durationMs,
        signal,
        inputMeta,
      );
      return undefined;
    }

    if (action.kind === "type_text") {
      this.verifyFocusedEditor(previous, live);
      await this.assertContextUnchanged(target, live, signal);
      await this.bridge.typeText(target.udid, action.text, signal, inputMeta);
      return undefined;
    }

    if (action.kind === "key") {
      if (action.key === "HOME") {
        await this.assertContextUnchanged(target, live, signal);
        await this.bridge.home(target.udid, signal, inputMeta);
        return undefined;
      }
      if (action.key === "ENTER") {
        this.verifyFocusedEditor(previous, live);
        await this.assertContextUnchanged(target, live, signal);
        await this.bridge.enter(target.udid, signal, inputMeta);
        return undefined;
      }
      throw new MobileUseError(
        "UNSUPPORTED_OPERATION",
        `Key ${action.key} is not supported on iOS targets.`,
        "iOS supports HOME and ENTER only; never simulate BACK with a guessed swipe.",
      );
    }

    throw new MobileUseError(
      "UNSUPPORTED_OPERATION",
      `Action ${action.kind} is not supported through mobile_tap/swipe/input/press_key on iOS.`,
      "Use mobile_app_management for app lifecycle operations.",
    );
  }

  act(token: string, observationId: string, input: unknown, request?: AbortSignal): Promise<ActionResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        const parsed = actionSchema.safeParse(input);
        if (!parsed.success) {
          throw new MobileUseError(
            "INVALID_INPUT",
            "The action does not match the supported bounded action schema.",
            "Provide valid action arguments matching the mobile_* tool schema.",
          );
        }
        const action = parsed.data;
        const previous = target.snapshot;
        target.snapshot = undefined;
        const age = previous ? this.now() - previous.createdAt : -1;
        if (
          !previous ||
          previous.screen.observation.observationId !== observationId ||
          previous.screen.observation.targetToken !== token ||
          age < 0 ||
          age > OBSERVATION_MAX_AGE_MS
        ) {
          throw new MobileUseError(
            "STALE_OBSERVATION",
            "The observation is missing, expired, or already consumed.",
            "Call mobile_observe again; each observation authorizes at most one action attempt.",
          );
        }
        if ((action.kind === "key" && action.key !== "HOME" && action.key !== "ENTER") || action.kind === "launch_app") {
          throw new MobileUseError(
            "UNSUPPORTED_OPERATION",
            "Unsupported action on iOS target.",
            "iOS supports tap, double_tap, long_press, swipe, type_text, HOME, and ENTER.",
          );
        }
        if (action.kind === "type_text" && /[\u0000-\u001f\u007f-\u009f]/.test(action.text)) {
          throw new MobileUseError(
            "TEXT_INPUT_UNSUPPORTED",
            "iOS text input cannot contain control characters or line breaks.",
            "Use plain printable text; use mobile_press_key with ENTER only when explicitly authorized.",
          );
        }

        const signal = this.signal(target, request);
        const includeScreenshot = previous.screen.observation.screenshot.status !== "skipped";
        let live: CoreDeviceSnapshot;
        if (action.kind === "key" && action.key === "HOME") {
          live = previous;
        } else {
          const needLiveScreenshot = includeScreenshot && this.requiresVisualGuard(action, previous);
          live = await this.capture(target, signal, needLiveScreenshot);
          if (
            JSON.stringify(previous.display) !== JSON.stringify(live.display) ||
            previous.app.bundleId !== live.app.bundleId ||
            previous.app.pid !== live.app.pid
          ) {
            throw new MobileUseError(
              "STALE_OBSERVATION",
              "The foreground iOS app or display geometry changed since the observation was captured.",
              "Observe again before dispatching input.",
            );
          }
        }

        let gestureTiming: ActionResult["gestureTiming"];
        try {
          const actualGapMs = await this.dispatch(target, action, previous, live, signal);
          if (action.kind === "double_tap" && actualGapMs !== undefined) {
            gestureTiming = { requestedDelayMs: action.delayMs, actualGapMs };
          }
        } catch (error) {
          const failure = publicError(error);
          if (invalidatingCodes.has(failure.code)) this.retireTarget(target.token, "lost");
          if (!failure.actionMayHaveRun) throw failure;
          return {
            dispatchStatus: "outcome-unknown",
            verificationStatus: "unverified",
            after: null,
            error: { ...failure.toJSON(), retryable: false, actionMayHaveRun: true },
          };
        }

        try {
          const after = await this.capture(target, signal, includeScreenshot);
          target.snapshot = after;
          return {
            dispatchStatus: "dispatched",
            verificationStatus: "requires-observation-review",
            after: after.screen,
            error: null,
            ...(gestureTiming ? { gestureTiming } : {}),
          };
        } catch (error) {
          const failure = publicError(error);
          if (invalidatingCodes.has(failure.code)) this.retireTarget(target.token, "lost");
          return {
            dispatchStatus: "dispatched",
            verificationStatus: "unverified",
            after: null,
            error: { ...failure.toJSON(), retryable: false, actionMayHaveRun: true },
            ...(gestureTiming ? { gestureTiming } : {}),
          };
        }
      },
      request,
    );
  }

  wake(token: string, request?: AbortSignal): Promise<WakeResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        target.snapshot = undefined;
        const signal = this.signal(target, request);
        await this.ensure(target, signal);
        const before = await this.bridge.readContext(target.udid, target.deviceName, signal);
        if (!before.locked) {
          await this.ensure(target, signal);
          return { status: "awake-and-unlocked", keyguardDismissed: false };
        }
        await this.bridge.wake(
          target.udid,
          true,
          signal,
          { iosVersion: target.iosVersion, ...(target.deviceName ? { deviceName: target.deviceName } : {}) },
        );
        try {
          const after = await this.bridge.readContext(target.udid, target.deviceName, signal);
          await this.ensure(target, signal);
          if (after.locked) {
            throw new MobileUseError(
              "MANUAL_UNLOCK_REQUIRED",
              "The iPhone requires passcode or biometric authentication.",
              "Ask the user to unlock the device manually; never enter credentials via automation.",
              false,
              true,
            );
          }
          return { status: "awake-and-unlocked", keyguardDismissed: true };
        } catch (error) {
          const failure = publicError(error);
          throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
        }
      },
      request,
    );
  }

  listApps(token: string, request?: AbortSignal): Promise<IosInstalledApps> {
    return this.serializeTarget(
      token,
      async (target) => {
        const signal = this.signal(target, request);
        await this.ensure(target, signal);
        const bundleIds = await this.bridge.listApps(target.udid, signal);
        await this.ensure(target, signal);
        return parseIosInstalledApps(JSON.stringify(bundleIds));
      },
      request,
    );
  }

  getForegroundApp(token: string, request?: AbortSignal): Promise<IosForegroundApp> {
    return this.serializeTarget(
      token,
      async (target) => {
        const signal = this.signal(target, request);
        await this.ensure(target, signal);
        const ctx = await this.bridge.readContext(target.udid, target.deviceName, signal);
        await this.ensure(target, signal);
        return { platform: "ios", packageName: ctx.app.bundleId, pid: ctx.app.pid };
      },
      request,
    );
  }

  launchApp(token: string, packageName: string, request?: AbortSignal): Promise<IosAppOperationResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        if (!iosBundleIdSchema.safeParse(packageName).success) {
          throw new MobileUseError(
            "INVALID_INPUT",
            "Invalid iOS Bundle ID.",
            "Provide an exact iOS Bundle ID (for example com.example.app).",
          );
        }
        target.snapshot = undefined;
        const signal = this.signal(target, request);
        await this.readVerifiedUnlockedContext(target, signal);
        await this.bridge.launchApp(target.udid, packageName, signal);
        try {
          const ctx = await this.bridge.readContext(target.udid, target.deviceName, signal);
          await this.ensure(target, signal);
          if (ctx.app.bundleId !== packageName) {
            throw new MobileUseError(
              "APP_LAUNCH_FAILED",
              "The requested iOS app was not confirmed in the foreground.",
              "Check the iPhone screen before attempting another launch.",
              false,
              true,
            );
          }
          return { platform: "ios", status: "launched", packageName };
        } catch (error) {
          const failure = publicError(error);
          throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
        }
      },
      request,
    );
  }

  terminateApp(token: string, packageName: string, request?: AbortSignal): Promise<IosAppOperationResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        if (!iosBundleIdSchema.safeParse(packageName).success) {
          throw new MobileUseError(
            "INVALID_INPUT",
            "Invalid iOS Bundle ID.",
            "Provide an exact iOS Bundle ID (for example com.example.app).",
          );
        }
        if (packageName.toLowerCase() === "com.apple.springboard") {
          throw new MobileUseError(
            "APP_TERMINATE_FAILED",
            "Cannot terminate the iOS system shell (com.apple.springboard).",
            "Choose a user or business application Bundle ID.",
          );
        }
        target.snapshot = undefined;
        const signal = this.signal(target, request);
        await this.ensure(target, signal);
        const before = await this.bridge.readContext(target.udid, target.deviceName, signal);
        if (before.app.bundleId !== packageName) {
          await this.ensure(target, signal);
          return { platform: "ios", status: "terminated", packageName };
        }
        await this.bridge.terminateApp(target.udid, before.app.pid, signal);
        try {
          const after = await this.bridge.readContext(target.udid, target.deviceName, signal);
          await this.ensure(target, signal);
          if (after.app.bundleId === packageName) {
            throw new MobileUseError(
              "APP_TERMINATE_FAILED",
              "The iOS app remained in the foreground after termination.",
              "Inspect the device manually before retrying.",
              false,
              true,
            );
          }
          return { platform: "ios", status: "terminated", packageName };
        } catch (error) {
          const failure = publicError(error);
          throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
        }
      },
      request,
    );
  }

  installApp(token: string, filePath: string, request?: AbortSignal): Promise<IosAppOperationResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        target.snapshot = undefined;
        const signal = this.signal(target, request);
        const resolved = await localIpaFile(filePath, signal);
        await this.ensure(target, signal);
        await this.bridge.installApp(target.udid, resolved, signal);
        try {
          await this.ensure(target, signal);
          return { platform: "ios", status: "installed", packageName: null };
        } catch (error) {
          const failure = publicError(error);
          throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
        }
      },
      request,
    );
  }

  uninstallApp(token: string, packageName: string, request?: AbortSignal): Promise<IosAppOperationResult> {
    return this.serializeTarget(
      token,
      async (target) => {
        if (!iosBundleIdSchema.safeParse(packageName).success) {
          throw new MobileUseError(
            "INVALID_INPUT",
            "Invalid iOS Bundle ID.",
            "Provide an exact user-installed iOS Bundle ID.",
          );
        }
        if (packageName.toLowerCase() === "com.apple.springboard") {
          throw new MobileUseError(
            "APP_UNINSTALL_FAILED",
            "Cannot uninstall the iOS system shell (com.apple.springboard).",
            "Choose a user-installed application Bundle ID.",
          );
        }
        target.snapshot = undefined;
        const signal = this.signal(target, request);
        await this.ensure(target, signal);
        await this.bridge.uninstallApp(target.udid, packageName, signal);
        try {
          await this.ensure(target, signal);
          return { platform: "ios", status: "uninstalled", packageName };
        } catch (error) {
          const failure = publicError(error);
          throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
        }
      },
      request,
    );
  }

  private toScreenRecording(rec: ActiveRecording): ScreenRecording {
    const status: ScreenRecording["status"] =
      rec.state === "completed-unsaved" || rec.state === "stopped-failed" ? "completed" : rec.state;
    return {
      recordingId: rec.recordingId,
      status,
      startedAt: rec.startedAt,
      timeLimitSeconds: rec.timeLimitSeconds,
      filePath: rec.outputPath,
      ...(rec.savedBytes !== null ? { sizeBytes: rec.savedBytes } : {}),
    };
  }

  private toRecordingStatus(rec: ActiveRecording | undefined): RecordingStatus {
    if (!rec || rec.state === "stopped-failed") {
      return { status: "idle" };
    }
    return this.toScreenRecording(rec);
  }

  screenRecording(token: string, input: RecordingAction, request?: AbortSignal): Promise<RecordingResult> {
    const parsed = recordingActionSchema.safeParse(input);
    if (!parsed.success) {
      return Promise.reject(
        this.tagError(
          new MobileUseError(
            "INVALID_INPUT",
            "The screen recording action is invalid.",
            "Use capabilities to inspect native limits, start with a local .mp4 path and optional positive integer timeLimitSeconds, status, or stop with the recording ID.",
          ),
        ),
      );
    }
    const action = parsed.data;
    return this.serializeTarget(
      token,
      async (target) => {
        const signal = this.signal(target, request);
        if (action.kind === "capabilities") {
          await this.ensure(target, signal);
          await this.bridge.recordingCapabilities(target.udid, target.deviceName, signal);
          const caps: RecordingCapabilities = {
            status: "available",
            source: "device-help",
            unlimitedSupported: true,
            maxTimeLimitSeconds: MAX_RECORDING_TIME_SECONDS,
            nativeDefaultTimeLimitSeconds: MAX_RECORDING_TIME_SECONDS,
          };
          return caps;
        }

        if (action.kind === "start") {
          target.snapshot = undefined;
          if (target.recording && target.recording.state !== "saved" && target.recording.state !== "stopped-failed") {
            throw new MobileUseError(
              "RECORDING_ACTIVE",
              "This iOS selection already has an active or unsaved screen recording.",
              "Stop and save the active recording before starting another.",
            );
          }
          const destination = await recordingDestination(action.filePath, signal, this.options.recordingPathOptions);
          await this.readVerifiedUnlockedContext(target, signal);
          await this.bridge.recordingCapabilities(target.udid, target.deviceName, signal);
          const stateDir = await this.bridge.stateDirectory(signal);
          const recordingId = randomUUID();
          const stagingPath = path.join(stateDir, `recording-${recordingId}.mp4`);
          const startedAt = new Date(this.now()).toISOString();
          const started = await this.bridge.recordingStart(
            {
              udid: target.udid,
              recordingId,
              stagingPath,
              deviceName: target.deviceName,
              ...(action.timeLimitSeconds !== undefined ? { timeLimitSeconds: action.timeLimitSeconds } : {}),
            },
            signal,
          );
          const rec: ActiveRecording = {
            recordingId,
            startedAt,
            outputPath: destination,
            stagingPath,
            timeLimitSeconds: action.timeLimitSeconds ?? null,
            state: started.state,
            savedBytes: null,
            stagingCleaned: false,
            ...(started.error ? { errorMessage: started.error } : {}),
          };
          target.recording = rec;
          return this.toScreenRecording(rec);
        }

        if (action.kind === "status") {
          const rec = target.recording;
          if (!rec) {
            return { status: "idle" };
          }
          if (rec.state === "saved") {
            return this.toScreenRecording(rec);
          }
          if (rec.state === "stopped-failed") {
            throw new MobileUseError(
              "RECORDING_STOP_FAILED",
              rec.errorMessage ?? "The CoreDevice screen recorder failed before finalizing the MP4.",
              "Inspect free disk space and USB connection before starting a new recording.",
              false,
              true,
            );
          }
          const live = await this.bridge.recordingStatus(rec.recordingId, signal);
          rec.state = live.state;
          if (live.error) rec.errorMessage = live.error;
          if (rec.state === "stopped-failed") {
            throw new MobileUseError(
              "RECORDING_STOP_FAILED",
              rec.errorMessage ?? "The CoreDevice screen recorder failed before finalizing the MP4.",
              "Inspect free disk space and USB connection before starting a new recording.",
              false,
              true,
            );
          }
          return this.toRecordingStatus(rec);
        }

        // action.kind === "stop"
        target.snapshot = undefined;
        const rec = target.recording;
        if (!rec || rec.recordingId !== action.recordingId) {
          throw new MobileUseError(
            "RECORDING_NOT_FOUND",
            "That recording ID does not belong to this iOS selection.",
            "Use the recordingId returned by start on the same targetToken.",
          );
        }
        if (rec.state === "saved") {
          if (!rec.stagingCleaned) {
            try {
              await rm(rec.stagingPath, { force: true });
              rec.stagingCleaned = true;
            } catch {
              throw new MobileUseError(
                "RECORDING_CLEANUP_FAILED",
                "The MP4 was already saved, but temporary staging files could not be removed.",
                "The saved path is available in status.",
                false,
                true,
              );
            }
          }
          return this.toRecordingStatus(rec);
        }

        if (rec.state === "starting" || rec.state === "recording") {
          const stopped = await this.bridge.recordingStop(rec.recordingId, signal);
          rec.state = stopped.state;
          if (stopped.error) rec.errorMessage = stopped.error;
        }
        if (rec.state === "stopped-failed") {
          throw new MobileUseError(
            "RECORDING_STOP_FAILED",
            rec.errorMessage ?? "The CoreDevice screen recorder failed before finalizing the MP4.",
            "Inspect free disk space and USB connection before starting a new recording.",
            false,
            true,
          );
        }

        const validatedBytes = await validateCoreDeviceRecordingFile(rec.stagingPath, signal);
        try {
          const handle = await open(rec.outputPath, "wx");
          try {
            await pipeline(createReadStream(rec.stagingPath), handle.createWriteStream());
          } finally {
            await handle.close().catch(() => undefined);
          }
        } catch {
          throw new MobileUseError(
            "RECORDING_EXPORT_FAILED",
            "The MP4 could not be saved to the approved destination.",
            "Check free space and permissions. Existing files are never overwritten; the completed staging recording is retained.",
            false,
            true,
          );
        }
        rec.state = "saved";
        rec.savedBytes = validatedBytes;
        try {
          await rm(rec.stagingPath, { force: true });
          rec.stagingCleaned = true;
        } catch {
          throw new MobileUseError(
            "RECORDING_CLEANUP_FAILED",
            "The MP4 was saved, but temporary recording staging files could not be removed.",
            "The saved path is available in status.",
            false,
            true,
          );
        }
        return this.toScreenRecording(rec);
      },
      request,
    );
  }

  startAdbServer(signal?: AbortSignal): Promise<AdbServerResult> {
    return this.serializeHost(async () => {
      throw new MobileUseError(
        "UNSUPPORTED_OPERATION",
        "ADB server management is supported only for Android targets.",
        "Use mobile_doctor and mobile_list_devices for iOS targets.",
      );
    }, signal);
  }

  prepareGestures(token: string, signal?: AbortSignal): Promise<PreparedGestures> {
    return this.serializeTarget(
      token,
      async () => {
        throw new MobileUseError(
          "UNSUPPORTED_OPERATION",
          "Android gesture helper preparation is not needed or supported on iOS.",
          "Call mobile_tap directly with action.kind='double_tap' on iOS targets.",
        );
      },
      signal,
    );
  }

  prepareTextInput(token: string, signal?: AbortSignal): Promise<PreparedTextInput> {
    return this.serializeTarget(
      token,
      async () => {
        throw new MobileUseError(
          "UNSUPPORTED_OPERATION",
          "Android text helper preparation is not needed or supported on iOS.",
          "Call mobile_input_text directly with action.kind='type_text' on iOS targets.",
        );
      },
      signal,
    );
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.lifetime.abort();
    for (const session of this.targets.values()) {
      session.controller.abort();
      session.snapshot = undefined;
      this.cleanupSessionRecordingBestEffort(session);
    }
    this.closing ??= (async () => {
      await this.hostQueue;
      await Promise.all([...this.targets.values()].map((session) => session.queue));
      this.targets.clear();
      await this.bridge.close();
    })();
    return this.closing;
  }
}
