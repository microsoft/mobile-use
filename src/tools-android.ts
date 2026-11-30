import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { publicError } from "./errors.js";
import type { AndroidMobileService } from "./mobile-service.js";
import { androidPromptPack } from "./prompts/android/tools.js";
import { phoneSetup, setupForDevices, setupForError } from "./setup.js";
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

async function safelyAndroid(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    const failure = publicError(error);
    const setup = setupForError(failure.code, failure.actionMayHaveRun);
    process.stderr.write(`mobile-use: ${failure.code}\n`);
    return result({ error: failure.toJSON(), ...(setup ? { setup } : {}) }, null, true);
  }
}

export function createAndroidMobileUseServer(service: AndroidMobileService): McpServer {
  const prompts = androidPromptPack;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: prompts.instructions },
  );

  server.registerTool("mobile_doctor", {
    ...prompts.tools.mobile_doctor,
    inputSchema: z.strictObject({}),
    annotations: readOnlyAnnotations,
  }, (_input, ctx) => safelyAndroid(async () => result({
    ...await service.doctor(ctx.mcpReq.signal),
    scope: "host",
    setup: phoneSetup,
  })));

  server.registerTool("mobile_start_adb_server", {
    ...prompts.tools.mobile_start_adb_server,
    inputSchema: z.strictObject({}),
    annotations: adbServerAnnotations,
  }, (_input, ctx) => safelyAndroid(async () => {
    const started = await service.startAdbServer(ctx.mcpReq.signal);
    return result({ ...started, setup: setupForDevices(started.devices) });
  }));

  server.registerTool("mobile_list_devices", {
    ...prompts.tools.mobile_list_devices,
    inputSchema: z.strictObject({}),
    annotations: readOnlyAnnotations,
  }, (_input, ctx) => safelyAndroid(async () => {
    const devices = await service.listDevices(ctx.mcpReq.signal);
    return result({ devices, setup: setupForDevices(devices) });
  }));

  server.registerTool("mobile_select_device", {
    ...prompts.tools.mobile_select_device,
    inputSchema: z.strictObject({ endpointId: endpointIdSchema }),
    annotations: readOnlyAnnotations,
  }, (input, ctx) => safelyAndroid(async () => result(await service.selectDevice(input.endpointId, ctx.mcpReq.signal))));

  server.registerTool("mobile_observe", {
    ...prompts.tools.mobile_observe,
    inputSchema: observeToolInputSchema,
    annotations: readOnlyAnnotations,
  }, (input, ctx) => safelyAndroid(async () => observationResult(
    await service.observe(input.targetToken, ctx.mcpReq.signal, input.includeScreenshot),
  )));

  server.registerTool("mobile_wake", {
    ...prompts.tools.mobile_wake,
    inputSchema: wakeToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => result(await service.wake(input.targetToken, ctx.mcpReq.signal))));

  server.registerTool("mobile_tap", {
    ...prompts.tools.mobile_tap,
    inputSchema: tapToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => {
    if (input.action.kind === "prepare") return result(await service.prepareGestures(input.targetToken, ctx.mcpReq.signal));
    const { observationId, ...action } = input.action;
    return actionResult(await service.act(input.targetToken, observationId, action, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_swipe", {
    ...prompts.tools.mobile_swipe,
    inputSchema: swipeToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => {
    const { targetToken, observationId, ...swipe } = input;
    return actionResult(await service.act(targetToken, observationId, { kind: "swipe", ...swipe }, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_press_key", {
    ...prompts.tools.mobile_press_key,
    inputSchema: pressKeyToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => actionResult(
    await service.act(input.targetToken, input.observationId, { kind: "key", key: input.key }, ctx.mcpReq.signal),
  )));

  server.registerTool("mobile_input_text", {
    ...prompts.tools.mobile_input_text,
    inputSchema: inputTextToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => {
    if (input.action.kind === "prepare") return result(await service.prepareTextInput(input.targetToken, ctx.mcpReq.signal));
    const { observationId, ...action } = input.action;
    return actionResult(await service.act(input.targetToken, observationId, action, ctx.mcpReq.signal));
  }));

  server.registerTool("mobile_screen_recording", {
    ...prompts.tools.mobile_screen_recording,
    inputSchema: screenRecordingToolInputSchema,
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => result(
    await service.screenRecording(input.targetToken, input.action, ctx.mcpReq.signal),
  )));

  server.registerTool("mobile_app_management", {
    ...prompts.tools.mobile_app_management,
    inputSchema: buildAppManagementInputSchema(packageNameSchema),
    annotations: mutationAnnotations,
  }, (input, ctx) => safelyAndroid(async () => {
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
