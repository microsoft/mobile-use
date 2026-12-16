import type { ErrorInfo } from "./errors.js";
import type { IosRuntimeAction, IosRuntimeStatus } from "./ios/runtime.js";
import type { AndroidSetupGuidance } from "./prompts/android/setup.js";
import type { IosSetupGuidance } from "./prompts/multi-platform/ios-setup.js";
import type { MultiPlatformSetupGuidance } from "./prompts/multi-platform/setup.js";
import type {
  ActionResult, AdbServerResult, AppOperationResult, DeviceEndpoint, ForegroundApp, InstalledApps,
  ObservedScreen, PreparedGestures, PreparedTextInput, RecordingAction, RecordingResult, SelectedTarget, WakeResult,
} from "./types.js";

export type MobilePlatform = "android" | "ios";

export type TargetDisposition = "retired" | "cleared";

export type IosSetupMode = "managed" | "external" | "coredevice";

export type TargetDisposedHandler = (
  token: string,
  disposition: TargetDisposition,
  meta?: { iosManaged?: boolean; iosMode?: IosSetupMode },
) => void;

export interface PlatformFilterOptions {
  platform?: MobilePlatform;
}

export interface AndroidDoctor {
  status: "ready";
  platform: "android";
  adbExecutable: string;
  platformToolsVersion: string;
}

export type IosDoctor = {
  status: "ready";
  platform: "ios";
  wdaUrl: string;
  iosVersion: string;
  model: string;
  runtime?: IosRuntimeStatus;
} | {
  status: "runtime-not-ready";
  platform: "ios";
  goIosVersion: string;
  runtime: IosRuntimeStatus;
} | {
  status: "ready";
  platform: "ios";
  mode: "coredevice";
  xcodeVersion: string;
  bridgePath: string;
  deviceCount: number;
  iosVersion?: string;
  model?: string;
};

export type MobileDoctor = AndroidDoctor | IosDoctor;

export interface IosSelectedTarget {
  targetToken: string;
  endpoint: DeviceEndpoint;
  identity: { platform: "ios"; vendorId: string; iosVersion: string; model: string; udid?: string };
  capabilities: {
    tap: true;
    swipe: true;
    text: true;
    home: true;
    enter: true;
    wake: true;
    appLaunch: true;
    appTerminate: boolean;
    appList: boolean;
    appInstall: boolean;
    appUninstall: boolean;
    screenshot: true;
    unsupported: readonly string[];
  };
}

export interface IosForegroundApp {
  platform: "ios";
  packageName: string;
  pid: number;
}

export interface IosInstalledApps {
  platform: "ios";
  apps: { packageName: string }[];
}

export interface IosAppOperationResult {
  platform: "ios";
  status: "launched" | "terminated" | "installed" | "uninstalled";
  packageName: string | null;
}

export type AndroidPlatformDoctor =
  | (AndroidDoctor & { setup: AndroidSetupGuidance })
  | { status: "unavailable"; platform: "android"; error: ErrorInfo; setup?: AndroidSetupGuidance };

export type IosPlatformDoctor =
  | (IosDoctor & { setup: IosSetupGuidance })
  | { status: "unavailable"; platform: "ios"; error: ErrorInfo; setup?: IosSetupGuidance };

export type MultiPlatformDoctor =
  | {
      status: "ready" | "partial";
      platforms: { android: AndroidPlatformDoctor; ios: IosPlatformDoctor };
      setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance;
    }
  | (AndroidDoctor & {
      platforms: { android: AndroidDoctor & { setup: AndroidSetupGuidance } };
      setup: AndroidSetupGuidance;
    })
  | (IosDoctor & {
      platforms: { ios: IosDoctor & { setup: IosSetupGuidance } };
      setup: IosSetupGuidance;
    });

export type AndroidPlatformDevices =
  | { status: "ok"; platform: "android"; deviceCount: number; setup: AndroidSetupGuidance }
  | { status: "unavailable"; platform: "android"; error: ErrorInfo; setup?: AndroidSetupGuidance };

export type IosPlatformDevices =
  | { status: "ok"; platform: "ios"; deviceCount: number; setup: IosSetupGuidance }
  | { status: "unavailable"; platform: "ios"; error: ErrorInfo; setup?: IosSetupGuidance };

export interface MultiPlatformDeviceList {
  devices: DeviceEndpoint[];
  platforms: {
    android?: AndroidPlatformDevices;
    ios?: IosPlatformDevices;
  };
  setup: AndroidSetupGuidance | IosSetupGuidance | MultiPlatformSetupGuidance;
}

interface CommonTargetMethods {
  startAdbServer(signal?: AbortSignal): Promise<AdbServerResult>;
  observe(targetToken: string, signal?: AbortSignal, includeScreenshot?: boolean): Promise<ObservedScreen>;
  wake(targetToken: string, signal?: AbortSignal): Promise<WakeResult>;
  prepareGestures(targetToken: string, signal?: AbortSignal): Promise<PreparedGestures>;
  prepareTextInput(targetToken: string, signal?: AbortSignal): Promise<PreparedTextInput>;
  act(targetToken: string, observationId: string, input: unknown, signal?: AbortSignal): Promise<ActionResult>;
  screenRecording(targetToken: string, action: RecordingAction, signal?: AbortSignal): Promise<RecordingResult>;
}

export interface AndroidMobileService extends CommonTargetMethods {
  readonly platform: "android";
  onTargetDisposed?: TargetDisposedHandler;
  doctor(signal?: AbortSignal): Promise<AndroidDoctor>;
  listDevices(signal?: AbortSignal): Promise<DeviceEndpoint[]>;
  selectDevice(endpointId: string, signal?: AbortSignal): Promise<SelectedTarget>;
  listApps(targetToken: string, signal?: AbortSignal): Promise<InstalledApps>;
  getForegroundApp(targetToken: string, signal?: AbortSignal): Promise<ForegroundApp | null>;
  launchApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult>;
  terminateApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult>;
  installApp(targetToken: string, filePath: string, signal?: AbortSignal): Promise<AppOperationResult>;
  uninstallApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult>;
  stop(): void | Promise<void>;
}

export interface IosMobileService extends CommonTargetMethods {
  readonly platform: "ios";
  readonly setupMode?: IosSetupMode;
  readonly iosRuntime?: (action: IosRuntimeAction, signal?: AbortSignal) => Promise<IosRuntimeStatus>;
  readonly prefersExternalSetup?: boolean;
  onTargetDisposed?: TargetDisposedHandler;
  doctor(signal?: AbortSignal): Promise<IosDoctor>;
  listDevices(signal?: AbortSignal): Promise<DeviceEndpoint[]>;
  selectDevice(endpointId: string, signal?: AbortSignal): Promise<IosSelectedTarget>;
  listApps(targetToken: string, signal?: AbortSignal): Promise<IosInstalledApps>;
  getForegroundApp(targetToken: string, signal?: AbortSignal): Promise<IosForegroundApp | null>;
  launchApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<IosAppOperationResult>;
  terminateApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<IosAppOperationResult>;
  installApp(targetToken: string, filePath: string, signal?: AbortSignal): Promise<IosAppOperationResult>;
  uninstallApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<IosAppOperationResult>;
  stop(): void | Promise<void>;
}

export interface MultiPlatformService extends CommonTargetMethods {
  readonly platform: "multi-platform";
  readonly iosManaged: boolean;
  readonly defaultIosManaged?: boolean;
  readonly defaultIosMode?: boolean | IosSetupMode;
  iosRuntime(action: IosRuntimeAction, signal?: AbortSignal): Promise<IosRuntimeStatus>;
  doctor(options?: PlatformFilterOptions | AbortSignal, signal?: AbortSignal): Promise<MultiPlatformDoctor>;
  listDevices(options?: PlatformFilterOptions | AbortSignal, signal?: AbortSignal): Promise<MultiPlatformDeviceList>;
  selectDevice(endpointId: string, signal?: AbortSignal): Promise<SelectedTarget | IosSelectedTarget>;
  listApps(targetToken: string, signal?: AbortSignal): Promise<InstalledApps | IosInstalledApps>;
  getForegroundApp(targetToken: string, signal?: AbortSignal): Promise<ForegroundApp | IosForegroundApp | null>;
  launchApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult | IosAppOperationResult>;
  terminateApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult | IosAppOperationResult>;
  installApp(targetToken: string, filePath: string, signal?: AbortSignal): Promise<AppOperationResult | IosAppOperationResult>;
  uninstallApp(targetToken: string, packageName: string, signal?: AbortSignal): Promise<AppOperationResult | IosAppOperationResult>;
  stop(): Promise<void>;
}

export type MobileService = AndroidMobileService | IosMobileService;
