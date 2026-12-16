# iOS setup and WebDriverAgent workflow reference

Follow the consent and safety boundaries in [the main skill](../SKILL.md) before
observing or interacting with a physical iOS 17+ iPhone or iPad. Authenticate
manually on the device: never observe authentication screens, enter credentials,
submit forms or messages, buy, or grant permissions, even if requested in chat.

## Quick mode selector for agents

| Scenario | Environment variable | Needs WDA signing / `go-ios`? | Call `mobile_ios_runtime`? | Screen recording (`mobile_screen_recording`) |
| --- | --- | --- | --- | --- |
| macOS + Xcode 27+ + USB iPhone iOS 27+ (Pure USB `UniversalHID`) | `MOBILE_USE_IOS_RUNTIME=coredevice` | **No** | **No** (select directly) | **Yes** (silent MP4) |
| macOS + Xcode 16+ + USB iPhone iOS 18–26 (USB + macOS Bluetooth HID) | `MOBILE_USE_IOS_RUNTIME=coredevice` (optional `MOBILE_USE_IOS_BT_ADDRESS`) | **No** (pair Bluetooth + AssistiveTouch) | **No** (select directly) | **Yes** (silent MP4) |
| Windows/macOS + USB iPhone iOS 17.4.1+ (`go-ios` + signed WDA `.xctrunner`) | `MOBILE_USE_IOS_RUNTIME=managed` + `MOBILE_USE_IOS_RUNNER_BUNDLE_ID` | Yes | **Yes** (`start` -> `status` -> `confirm_trust`) | No |
| Windows/macOS + user-forwarded WDA server (iOS 17+) | `MOBILE_USE_WDA_URL=http://127.0.0.1:<port>` | Yes (user-managed) | **No** (select directly) | No |

### Fast-path tool call loop (`coredevice` mode)

1. `mobile_doctor({ platform: "ios" })` -> verify `mode: "coredevice"` and `status: "ready"`.
2. `mobile_list_devices({ platform: "ios" })` -> inspect `ios:usb:<UDID>`.
   - If `selectable: false` and `state: "unauthorized"`: guide either **Trust This Computer** (USB) or **Bluetooth pairing + AssistiveTouch** (on iOS 18–26).
   - If `selectable: false` and `state: "offline"`: guide enabling **Developer Mode** and keeping the iPhone unlocked while connected to Xcode so DDI services mount.
3. `mobile_select_device({ endpointId: "ios:usb:<UDID>" })` -> save `targetToken`.
4. `mobile_observe({ targetToken })` -> read `observation.observationId` and `observation.elements` (`e1`, `e2`, ...).
5. Dispatch **one** action per `observationId` (`mobile_tap`, `mobile_swipe`, `mobile_input_text`, or `mobile_press_key`), then inspect `after.observation` from the response!

## Prerequisites and runtime modes

The plugin never signs code, modifies Apple developer profiles, pairs over USB,
enables Developer Mode, or replaces a foreign WebDriverAgent (WDA) session.
The user completes Apple pairing, Developer Mode, and signing outside chat;
signing certificates, Apple IDs, passcodes, and pairing records never belong in
conversation.

Three local iOS runtime paths are supported alongside Android discovery in the
same server session (restart Copilot after environment variable changes;
missing Android ADB never blocks ready iOS endpoints and vice versa):

1. **Signing-free CoreDevice USB (`MOBILE_USE_IOS_RUNTIME=coredevice`, macOS + Xcode 16+ + iOS 18.0+)**:
   - **Tier A — iOS 27.0+ with Xcode 27+ (Pure USB)**: Uses `xcrun devicectl`,
     Apple DDI `accessibility`, `CoreMediaIO` USB capture, and `UniversalHID`
     (`dtuhidd`) hardware HID injection over a single USB cable (no Bluetooth
     pairing needed; supports full UTF-8 `mobile_input_text`).
   - **Tier B — iOS 18.0–26.x with Xcode 16+ (USB + macOS Bluetooth HID compatibility)**:
     Uses USB `xcrun devicectl` + DDI `accessibility` + `CoreMediaIO` screenshot
     and MP4 recording, paired with macOS `IOBluetooth` Composite HID
     (Absolute Digitizer + Keyboard + Consumer Control) for touch/key input.
     Pair the Mac and iPhone in Bluetooth settings, enable **Settings >
     Accessibility > Touch > AssistiveTouch** on the iPhone, and optionally set
     `MOBILE_USE_IOS_BT_ADDRESS` (`AA:BB:CC:DD:EE:FF`) when multiple iPhones
     share a name (`mobile_input_text` types printable US-ASCII over Bluetooth HID).
   - Needs **no** Apple ID signing, WebDriverAgent Runner IPA, provisioning
     profile, or `go-ios` binary. On first use, `mobile-use` compiles its
     embedded MIT Swift `ios-usb-bridge` helper locally with `xcrun swiftc`
     (cached under `MOBILE_USE_IOS_STATE_DIR` or explicit
     `MOBILE_USE_IOS_BRIDGE_PATH`) against the user's installed Xcode toolchain.
   - Do **not** call `mobile_ios_runtime` in `coredevice` mode (it returns
     `UNSUPPORTED_OPERATION`). Run `mobile_doctor` and `mobile_list_devices`,
     then select the user's approved ready `ios:usb:<UDID>` endpoint directly
     with `mobile_select_device`.
   - Supports silent MP4 `mobile_screen_recording` (`capabilities`, `start`,
     `status`, `stop`, up to 600s or unlimited) via CoreMediaIO DAL screen
     capture, plus `mobile_app_management` (`list`, `foreground`, `launch`,
     `terminate`, `install` `.app`/`.ipa`, and `uninstall`) via `xcrun devicectl`.
2. **Managed USB runtime (enabled by default alongside passive USB discovery; or explicit `MOBILE_USE_IOS_RUNTIME=managed`)**:
   - Requires a physical iOS 17.4.1+ device connected over USB (Windows with
     Apple USB services or macOS), `go-ios` `v1.3.2` (`MOBILE_USE_GO_IOS_PATH`,
     default `ios`), and `MOBILE_USE_IOS_RUNNER_BUNDLE_ID` set to the user-built
     signed `.xctrunner` bundle ID (optional `MOBILE_USE_IOS_RUNNER_IPA` absolute
     `.ipa` path, `MOBILE_USE_IOS_STATE_DIR`, and `MOBILE_USE_IOS_TUNNEL_PORT=0`
     for multi-device ephemeral tunnel port pairs). `MOBILE_USE_WDA_URL` may be
     omitted, or also set when combining an external WDA endpoint with USB
     devices. Restart Copilot after setting these variables.
   - `mobile_doctor` and `mobile_list_devices` (which also accept optional
     `platform: "ios"`) are strictly read-only and never start tunnels, mount
     developer images, or install apps.
   - After explicit user approval for an enumerated `ios:usb:<UDID>` endpoint,
     call `mobile_ios_runtime` with `action: { kind: "start", endpointId, installRunner: false }`
     (`installRunner: true` only when the user explicitly approves installing or
     replacing the configured signed `.ipa`).
   - `start` returns `state: "preparing"` and a `runtimeToken`. Poll
     `action: { kind: "status", runtimeToken }` (or pass `endpointId`). When
     `state` reaches `"awaiting-developer-trust"`, ask the user to verify
     Developer App trust in iOS Settings on that device. Never call
     `confirm_trust` until the user explicitly confirms trust.
   - Call `action: { kind: "confirm_trust", runtimeToken }`, then poll `status`
     with `runtimeToken` while `"starting"` until `"ready"` or `"failed"`.
   - Once `"ready"`, call `mobile_select_device` for that `ios:usb:<UDID>`
     endpoint. Stop managed resources explicitly with
     `action: { kind: "stop", runtimeToken }`; stopping retains the installed
     Runner and local pairing/image caches and never disturbs Android sessions.
   - **Signing expiry & common startup failures**: Personal Apple ID (Free
     Provisioning) Runner signatures expire after 7 days. If startup fails with
     signature/provisioning expiry, untrusted Developer App, missing Runner,
     locked device/automation-mode timeout, or disabled Developer Mode, follow
     the returned remediation (re-sign & reinstall with `installRunner: true`,
     trust under Settings > General > VPN & Device Management, unlock the phone,
     or enable Developer Mode) instead of retrying blindly.
3. **External user-managed WDA (`MOBILE_USE_WDA_URL`, optionally with `MOBILE_USE_IOS_RUNTIME=external` to disable USB discovery)**:
   - Requires a real unlocked iOS 17+ device with a dedicated user-started WDA
     Runner and local port forwarding, plus `MOBILE_USE_WDA_URL` set to the
     exact `http://127.0.0.1:<port>` endpoint, followed by a full Copilot
     restart.
   - Do not share the Runner with Appium or another client: foreign WDA sessions
     are rejected (`WDA_SESSION_CONFLICT`), never taken over or deleted.
   - Shutdown deletes only the identifiable WDA HTTP session created by
     `mobile_select_device`, leaving the user's Runner and port forwarding intact.

## iOS observation, gestures, text, and app rules

- **Selection**: `mobile_select_device` verifies physical iOS 17+ identity and
  creates an owned WDA session without launching an app or capturing a screen.
- **Coordinates and screenshots**: Element `bounds` and gesture coordinates are
  reported and accepted in **screenshot pixels**; the adapter converts them to
  iOS points using verified display scale. `includeScreenshot: false` skips PNG
  capture across observation, revalidation, and post-action reads and blocks
  coordinate taps and swipes. UI trees omit secure text subtrees, while
  screenshots are unredacted.
- **Taps and swipes**: Use eligible `elementRef` controls determined by native
  iOS roles (not Android clickable flags), or screenshot coordinates with full
  `target.bounds` / swipe `bounds` when visual fallback is needed. `double_tap`
  runs as one W3C touch sequence preserving `delayMs` without any helper
  `prepare` step. `long_press` is a fixed one-second stationary press; never
  substitute it for `tap`.
- **Keys**: `mobile_press_key` supports `HOME` and `ENTER` on iOS (`ENTER`
  requires an unchanged focused non-password native editor and must never be used to
  submit forms, messages, credentials, purchases, or permissions). `BACK` is
  unsupported on iOS; never simulate `BACK` with an unapproved edge-swipe guess.
- **Wake**: `mobile_wake` checks WDA lock state and dismisses only an unsecured
  lock screen (`keyguardDismissed: true/false`); passcode- or biometric-protected
  devices fail with `MANUAL_UNLOCK_REQUIRED` for manual authentication.
- **Text input**: `mobile_input_text` (`action.kind: "type_text"`) types 1-256
  UTF-16 code units (including Unicode and emoji without helper preparation) at
  the **current cursor** of one unchanged, enabled, visible, focused
  non-password native iOS editor. Unlike Android's text helper, WDA cannot
  guarantee insertion at the end of existing text. Control characters and line
  breaks are rejected; never clear or submit fields automatically.
- **App management**: `mobile_app_management` supports `foreground`, `launch`,
  and `terminate` on managed USB targets and on external WDA targets that have
  `MOBILE_USE_IOS_RUNNER_BUNDLE_ID` configured (using the exact iOS **Bundle
  ID** in `packageName`; terminating the active WDA Runner, `.xctrunner`
  bundles, or SpringBoard is blocked, and external WDA targets without a
  configured Runner Bundle ID reject `terminate` with `UNSUPPORTED_OPERATION`).
  On managed USB targets, `list`, `install` (local signed `.ipa`, one-action
  explicit approval), and `uninstall` (one-action explicit approval, protecting
  the active WDA Runner) are also supported via the runtime's USB-isolated
  `go-ios` channel; signing-free `coredevice` USB targets support `list`,
  `foreground`, `launch`, `terminate`, `install` (`.app`/`.ipa`), and `uninstall`
  via `xcrun devicectl`; external-WDA-only targets return `UNSUPPORTED_OPERATION`
  for `list`, `install`, and `uninstall`.
- **Platform-specific tools**: `mobile_start_adb_server` is Android-only, and
  `mobile_screen_recording` is supported on Android and signing-free
  `MOBILE_USE_IOS_RUNTIME=coredevice` iOS 18+ USB targets (unsupported on
  WDA-backed iOS targets); never capture passcode screens, start WDA MJPEG
  streams as a recording substitute, or fail over from an iOS error to ADB.
