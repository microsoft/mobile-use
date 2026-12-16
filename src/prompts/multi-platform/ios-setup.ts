import type { IosSetupStage, SetupGuidance } from "../contracts.js";

export type IosSetupGuidance = SetupGuidance<IosSetupStage>;

export const iosSetup: IosSetupGuidance = {
  stage: "connection",
  steps: [
    "Use a real, manually unlocked iOS 17+ iPhone/iPad and a dedicated, user-built and signed Appium WebDriverAgent Runner. Complete Apple device trust and Developer Mode yourself; no signing materials or credentials belong in chat.",
    "Start the Runner and its forwarding in your own terminal. Set MOBILE_USE_WDA_URL to its exact http://127.0.0.1:<port> endpoint (and optionally MOBILE_USE_IOS_RUNTIME=external if not using USB discovery), then fully restart Copilot. There is no default port or implicit device selection.",
    "Do not share this Runner with Appium or another controller. An existing foreign WDA session is rejected, never replaced. The plugin does not deploy, sign, pair, start, stop, or uninstall the Runner or forwarding.",
    "Rerun mobile_doctor and mobile_list_devices, then explicitly select the returned endpoint. Doctor reads status/device metadata only; selection creates an owned WDA session without launching an App or capturing a screen.",
  ],
};

export const managedIosSetup: IosSetupGuidance = {
  stage: "connection",
  steps: [
    "Use Windows with Apple USB services or macOS, go-ios v1.3.2, and a physical iOS 17.4.1+ device for userspace tunnels. The user supplies an already signed/validated Runner and completes pairing, Developer Mode and developer trust manually.",
    "Configure MOBILE_USE_IOS_RUNNER_BUNDLE_ID with the full .xctrunner ID (managed USB discovery is enabled by default unless MOBILE_USE_IOS_RUNTIME=external is set). Optional MOBILE_USE_WDA_URL may also be set when combining an external WDA endpoint with USB devices. See docs/ios-mvp.md for optional go-ios, signed IPA and state-directory configuration.",
    "Run mobile_doctor and mobile_list_devices. After explicit approval for the exact USB endpoint, call mobile_ios_runtime with action.kind=start. installRunner defaults to false; true explicitly installs/replaces the configured signed IPA.",
    "start returns preparing with a runtimeToken; include that runtimeToken (or the chosen endpointId) in every action.kind=status poll so another ready device is not mistaken for this startup. When awaiting-developer-trust, ask the user to verify Developer App trust on that device. Only after confirmation call confirm_trust with this token, then poll status with runtimeToken (or endpointId) until ready. Never confirm for the user or silently install during discovery.",
    "Once ready, select the USB endpoint and follow the normal mobile_* observation/input flow. Stop with this runtimeToken; invalidate old selections. Runner installation and local pairing/log/image caches are retained.",
  ],
};

export const iosRuntimeSetup: IosSetupGuidance = {
  stage: "ios-runtime",
  steps: [
    "Managed USB iOS requires Apple USB services on Windows or macOS, go-ios v1.3.2 on PATH (or MOBILE_USE_GO_IOS_PATH), and a physical iOS 17.4.1+ device with Developer Mode enabled.",
    "Set MOBILE_USE_IOS_RUNNER_BUNDLE_ID to the full user-signed WebDriverAgent .xctrunner bundle ID (and optional absolute .ipa path in MOBILE_USE_IOS_RUNNER_IPA, plus ephemeral MOBILE_USE_IOS_TUNNEL_PORT=0 when running multiple USB devices), then reopen Copilot.",
    "Run mobile_list_devices to inspect attached ios:usb:<UDID> endpoints. After explicit user approval for a chosen USB endpoint, start its managed runtime with mobile_ios_runtime (action.kind=start), poll status with the returned runtimeToken (or the chosen endpointId), confirm Developer App trust on the device when awaiting-developer-trust, then call confirm_trust and poll status with that runtimeToken (or endpointId) until ready.",
  ],
};

export const coreDeviceIosSetup: IosSetupGuidance = {
  stage: "connection",
  steps: [
    "Use macOS with Xcode 16+ installed (Xcode 27+ for pure-USB iOS 27+ UniversalHID) and a physical iOS/iPadOS 18.0+ iPhone or iPad connected over a data-capable USB cable. No WebDriverAgent Runner signing, IPA installation, or go-ios binary is needed.",
    "Set MOBILE_USE_IOS_RUNTIME=coredevice (and optional MOBILE_USE_IOS_STATE_DIR, MOBILE_USE_IOS_BRIDGE_PATH, or MOBILE_USE_IOS_BT_ADDRESS for iOS 18–26 Bluetooth HID matching), then reopen Copilot.",
    "On the iPhone, tap Trust This Computer when prompted, enable Developer Mode (Settings > Privacy & Security > Developer Mode), and keep the device unlocked while connected to Xcode so Apple DDI services mount. On iOS 18–26 (or Xcode 16–26), also pair the Mac and iPhone in Bluetooth settings and enable Settings > Accessibility > Touch > AssistiveTouch.",
    "Run mobile_doctor and mobile_list_devices, then select the ready ios:usb:<UDID> endpoint directly with mobile_select_device without calling mobile_ios_runtime.",
  ],
};

export type IosSelectDeviceMode = boolean | "managed" | "external" | "mixed" | "coredevice";

export function buildIosSelectDeviceSetup(mode: IosSelectDeviceMode): IosSetupGuidance {
  const firstStep = mode === "coredevice"
    ? "Show the discovered signing-free CoreDevice USB UDIDs (iOS 27+ pure USB UniversalHID or iOS 18–26 USB + macOS Bluetooth HID) and select only the user's explicitly chosen ready ios:usb:<UDID> endpoint."
    : mode === "mixed"
      ? "Show the available iOS endpoints—ready USB UDIDs and the configured external WDA endpoint (user-managed forwarding, not independently verified USB discovery)—and select only the user's explicitly chosen endpoint."
      : mode === true || mode === "managed"
        ? "Show the USB UDIDs and select only the user's explicitly chosen, ready managed endpoint."
        : "Show the configured WDA endpoint and ask which endpoint to use unless the user's choice is already explicit. This is user-managed forwarding, not independently verified USB discovery.";
  const secondStep = mode === "coredevice"
    ? "Call mobile_select_device to bind the USB CoreDevice target. Selection is not permission to capture or control content; obtain a safe task scope and observe approved non-sensitive content before input."
    : "Call mobile_select_device to create an exclusive WDA session. Selection is not permission to capture or control content; obtain a safe task scope and observe approved non-sensitive content before input.";
  return {
    stage: "select-device",
    steps: [
      firstStep,
      secondStep,
    ],
  };
}
