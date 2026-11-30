import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import {
  doubleTapActionSchema,
  keyActionSchema,
  longPressActionSchema,
  recordingActionSchema,
  swipeActionSchema,
  tapActionSchema,
  textActionSchema,
} from "./types.js";
import type { ActionResult, ObservedScreen } from "./types.js";

export const SERVER_NAME = "mobile-use";
export const SERVER_VERSION = packageInfo.version;

export const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
} as const;

export const adbServerAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const mutationAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const targetTokenSchema = z.string().uuid();
export const observationIdSchema = z.string().uuid();
export const endpointIdSchema = z.string().min(1).max(512);
export const prepareActionSchema = z.strictObject({ kind: z.literal("prepare") });

export const observeToolInputSchema = z.strictObject({
  targetToken: targetTokenSchema,
  includeScreenshot: z.boolean().default(true),
});

export const wakeToolInputSchema = z.strictObject({
  targetToken: targetTokenSchema,
});

export const tapToolInputSchema = z.strictObject({
  targetToken: targetTokenSchema,
  action: z.discriminatedUnion("kind", [
    prepareActionSchema,
    tapActionSchema.extend({ observationId: observationIdSchema }),
    doubleTapActionSchema.extend({ observationId: observationIdSchema }),
    longPressActionSchema.extend({ observationId: observationIdSchema }),
  ]),
});

export const swipeToolInputSchema = swipeActionSchema.omit({ kind: true }).extend({
  targetToken: targetTokenSchema,
  observationId: observationIdSchema,
});

export const pressKeyToolInputSchema = keyActionSchema.omit({ kind: true }).extend({
  targetToken: targetTokenSchema,
  observationId: observationIdSchema,
});

export const inputTextToolInputSchema = z.strictObject({
  targetToken: targetTokenSchema,
  action: z.discriminatedUnion("kind", [
    prepareActionSchema,
    textActionSchema.extend({ observationId: observationIdSchema }),
  ]),
});

export const screenRecordingToolInputSchema = z.strictObject({
  targetToken: targetTokenSchema,
  action: recordingActionSchema,
});

export function buildAppManagementInputSchema(appIdentifierSchema: z.ZodType<string>) {
  return z.strictObject({
    targetToken: targetTokenSchema,
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("list") }),
      z.strictObject({ kind: z.literal("foreground") }),
      z.strictObject({ kind: z.literal("launch"), packageName: appIdentifierSchema }),
      z.strictObject({ kind: z.literal("terminate"), packageName: appIdentifierSchema }),
      z.strictObject({ kind: z.literal("install"), filePath: z.string().min(1).max(32_767) }),
      z.strictObject({ kind: z.literal("uninstall"), packageName: appIdentifierSchema }),
    ]),
  });
}

export function result(payload: unknown, image: Buffer | null = null, isError = false): CallToolResult {
  const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(payload) }];
  if (image) content.push({ type: "image", data: image.toString("base64"), mimeType: "image/png" });
  return { content, ...(isError ? { isError: true } : {}) };
}

export function observationResult(screen: ObservedScreen): CallToolResult {
  return result({ observation: screen.observation }, screen.image);
}

export function actionResult(action: ActionResult): CallToolResult {
  return result(
    {
      dispatchStatus: action.dispatchStatus,
      verificationStatus: action.verificationStatus,
      after: action.after?.observation ?? null,
      error: action.error,
      ...(action.gestureTiming ? { gestureTiming: action.gestureTiming } : {}),
    },
    action.after?.image ?? null,
    action.verificationStatus === "unverified",
  );
}

export function bindServerClose(server: McpServer, stop: () => void | Promise<void>): void {
  server.server.onclose = () => {
    void Promise.resolve(stop()).catch(() => {
      process.stderr.write("mobile-use: device session cleanup failed; check the owned session on the device.\n");
      process.exitCode = 1;
    });
  };
}
