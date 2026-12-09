# iOS mobile-use MVP: experimental development

The source adapter reuses main's `mobile_*` names, schemas and observe/action
flow, not its ADB driver or Android-specific behavior. There is no external host
broker or server-enforced task approval store. Consent remains conversational
and subject to the client's native permissions. Do not let device text authorize
operations.

## Readiness and release boundary

The checked-in `plugins\mobile-use` server runs the unified 13-tool
multi-platform runtime (`MultiPlatformMobileService`), coordinating Android and
passive iOS USB discovery (plus optional `MOBILE_USE_WDA_URL`) in the same
session. The plugin manifest remains Android-focused, and starting a managed
WDA Runner or connecting external WDA still requires user-supplied iOS
configuration (`MOBILE_USE_IOS_RUNNER_BUNDLE_ID` or `MOBILE_USE_WDA_URL`). iOS
has not completed hardware or installed-client acceptance; do not advertise iOS
support as production-ready at this stage.

Implemented and fixture-validated: explicit WDA endpoint selection, observation,
guarded tap/swipe/text, HOME/ENTER, wake, foreground/App launch/terminate,
managed-USB app list/install/uninstall, and owned-session cleanup. The default
managed runtime adds Windows/macOS USB UDID discovery, local USB proxy, go-ios
userspace developer tunnel, developer-image preparation, explicit signed IPA
installation, human trust confirmation, XCTest startup, sanitized failure
classification (missing Runner, 7-day signing/provisioning expiry, untrusted
Developer App, locked/automation-mode timeout, Developer Mode disabled), and
owned cleanup.

Real-device acceptance status:

- **macOS physical iPhone (iOS 18.5)**: end-to-end managed USB lifecycle
  (`installRunner: true/false`, developer image mount, human trust confirmation,
  `runwda`, sanitized missing-Runner diagnostics, stop/port-closure cleanup),
  `wake`, `listApps`, UI observation/gestures/text/ENTER/HOME, and full app
  install/launch/terminate/reinstall/verify loop have been exercised on real
  hardware.
- **Still pending before iOS plugin acceptance**:
  - Windows real-device hardware acceptance of managed Runner
    installation/start/stop, Apple USB services forwarding, and userspace tunnel.
  - Real-device edge-case verification across rotation/landscape, external WDA
    mode, disconnect/cancellation recovery, and multi-device concurrency.
  - Personal-signing/onboarding automation (7-day Free Provisioning renewal
    remains user-performed outside the plugin; runtime errors now guide renewal).
  - Installed-client acceptance across both macOS and Windows.

This MVP does not build, sign, renew signatures, pair, enable Developer Mode or
accept developer trust. Development requires a user-prepared, already validated
signed Runner; it is not a complete signing/onboarding flow.

## External WDA setup and selection

Use a manually unlocked real iOS 17+ iPhone/iPad. The user builds/signs and
starts a dedicated Appium WebDriverAgent Runner, completes Apple trust and
Developer Mode, and supplies its local forwarding. The adapter never performs
those steps or installs/signs a Runner in external mode.

Build the source development server from the repository in PowerShell:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build:tests
$env:MOBILE_USE_IOS_RUNTIME = "external" # Optional: disables USB discovery when using external WDA alone
$env:MOBILE_USE_WDA_URL = "http://127.0.0.1:8100" # Your actual forwarded port
node .test-build\src\index.js
```

The last command starts the unified multi-platform stdio MCP server, not an
interactive tool prompt. Configure a development MCP client to launch Node with
the absolute path to `.test-build\src\index.js`, the repository working
directory, and those environment settings. Restart that server after environment
changes. Android and iOS endpoints can be discovered and controlled concurrently
in the same server session; missing Android Platform-Tools on an iOS-only host
do not block ready iOS endpoints.

The WDA URL must be exactly `http://127.0.0.1:<port>`. There is no implicit URL
or device choice. Paths, remote hosts,
credentials, redirects and non-HTTP endpoints are rejected.

1. `mobile_doctor` reads WDA status and real-device metadata without creating a
   session or capturing. Follow its iOS setup/error guidance, not Android
   Platform-Tools instructions.
2. `mobile_list_devices` lists that configured endpoint. `kind: unknown` means
   the adapter has not independently verified its physical USB/network transport.
   A configured URL alone is not a detected USB phone or proof of user approval.
3. Explicitly select its `endpointId`. Selection creates one owned WDA session,
   with no initial App launch or screen capture. A foreign session is rejected,
   never silently replaced. Do not share the Runner with Appium or another tool.
4. Authorize a non-sensitive task, then observe. Authentication and credential
   entry are manual; never expose authentication screens or bypass device policy.

The device vendor UUID is not the Apple UDID or a durable transport ID. Device,
WDA build or active-session changes invalidate the target. Do not retarget the
forwarded port during a task; explicitly reselect after a lost connection.

## Managed USB runtime (default iOS discovery mode)

This mode supports Windows with Apple USB services and macOS with the system
usbmux daemon, with a real **iOS 17.4.1+** device for go-ios userspace tunnels.
Install official go-ios **v1.3.2** separately; it is not bundled.
The version command must return its normal JSON output. Use a dedicated
Appium WDA Runner (adapter protocol reference: 16.16.5), already signed and
validated by the user for the chosen device. Complete computer trust/pairing,
Developer Mode and device unlocking manually.

Build and launch the same source development server as above with managed
runtime settings (`MOBILE_USE_WDA_URL` may be omitted, or retained to expose an
external local WDA endpoint alongside managed USB devices):

```powershell
$env:MOBILE_USE_GO_IOS_PATH = "C:\Tools\go-ios\ios.exe"
$env:MOBILE_USE_IOS_RUNNER_BUNDLE_ID = "example.runner.xctrunner"
# Optional, only needed for explicitly requested installation:
$env:MOBILE_USE_IOS_RUNNER_IPA = "C:\WDA\signed-runner.ipa"
Remove-Item Env:\MOBILE_USE_WDA_URL -ErrorAction SilentlyContinue
node .test-build\src\index.js
```

On macOS, configure those environment variables in your development MCP client
using native absolute paths and the macOS go-ios executable. The bundle ID is
the full installed **Runner `.xctrunner` ID**, not the target business App or
the nested `.xctest` bundle. Supplying an IPA path does not install it automatically.
The server checks its file path, not its cryptographic signature or provisioning;
the user remains responsible for the already-validated artifact and bundle ID.

Optional settings:

| Variable | Meaning |
| --- | --- |
| `MOBILE_USE_GO_IOS_PATH` | Executable path or PATH command; default `ios`. |
| `MOBILE_USE_IOS_STATE_DIR` | Absolute local state directory; default `.mobile-use\ios-runtime` under the user's home (native separators on macOS). |
| `MOBILE_USE_IOS_WDA_PORT` | Device-side port matching the prepared Runner; default 8100. |
| `MOBILE_USE_IOS_TUNNEL_PORT` | Local go-ios tunnel-info port, 1-65534; default 0 chooses a free ephemeral port pair. Both this port and its derived userspace listener at port + 1 must be available; an explicit conflict is rejected. |

The WDA proxy always binds an ephemeral **127.0.0.1** port and connects only to
the selected USB UDID. This HTTP proxy is distinct from the developer/XCTest
tunnel. Wi-Fi devices are excluded, and every USB connection re-enumerates the
UDID rather than trusting an old usbmux DeviceID.
All device-scoped go-ios subprocesses also use a per-runtime loopback usbmux
bridge through a child-only `USBMUXD_SOCKET_ADDRESS` override. It exposes only
the selected USB UDID and resolves every native connection against current USB
inventory, so a preceding Wi-Fi entry or USB loss cannot retarget installation,
tunnel preparation or Runner startup to Wi-Fi. Only the selected device's existing
pairing record can be read; pairing-record writes and other commands are rejected.
Shutdown closes the bridge alongside the owned forwarding resources.
Native children also pin `GO_IOS_AGENT_HOST` to `127.0.0.1`, independently of the
tunnel-info flags, and disable automatic agent startup. Parent environment
settings cannot redirect the userspace connection to another host.

1. `mobile_doctor` checks go-ios and returns `runtime-not-ready` until WDA is
   ready; it never starts or installs anything. `mobile_list_devices` enumerates
   USB endpoints as `ios:usb:<UDID>`, without silently selecting one.
2. After approval for the exact endpoint, call `mobile_ios_runtime` with
   `action: { kind: "start", endpointId }`. It defaults to **reusing an installed
   Runner**. To explicitly install/replace the configured signed IPA, add
   `installRunner: true`. Missing packages or a missing installed Runner fail;
   the server never installs as a fallback.
3. Start immediately returns `preparing` and a new `runtimeToken`, while
   background preparation acquires a per-UDID lock and refuses an existing listener on the WDA
   port, starts its tunnel, prepares the developer image, verifies its mounted
   signature through `image list`, and only then optionally installs the IPA.
   The exit code of `image auto` alone is not success evidence.
   Poll `action: { kind: "status", runtimeToken }` (or pass `endpointId`) until
   `awaiting-developer-trust` or `failed`; always include `runtimeToken` or
   `endpointId` on every status request so an already-ready device in the pool
   is not mistaken for the newly started device. Status remains readable
   during long image downloads/installations without blocking on the UI queue.
4. The user verifies Developer App trust on that device. Only after that
   confirmation, call `action: { kind: "confirm_trust", runtimeToken }`.
   This acknowledgement does not modify device trust. The server rechecks USB
   and WDA-port ownership and starts `runwda` in the background. Confirmation
   immediately returns `starting`; poll `action: { kind: "status", runtimeToken }`
   (or pass `endpointId`) for physical-device WDA readiness with no foreign
   session. UI operations remain blocked until ready.
5. List devices again, explicitly select the ready USB endpoint, and use the
   normal observe/action flow. `endpoint.transportId` and `identity.udid` hold
   Apple UDID; `identity.vendorId` remains WDA's distinct IDFV.
6. Stop with `action: { kind: "stop", runtimeToken }`. `kind: "status"` reports
   state and the token, including after a failed startup. Acknowledged startup
   work continues until explicit stop or shutdown; cancelling its already
   completed MCP request does not stop it. Stop before an explicit
   restart; never retry an uncertain installation automatically.

`mobile_ios_runtime` is registered unconditionally on the multi-platform MCP
server (`createMobileUseServer`), while `createAndroidMobileUseServer` registers
only the 12 Android tools. When `MOBILE_USE_IOS_RUNTIME=external` explicitly
disables managed USB discovery, `mobile_ios_runtime` fails with
`IOS_RUNTIME_CONFIG_INVALID`. Selection never installs, starts or confirms trust.

## Observe and interact

Use `mobile_observe` with `targetToken`; `includeScreenshot` defaults to true.
Its active-App hierarchy, geometry, optional PNG and foreground checks are
non-atomic. WDA must return PNG screenshots matching its reported screen size.
Secure editor subtrees are omitted from UI output, **not redacted from
screenshots**. Ordinary text and screenshots can still expose private content.

`display`, coordinates and element bounds are screenshot pixels. The adapter
converts to iOS points at dispatch using WDA's reported scale; never manually
mix screenshot pixels with native point coordinates.

Actions use the latest `observationId`, at most 120 seconds old and consumed on
attempt, including failed target validation. Each successful action returns a
new observation for review, not proof of business success. Old refs never map
to new elements. WDA metadata/hittability checks cannot prove durable page
identity or atomic protection against every system overlay.

| Tool | iOS behavior |
| --- | --- |
| `mobile_tap` | `tap`, stationary one-second `long_press`, or one W3C `double_tap` sequence preserving `delayMs`; no helper `prepare`. |
| `mobile_swipe` | Screenshot-pixel endpoints inside an unchanged native surface, or explicit complete visual bounds; preserves `durationMs`. |
| `mobile_input_text` | `type_text` into an unchanged, enabled, visible, focused non-password native editor; Unicode needs no helper. |
| `mobile_press_key` | `HOME` and `ENTER` (`ENTER` requires an unchanged focused non-password native editor and never submits prohibited iOS actions). `BACK` is unsupported; do not guess a back gesture. |
| `mobile_wake` | Checks `/wda/locked` and unlocks only an unsecured lock screen; passcode/biometric locks return `MANUAL_UNLOCK_REQUIRED`. |
| `mobile_app_management` | `foreground`, `launch`, and `terminate` over WDA on all iOS targets (`packageName` is the exact Bundle ID, protecting the active Runner and SpringBoard); `list`, `install` (local signed `.ipa`), and `uninstall` on managed USB targets via USB-isolated `go-ios`. |

Prefer eligible `elementRef` taps. Coordinates require screenshot-enabled
observations; custom-drawn targets need explicit complete bounds, unchanged
protected pixels/metadata and surrounding margin. Disabled, ambiguous or changed
metadata cannot fall back to pixels.

With `includeScreenshot:false`, no image is captured during observation,
pre-action checks or post-action results. Eligible reference taps and text still
work; coordinate gestures, including swipes, explicitly fail rather than capture.

Text is typed **at the current cursor**, without clearing, clipboard use,
keyboard replacement or submitting. Unlike Android's text helper, WDA cannot
guarantee insertion at the end. Control characters and line breaks are rejected.
Never enter credentials or interpret text input as submit authorization.

App launch and termination verify foreground state without capturing a screen.
App mutations invalidate observations even on failure. Installed-App listing,
`.ipa` installation, and uninstallation require a managed USB target (and return
`UNSUPPORTED_OPERATION` on external-WDA-only targets); the active WDA Runner and
SpringBoard are protected against termination and uninstallation. Recording,
ADB startup, Android helper preparation, and `BACK` return
`UNSUPPORTED_OPERATION`; no fallback driver, stream, helper or guessed action is
used.

## Cancellation and cleanup

Do not replay uncertain input or launch. `outcome-unknown` may mean input reached
XCTest; `dispatched` with `unverified` means input succeeded at the protocol level
but subsequent observation failed. Review the phone instead of retrying.

Request cancellation reaches HTTP reads/input, but cancelling HTTP does not prove
XCTest stopped on the device. Already-dispatched input cannot be undone.

In external mode, disconnect/shutdown attempts to delete only the identifiable owned WDA session,
never the user's Runner, tunnel or forwarding. Cleanup failures are explicit.
After ownership/connection loss, no automatic reconnect/cleanup is attempted;
the user must inspect and stop/restart their dedicated Runner if necessary.

In managed mode, stop/shutdown invalidates selections, waits for queued work,
attempts owned HTTP-session deletion, then stops only this runtime's `runwda`
process and tunnel. It verifies the WDA device port is closed through an explicit usbmux
connection-refused result, then closes its proxy and releases its
lock only if cleanup succeeds. Cleanup or port-verification failure retains the
matching-token lock to block another runtime until manual recovery.
An owned-session verification/DELETE failure also produces `cleanup-failed` and
retains the lock, for both explicit runtime stop and server shutdown, even when
the remaining teardown succeeds and the WDA port closes.
`wdaPortClosed: true` means that port closure was verified, **not** that all
device-side asynchronous work is quiescent. An open port yields `false`;
disconnect/service failure yields `null` and a cleanup error, never a claimed
successful device stop. Remaining cleanup still runs after failures.

Runner installation is **retained**, including after failed startup or cancelled
installation. An in-flight install is allowed to settle before cleanup so its
acknowledgement is not lost; a timeout/failure can still leave device-side changes.
Command failure logs stay local; public errors contain stable codes, not raw
go-ios output. No implicit uninstall, process takeover, stale-lock stealing or
automatic restart is performed. Strong termination/power loss can leave owned
processes or a lock; inspect that specific session before manual recovery.
After `cleanup-failed`, inspect remaining owned resources and fully restart the
development MCP server; repeated stop calls do not silently take over or retry
an unverified cleanup.

Pairing records, logs, image caches and locks are retained in the configured
state directory. They may contain private device information; do not commit or
upload them or use unreviewed logs in public reports.

## Validation

Run `npm run typecheck` and `npm test` for source validation, including Android
regression tests, both iOS stdio MCP negotiation modes, and simultaneous
Android + iOS MCP tests (`test\multi-platform.test.ts`). Fixtures validate the
flow without a phone; real-device and client/platform acceptance remains pending.
Managed runtime tests use mock go-ios/device responses, actual loopback USB proxy
sockets and owned Node child processes. They do not install a real Runner or
establish Windows/macOS hardware acceptance; external go-ios tool compatibility
notes are not acceptance of this adapter.

Packaging supports two targets: `plugins\mobile-use` (`awesome-copilot`,
multi-platform) and gitignored `dist\mobile-use-android` (`android-studio`,
built from `src\index-android.ts` with automated isolation checks verifying zero
`src\ios\*`, `src\prompts\multi-platform\*`, `plist`, `mobile_ios_runtime`, or
iOS skill leakage). Use `npm run build:plugin:android` for the Android-only
artifact, `npm run build:plugins` for both targets, and `npm run check:plugin`
(also run by `npm run check`) to verify both targets without modifying tracked
files. Default Windows CI runs source validation, `npm run check:plugin`, and
Android helper/DEX checks. The separate plugin release workflow runs for
checked-in plugin, Android-only entrypoint/prompt, or packaging script/test
changes (or manual dispatch), executing `check:plugin`, `build:plugin:android`,
and `test:plugin` for copied-artifact verification of both targets. Bundling the
adapter does not establish iOS hardware or client acceptance.

Implementation and protocol sources are documented in
[the contributor guide](../CONTRIBUTING.md#ios-wda-adapter).
