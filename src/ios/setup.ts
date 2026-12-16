import type { ErrorCode } from "../errors.js";
import type { IosDoctor, IosSetupMode } from "../mobile-service.js";
import {
  buildIosSelectDeviceSetup,
  coreDeviceIosSetup,
  iosRuntimeSetup,
  iosSetup,
  managedIosSetup,
  type IosSetupGuidance,
} from "../prompts/multi-platform/ios-setup.js";
import type { DeviceEndpoint } from "../types.js";

export { coreDeviceIosSetup, iosRuntimeSetup, iosSetup, managedIosSetup };

export type IosSetupBinding = boolean | IosSetupMode;

const iosErrorBindings = new WeakMap<object, IosSetupBinding>();

export function isManagedIosEndpointId(endpointId: string): boolean {
  return endpointId.startsWith("ios:usb:");
}

export function tagIosErrorBinding<T>(error: T, managed: IosSetupBinding): T {
  if (typeof error === "object" && error !== null && !iosErrorBindings.has(error)) {
    iosErrorBindings.set(error, managed);
  }
  return error;
}

export function getIosErrorBinding(error: unknown): IosSetupBinding | undefined {
  return typeof error === "object" && error !== null ? iosErrorBindings.get(error) : undefined;
}

const iosErrorCodes = new Set<ErrorCode>([
  "WDA_CONFIG_INVALID",
  "WDA_UNAVAILABLE",
  "WDA_RESPONSE_INVALID",
  "WDA_SESSION_CONFLICT",
  "TRANSPORT_LOST",
  "TRANSPORT_UNVERIFIED",
  "DEVICE_NOT_FOUND",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_OFFLINE",
  "DEVICE_UNSUPPORTED",
  "UNSUPPORTED_HOST",
  "IOS_RUNTIME_CONFIG_INVALID",
  "IOS_RUNTIME_NOT_READY",
  "IOS_RUNTIME_CONFLICT",
  "IOS_RUNTIME_FAILED",
  "IOS_RUNTIME_CLEANUP_FAILED",
  "IOS_USB_UNAVAILABLE",
]);

const iosRuntimeErrorCodes = new Set<ErrorCode>([
  "IOS_RUNTIME_CONFIG_INVALID",
  "IOS_RUNTIME_NOT_READY",
  "IOS_RUNTIME_CONFLICT",
  "IOS_RUNTIME_FAILED",
  "IOS_RUNTIME_CLEANUP_FAILED",
]);

export function setupForIosDoctor(doc: IosDoctor): IosSetupGuidance {
  if ("mode" in doc) {
    return coreDeviceIosSetup;
  }
  if (doc.status === "runtime-not-ready") {
    return managedIosSetup;
  }
  const isManagedBinding = Boolean(
    doc.runtime && (
      doc.runtime.wdaUrl === doc.wdaUrl ||
      doc.runtime.runtimes?.some((entry) => entry.wdaUrl === doc.wdaUrl)
    ),
  );
  return isManagedBinding ? managedIosSetup : iosSetup;
}

export function setupForIosError(code: ErrorCode, managed: IosSetupBinding = false): IosSetupGuidance | undefined {
  if (managed === "coredevice") {
    return iosErrorCodes.has(code) || code === "UNSUPPORTED_OPERATION" ? coreDeviceIosSetup : undefined;
  }
  if (!iosErrorCodes.has(code)) return undefined;
  if (iosRuntimeErrorCodes.has(code)) {
    return iosRuntimeSetup;
  }
  if (code === "IOS_USB_UNAVAILABLE") {
    return managedIosSetup;
  }
  if (code === "WDA_CONFIG_INVALID") {
    return iosSetup;
  }
  return managed === true || managed === "managed" ? managedIosSetup : iosSetup;
}

export function setupForIosDevices(
  devices: readonly DeviceEndpoint[],
  defaultManaged: IosSetupBinding = false,
): IosSetupGuidance {
  const selectable = devices.filter((device) => device.selectable);
  if (defaultManaged === "coredevice") {
    return selectable.length > 0 ? buildIosSelectDeviceSetup("coredevice") : coreDeviceIosSetup;
  }
  const fallbackManaged = defaultManaged === true || defaultManaged === "managed";
  if (selectable.length > 0) {
    const hasManaged = selectable.some((device) => isManagedIosEndpointId(device.endpointId));
    const hasExternal = selectable.some((device) => !isManagedIosEndpointId(device.endpointId));
    if (hasManaged && hasExternal) {
      return buildIosSelectDeviceSetup("mixed");
    }
    return buildIosSelectDeviceSetup(hasManaged);
  }
  if (devices.some((device) => isManagedIosEndpointId(device.endpointId) && device.reason?.includes("MOBILE_USE_IOS_RUNNER_BUNDLE_ID"))) {
    return iosRuntimeSetup;
  }
  if (devices.length > 0) {
    const hasManaged = devices.some((device) => isManagedIosEndpointId(device.endpointId));
    return hasManaged ? managedIosSetup : iosSetup;
  }
  return fallbackManaged ? managedIosSetup : iosSetup;
}
