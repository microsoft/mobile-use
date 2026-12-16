import { AdbClient } from "./adb.js";
import { MobileUseService } from "./device-session.js";
import { SwiftCoreDeviceBridge, type CoreDeviceBridge } from "./ios/coredevice-bridge.js";
import { CoreDeviceIosService } from "./ios/coredevice-service.js";
import { IosMobileUseService } from "./ios/device-session.js";
import { ManagedIosRuntimePool, readRuntimeConfig } from "./ios/runtime.js";
import { runtimeFailure } from "./ios/runtime-process.js";
import type { UsbBackend } from "./ios/usb.js";
import { iosBundleIdSchema } from "./ios/wda.js";
import type { MultiPlatformService } from "./mobile-service.js";
import { MultiPlatformMobileService } from "./multi-platform-service.js";

export interface CreateMobileServiceOptions {
  iosUsb?: UsbBackend;
  iosCoreDevice?: CoreDeviceBridge;
}

export function createMobileService(
  environment: NodeJS.ProcessEnv = process.env,
  options: CreateMobileServiceOptions = {},
): MultiPlatformService {
  const androidService = new MobileUseService(new AdbClient(environment));
  const rawIosMode = environment.MOBILE_USE_IOS_RUNTIME;
  const iosMode = rawIosMode ?? "managed";
  const rawRunnerBundleId = environment.MOBILE_USE_IOS_RUNNER_BUNDLE_ID;
  const configuredRunnerBundleId = rawRunnerBundleId && iosBundleIdSchema.safeParse(rawRunnerBundleId).success
    ? rawRunnerBundleId
    : undefined;
  const iosService = iosMode === "coredevice"
    ? new CoreDeviceIosService(options.iosCoreDevice ?? new SwiftCoreDeviceBridge(environment))
    : iosMode === "external"
      ? new IosMobileUseService(environment.MOBILE_USE_WDA_URL, Date.now, undefined, false, configuredRunnerBundleId)
      : new IosMobileUseService(
        environment.MOBILE_USE_WDA_URL,
        Date.now,
        new ManagedIosRuntimePool(
          () => {
            if (iosMode !== "managed") throw runtimeFailure("IOS_RUNTIME_CONFIG_INVALID");
            return readRuntimeConfig(environment);
          },
          options.iosUsb,
        ),
        rawIosMode === undefined,
        configuredRunnerBundleId,
      );

  return new MultiPlatformMobileService(androidService, iosService, {
    hasExplicitIosConfig: Boolean(
      rawIosMode !== undefined ||
      environment.MOBILE_USE_WDA_URL !== undefined ||
      environment.MOBILE_USE_IOS_RUNNER_BUNDLE_ID !== undefined ||
      environment.MOBILE_USE_IOS_RUNNER_IPA !== undefined ||
      environment.MOBILE_USE_GO_IOS_PATH !== undefined ||
      environment.MOBILE_USE_IOS_TUNNEL_PORT !== undefined ||
      environment.MOBILE_USE_IOS_WDA_PORT !== undefined ||
      environment.MOBILE_USE_IOS_STATE_DIR !== undefined ||
      environment.MOBILE_USE_IOS_BRIDGE_PATH !== undefined ||
      environment.MOBILE_USE_IOS_BT_ADDRESS !== undefined,
    ),
  });
}
