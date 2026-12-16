import { androidApprovalInstructions } from "../android/consent.js";
import { joinPrompt } from "../contracts.js";
import { iosSharedSafetyInstructions } from "./ios-instructions.js";
import { multiPlatformDeviceSelectionInstructions } from "./setup.js";

const multiPlatformOnboardingPrelude = joinPrompt([
  "This server supports simultaneous Android 11+ and iOS 17+ device sessions in the same conversation.",
  "On first use in each session, call mobile_doctor and mobile_list_devices before device control.",
  "A missing host stack on one platform does not block ready devices on the other platform: guide setup only for the platform(s) the user actually wants to use.",
  "Never install host software, sign or pair iOS Runners, enable debugging, or accept device trust prompts automatically.",
  "For Android ADB daemon unavailability during an Android task, call mobile_start_adb_server without a separate conversational approval question; it affects only local ADB (127.0.0.1:5037) and never disturbs active iOS sessions.",
  "For signing-free macOS CoreDevice mode (MOBILE_USE_IOS_RUNTIME=coredevice on iOS 18+ USB hardware with Xcode 16+; pure USB UniversalHID on iOS 27+/Xcode 27+ or USB + macOS Bluetooth HID on iOS 18–26), ready ios:usb:<UDID> endpoints need no WDA signing or mobile_ios_runtime—select the approved endpoint directly with mobile_select_device. For managed WebDriverAgent USB endpoints, obtain explicit approval for that exact endpoint before calling mobile_ios_runtime (action.kind: start), poll status, wait for explicit user confirmation of Developer App trust before confirm_trust, and select the endpoint once ready.",
]);

const multiDeviceIsolationInstructions = joinPrompt([
  "Multiple Android and iOS devices can be selected concurrently. Each mobile_select_device call returns a distinct targetToken bound to that exact physical endpoint.",
  "Keep targetTokens and observationIds strictly paired per device: never send one device's observationId to another device's targetToken, and never fail over from iOS to Android or across USB/Wi-Fi transports on error.",
  "Re-selecting the same physical device replaces and invalidates only that device's prior targetToken while preserving other active device sessions.",
]);

const platformCapabilityInstructions = joinPrompt([
  "Use mobile_observe, mobile_tap, mobile_swipe, mobile_press_key, mobile_input_text, and mobile_app_management across selected targets according to each target's platform capabilities.",
  "Android targets support tap/long_press/double_tap (with approved gesture-helper prepare), swipe, BACK/HOME/ENTER, ASCII and prepared-helper Unicode text input (appended at end of active focused EditText; window IDs are capture-local and pointerTarget buttons preserve native clickable flags; background node focus does not authorize typing), mobile_wake (waking and verified unsecured-keyguard dismissal), mobile_screen_recording (capabilities/start/status/stop silent MP4), and mobile_app_management (list/foreground/launch/terminate/install/uninstall).",
  "iOS targets use either signing-free macOS CoreDevice USB services on iOS 18+ (MOBILE_USE_IOS_RUNTIME=coredevice) or WebDriverAgent over screenshot-pixel coordinates (converted to iOS points), support tap/long_press/double_tap and text input at the current cursor without helper prepare, support HOME and ENTER (never BACK; ENTER requires an unchanged focused non-password native editor and never submits prohibited iOS actions), support mobile_wake (verifying unlocked state and dismissing only an unsecured lock screen), support silent MP4 mobile_screen_recording on CoreDevice iOS 18+ USB targets, and support mobile_app_management foreground/launch/terminate by exact Bundle ID plus CoreDevice/managed-USB list/install/uninstall (external-WDA-only targets reject list/install/uninstall).",
  "mobile_start_adb_server, helper prepare, and BACK are Android-only and fail explicitly on iOS targets (and mobile_screen_recording fails on WDA-backed iOS targets); never simulate iOS BACK with a guessed swipe or start unapproved recording streams.",
  "In screenshot-free mode (includeScreenshot: false), neither platform captures images during observation, input revalidation, or post-action results; coordinate gestures are blocked without screenshots.",
  "Pointer gestures enforce metadata-first guards and local visual fallback bounds ({x,y,width,height}) where supported; changed, disabled, or ambiguous controls never fall back to pixels, and stale observations are never proof of an app security block. Never replay uncertain mutations or inputs.",
]);

const multiPlatformSafetyAndApprovalInstructions = joinPrompt([
  `On Android targets only (never overriding iOS safety restrictions on iOS targets): ${androidApprovalInstructions}`,
  `On iOS targets, enforce the stricter iOS safety boundary unconditionally (conversational authorization never permits prohibited iOS actions): ${iosSharedSafetyInstructions}`,
]);

export const multiPlatformServerInstructions = joinPrompt([
  multiPlatformOnboardingPrelude,
  multiPlatformDeviceSelectionInstructions,
  multiDeviceIsolationInstructions,
  multiPlatformSafetyAndApprovalInstructions,
  platformCapabilityInstructions,
]);
