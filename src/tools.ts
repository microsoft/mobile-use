import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { publicError } from "./errors.js";
import { iosRuntimeActionSchema } from "./ios/runtime.js";
import { getIosErrorBinding, setupForIosError, type IosSetupBinding } from "./ios/setup.js";
import { iosBundleIdSchema } from "./ios/wda.js";
import type { MobilePlatform, MultiPlatformService } from "./mobile-service.js";
import { getRoutedErrorContext, MultiPlatformFailureError } from "./multi-platform-service.js";
import { multiPlatformPromptPack } from "./prompts/multi-platform/tools.js";
import { setupForDevices, setupForError } from "./setup.js";
import {
  actionResult,
  adbServerAnnotations,
  bindServerClose,
  buildAppManagementInputSchema,
  endpointIdSchema,
  inputTextToolInputSchema,
  mutationAnnotations,
  observationResult,
  observeToolInputSchema,
  pressKeyToolInputSchema,
  readOnlyAnnotations,
  result,
  screenRecordingToolInputSchema,
  SERVER_NAME,
  SERVER_VERSION,
  swipeToolInputSchema,
  tapToolInputSchema,
  wakeToolInputSchema,
} from "./tools-common.js";
import { packageNameSchema } from "./types.js";

const platformFilterInputSchema = z.strictObject({
  platform: z.enum(["android", "ios"]).optional(),
});

const multiPlatformAppIdSchema = z.union([packageNameSchema, iosBundleIdSchema]);

async function safelyMultiPlatform(
  operation: () => Promise<CallToolResult>,
  defaultIosManaged: () => IosSetupBinding,
  platformHint?: MobilePlatform,
): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof MultiPlatformFailureError) {
      process.stderr.write(`mobile-use: ${error.code}\n`);
      return result(
        { error: error.toJSON(), platforms: error.platforms, setup: error.setup },
        null,
        true,
      );
    }
    const failure = publicError(error);
    const routed = getRoutedErrorContext(error) ?? getRoutedErrorContext(failure);
    const platform = routed?.platform ?? platformHint;
    const iosManaged = routed?.iosManaged ?? getIosErrorBinding(error) ?? getIosErrorBinding(failure) ?? defaultIosManaged();
    const setup = platform === "ios"
      ? setupForIosError(failure.code, iosManaged)
      : platform === "android"
        ? setupForError(failure.code, failure.actionMayHaveRun)
        : setupForError(failure.code, failure.actionMayHaveRun) ?? setupForIosError(failure.code, iosManaged);
    process.stderr.write(`mobile-use: ${failure.code}\n`);
    return result({ error: failure.toJSON(), ...(setup ? { setup } : {}) }, null, true);
  }
}

export function createMobileUseServer(service: MultiPlatformService): McpServer {
  const prompts = multiPlatformPromptPack;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: prompts.instructions },
  );
  const execute = (operation: () => Promise<CallToolResult>, platformHint?: MobilePlatform) =>
    safelyMultiPlatform(
      operation,
      () => service.defaultIosMode ?? service.defaultIosManaged ?? service.iosManaged,
      platformHint,
    );

  server.registerTool("mobile_ios_runtime", {
    ...prompts.tools.mobile_ios_runtime,
    inputSchema: z.strictObject({ action: iosRuntimeActionSchema }),
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => result(await service.iosRuntime(input.action, ctx.mcpReq.signal)), "ios"));

  server.registerTool("mobile_doctor", {
    ...prompts.tools.mobile_doctor,
    inputSchema: platformFilterInputSchema,
    annotations: readOnlyAnnotations,
  }, (input, ctx) => execute(async () => {
    const doc = await service.doctor(input.platform ? { platform: input.platform } : undefined, ctx.mcpReq.signal);
    return result({ ...doc, scope: "host" });
  }, input.platform));

  server.registerTool("mobile_start_adb_server", {
    ...prompts.tools.mobile_start_adb_server,
    inputSchema: z.strictObject({}),
    annotations: adbServerAnnotations,
  }, (_input, ctx) => execute(async () => {
    const started = await service.startAdbServer(ctx.mcpReq.signal);
    return result({ ...started, setup: setupForDevices(started.devices) });
  }, "android"));

  server.registerTool("mobile_list_devices", {
    ...prompts.tools.mobile_list_devices,
    inputSchema: platformFilterInputSchema,
    annotations: readOnlyAnnotations,
  }, (input, ctx) => execute(async () => {
    const listed = await service.listDevices(input.platform ? { platform: input.platform } : undefined, ctx.mcpReq.signal);
    return result(listed);
  }, input.platform));

  server.registerTool("mobile_select_device", {
    ...prompts.tools.mobile_select_device,
    inputSchema: z.strictObject({ endpointId: endpointIdSchema }),
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(
    async () => result(await service.selectDevice(input.endpointId, ctx.mcpReq.signal)),
    input.endpointId.startsWith("ios:") ? "ios" : "android",
  ));

  server.registerTool("mobile_observe", {
    ...prompts.tools.mobile_observe,
    inputSchema: observeToolInputSchema,
    annotations: readOnlyAnnotations,
  }, (input, ctx) => execute(async () => observationResult(
    await service.observe(input.targetToken, ctx.mcpReq.signal, input.includeScreenshot),
  )));

  server.registerTool("mobile_wake", {
    ...prompts.tools.mobile_wake,
    inputSchema: wakeToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => result(await service.wake(input.targetToken, ctx.mcpReq.signal))));

  server.registerTool("mobile_tap", {
    ...prompts.tools.mobile_tap,
    inputSchema: tapToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => {
    if (input.action.kind === "prepare") return result(await service.prepareGestures(input.targetToken, ctx.mcpReq.signal));
    const { observationId, ...action } = input.action;
    return actionResult(await service.act(input.targetToken, observationId, action, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_swipe", {
    ...prompts.tools.mobile_swipe,
    inputSchema: swipeToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => {
    const { targetToken, observationId, ...swipe } = input;
    return actionResult(await service.act(targetToken, observationId, { kind: "swipe", ...swipe }, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_press_key", {
    ...prompts.tools.mobile_press_key,
    inputSchema: pressKeyToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => actionResult(
    await service.act(input.targetToken, input.observationId, { kind: "key", key: input.key }, ctx.mcpReq.signal),
  )));

  server.registerTool("mobile_input_text", {
    ...prompts.tools.mobile_input_text,
    inputSchema: inputTextToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => {
    if (input.action.kind === "prepare") return result(await service.prepareTextInput(input.targetToken, ctx.mcpReq.signal));
    const { observationId, ...action } = input.action;
    return actionResult(await service.act(input.targetToken, observationId, action, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_screen_recording", {
    ...prompts.tools.mobile_screen_recording,
    inputSchema: screenRecordingToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => result(
    await service.screenRecording(input.targetToken, input.action, ctx.mcpReq.signal),
  )));

  server.registerTool("mobile_app_management", {
    ...prompts.tools.mobile_app_management,
    inputSchema: buildAppManagementInputSchema(multiPlatformAppIdSchema),
    annotations: mutationAnnotations,
  }, (input, ctx) => execute(async () => {
    const { targetToken, action } = input;
    const signal = ctx.mcpReq.signal;
    switch (action.kind) {
      case "list": return result(await service.listApps(targetToken, signal));
      case "foreground": return result({ foregroundApp: await service.getForegroundApp(targetToken, signal) });
      case "launch": return result(await service.launchApp(targetToken, action.packageName, signal));
      case "terminate": return result(await service.terminateApp(targetToken, action.packageName, signal));
      case "install": return result(await service.installApp(targetToken, action.filePath, signal));
      case "uninstall": return result(await service.uninstallApp(targetToken, action.packageName, signal));
    }
  }));

  bindServerClose(server, () => service.stop());
  return server;
}
