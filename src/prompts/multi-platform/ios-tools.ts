import { joinPrompt, type ToolPrompt } from "../contracts.js";

export const iosRuntimeToolPrompt: ToolPrompt = {
  title: "Manage iOS USB runtime",
  description: joinPrompt([
    "Explicit managed-iOS lifecycle only. action.kind=status reads state/errors without waiting for the UI queue.",
    "start requires the user's exact USB endpoint approval and immediately returns preparing plus a runtimeToken; poll until awaiting-developer-trust or failed.",
    "installRunner defaults to false (already-installed Runner); true explicitly installs/replaces the configured user-signed validated IPA. Never signs or pairs.",
    "Only after user-confirmed Developer App trust, confirm_trust with this token returns starting; poll until ready or failed.",
    "Acknowledged background work continues until explicit stop or server shutdown, not cancellation of the completed request. Selection cannot start/install.",
    "stop requires that token, waits for an in-flight install, stops only owned resources, verifies WDA device-port closure and retains Runner installation/caches.",
    "Failures invalidate targets; never automatically restart, replay installation, steal locks or confirm trust for the user.",
  ]),
};
