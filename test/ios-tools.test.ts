import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MobileUseService } from "../src/device-session.js";
import { isRecord, MobileUseError } from "../src/errors.js";
import { IosMobileUseService } from "../src/ios/device-session.js";
import { ManagedIosRuntimePool, readRuntimeConfig } from "../src/ios/runtime.js";
import type { RuntimeCommands } from "../src/ios/runtime-process.js";
import { usbFailure, type UsbBackend } from "../src/ios/usb.js";
import { MultiPlatformMobileService } from "../src/multi-platform-service.js";
import { createMobileUseServer } from "../src/tools.js";
import { FakeAdb } from "./helpers.js";
import { createIosFixture } from "./ios-fixture.js";
import { IOS_ENDPOINT, IOS_OTHER_UDID, IOS_UDID, runtimeFixture, waitRuntimeState } from "./ios-runtime-fixture.js";

const missingAdbPath = path.join(
  tmpdir(),
  process.platform === "win32" ? "deliberately-missing-adb.exe" : "deliberately-missing-adb",
);

function unavailableAndroidService(): MobileUseService {
  const adb = new FakeAdb();
  adb.handler = () => {
    throw new MobileUseError("ADB_NOT_FOUND", "Fixture ADB is missing.", "Install Platform-Tools.");
  };
  return new MobileUseService(adb);
}

function payload(result: { content?: unknown }): Record<string, unknown> {
  assert.ok(Array.isArray(result.content));
  const text: unknown = result.content.find((block: unknown) => isRecord(block) && block.type === "text");
  assert.ok(isRecord(text) && typeof text.text === "string");
  const value: unknown = JSON.parse(text.text);
  assert.ok(isRecord(value));
  return value;
}

for (const mode of ["legacy", "auto"] as const) {
  test(`main's stdio entry point exposes the complete iOS mobile_* flow over ${mode}`, async (t) => {
    const http = await createIosFixture();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
      env: {
        ...getDefaultEnvironment(),
        MOBILE_USE_ADB_PATH: missingAdbPath,
        MOBILE_USE_IOS_RUNTIME: "external",
        MOBILE_USE_WDA_URL: http.url,
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const client = new Client({ name: "ios-main-flow-fixture", version: "0.1.0" }, { versionNegotiation: { mode } });
    t.after(async () => {
      await client.close();
      for (let attempt = 0; attempt < 100 && http.state.sessionId !== null; attempt++) await delay(10);
      assert.equal(http.state.sessionId, null, "the stdio server must clean up its owned session on disconnect");
      await http.close();
    });
    await client.connect(transport);
    assert.match(client.getInstructions() ?? "", /simultaneous Android 11\+ and iOS 17\+/);
    assert.doesNotMatch(client.getInstructions() ?? "", /MSMT|WAITING_APPROVAL|server is in iOS mode/);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 13);
    assert.equal(tools.some((tool) => tool.name === "mobile_ios_runtime"), true);
    for (const name of ["mobile_doctor", "mobile_list_devices", "mobile_select_device", "mobile_observe",
      "mobile_tap", "mobile_swipe", "mobile_input_text", "mobile_press_key", "mobile_app_management"]) {
      assert.ok(tools.some((tool) => tool.name === name));
    }

    assert.match(tools.find((tool) => tool.name === "mobile_input_text")?.description ?? "", /current cursor/);
    const selection = tools.find((tool) => tool.name === "mobile_select_device");
    assert.equal(selection?.annotations?.readOnlyHint, false);
    assert.equal(selection?.annotations?.destructiveHint, true);
    assert.equal(selection?.annotations?.idempotentHint, false);
    const unfilteredDoctor = payload(await client.callTool({ name: "mobile_doctor", arguments: {} }));
    assert.equal(unfilteredDoctor.status, "partial");
    const doctor = payload(await client.callTool({ name: "mobile_doctor", arguments: { platform: "ios" } }));
    assert.equal(doctor.platform, "ios");
    assert.equal("adbExecutable" in doctor, false);
    const devices = payload(await client.callTool({ name: "mobile_list_devices", arguments: {} })).devices;
    assert.ok(Array.isArray(devices) && isRecord(devices[0]));
    const selected = payload(await client.callTool({ name: "mobile_select_device", arguments: { endpointId: devices[0].endpointId } }));
    assert.ok(isRecord(selected.identity));
    assert.equal(selected.identity.platform, "ios");
    assert.equal("androidVersion" in selected.identity, false);
    const targetToken = selected.targetToken;
    const observe = async (includeScreenshot: boolean) => {
      const result = await client.callTool({ name: "mobile_observe", arguments: { targetToken, includeScreenshot } });
      assert.equal(result.isError, undefined);
      const screen = payload(result).observation;
      assert.ok(isRecord(screen));
      return screen;
    };
    let screen = await observe(false);
    assert.ok(Array.isArray(screen.elements));
    const button: unknown = screen.elements.find((item: unknown) => isRecord(item) && item.resourceId === "button");
    assert.ok(isRecord(button));
    const invalid = await client.callTool({ name: "mobile_tap",
      arguments: { targetToken, approved: true, action: { kind: "tap", observationId: screen.observationId, target: { elementRef: button.ref } } } });
    assert.equal(invalid.isError, true);
    const tapped = await client.callTool({ name: "mobile_tap",
      arguments: { targetToken, action: { kind: "tap", observationId: screen.observationId, target: { elementRef: button.ref } } } });
    assert.equal(tapped.isError, undefined);
    const afterTap = payload(tapped).after;
    assert.ok(isRecord(afterTap) && isRecord(afterTap.screenshot));
    assert.equal(afterTap.screenshot.status, "skipped");
    assert.ok(tapped.content.every((block) => block.type !== "image"));
    const typed = await client.callTool({ name: "mobile_input_text",
      arguments: { targetToken, action: { kind: "type_text", observationId: afterTap.observationId, text: "中文🙂" } } });
    assert.equal(typed.isError, undefined);
    assert.equal(http.state.value, "safe中文🙂");
    assert.equal(http.calls.some((call) => call.path.endsWith("/screenshot")), false);
    screen = await observe(true);
    assert.ok(Array.isArray(screen.elements));
    const table: unknown = screen.elements.find((item: unknown) => isRecord(item) && item.resourceId === "table");
    assert.ok(isRecord(table));
    const swiped = await client.callTool({ name: "mobile_swipe", arguments: {
      targetToken, observationId: screen.observationId, elementRef: table.ref,
      from: { x: 10, y: 100 }, to: { x: 10, y: 140 }, durationMs: 400,
    } });
    assert.equal(swiped.isError, undefined);
    assert.ok(swiped.content.some((block) => block.type === "image"));
    const afterSwipe = payload(swiped).after;
    assert.ok(isRecord(afterSwipe));
    const launch = await client.callTool({ name: "mobile_app_management", arguments: {
      targetToken, action: { kind: "launch", packageName: "example.target-app" },
    } });
    assert.equal(launch.isError, undefined);
    assert.equal(payload(launch).packageName, "example.target-app");
    const terminate = await client.callTool({ name: "mobile_app_management", arguments: {
      targetToken, action: { kind: "terminate", packageName: "example.target-app" },
    } });
    assert.equal(terminate.isError, true);
    assert.equal((payload(terminate).error as { code?: string })?.code, "UNSUPPORTED_OPERATION");
    const externalList = await client.callTool({ name: "mobile_app_management", arguments: {
      targetToken, action: { kind: "list" },
    } });
    assert.equal(externalList.isError, true);
    assert.equal((payload(externalList).error as { code?: string })?.code, "UNSUPPORTED_OPERATION");
    const awake = await client.callTool({ name: "mobile_wake", arguments: { targetToken } });
    assert.equal(awake.isError, undefined);
    assert.equal(payload(awake).status, "awake-and-unlocked");
    const old = await client.callTool({ name: "mobile_press_key",
      arguments: { targetToken, observationId: afterSwipe.observationId, key: "HOME" } });
    assert.equal(old.isError, true);
    const oldError = payload(old).error;
    assert.ok(isRecord(oldError));
    assert.equal(oldError.code, "STALE_OBSERVATION");
    screen = await observe(false);
    const home = await client.callTool({ name: "mobile_press_key",
      arguments: { targetToken, observationId: screen.observationId, key: "HOME" } });
    assert.equal(home.isError, undefined);
    const afterHome = payload(home).after;
    assert.ok(isRecord(afterHome));
    const enter = await client.callTool({ name: "mobile_press_key",
      arguments: { targetToken, observationId: afterHome.observationId, key: "ENTER" } });
    assert.equal(enter.isError, undefined);
    const unsupported = await client.callTool({ name: "mobile_screen_recording",
      arguments: { targetToken, action: { kind: "capabilities" } } });
    const error = payload(unsupported).error;
    assert.ok(isRecord(error));
    assert.equal(error.code, "UNSUPPORTED_OPERATION");
    assert.equal(error.actionMayHaveRun, false);
    assert.doesNotMatch(stderr, /private-error|private-device-name|MSMT/);
  });
}

for (const mode of ["legacy", "auto"] as const) {
  test(`managed iOS runtime integrates with existing MCP selection/input over ${mode}`, async (t) => {
    const f = await runtimeFixture(t);
    const multiService = new MultiPlatformMobileService(unavailableAndroidService(), f.service, { hasExplicitIosConfig: true });
    const server = createMobileUseServer(multiService);
    const client = new Client({ name: "managed-ios-fixture", version: "0.1.0" }, { versionNegotiation: { mode } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find((tool) => tool.name === "mobile_ios_runtime")?.annotations?.readOnlyHint, false);
    assert.match(client.getInstructions() ?? "", /mobile_ios_runtime/);
    const doctor = payload(await client.callTool({ name: "mobile_doctor", arguments: { platform: "ios" } }));
    assert.equal(doctor.status, "runtime-not-ready");
    const start = await client.callTool({ name: "mobile_ios_runtime",
      arguments: { action: { kind: "start", endpointId: IOS_ENDPOINT } } });
    assert.equal(start.isError, undefined);
    const { runtimeToken, state } = payload(start);
    assert.equal(state, "preparing");
    assert.equal(typeof runtimeToken, "string");
    await waitRuntimeState(f.runtime, "awaiting-developer-trust");
    assert.equal(f.events.includes("install"), false);
    assert.equal(f.events.includes("start-wda"), false);
    const premature = await client.callTool({ name: "mobile_select_device", arguments: { endpointId: IOS_ENDPOINT } });
    assert.equal(premature.isError, true);
    const ready = await client.callTool({ name: "mobile_ios_runtime",
      arguments: { action: { kind: "confirm_trust", runtimeToken } } });
    assert.equal(ready.isError, undefined);
    assert.equal(payload(ready).state, "starting");
    await waitRuntimeState(f.runtime, "ready");
    const selected = payload(await client.callTool({ name: "mobile_select_device", arguments: { endpointId: IOS_ENDPOINT } }));
    assert.ok(isRecord(selected.identity));
    assert.equal(selected.identity.udid, IOS_UDID);
    const screen = payload(await client.callTool({ name: "mobile_observe",
      arguments: { targetToken: selected.targetToken, includeScreenshot: false } })).observation;
    assert.ok(isRecord(screen));
    const input = await client.callTool({ name: "mobile_input_text", arguments: {
      targetToken: selected.targetToken, action: { kind: "type_text", observationId: screen.observationId, text: "runtime-test" },
    } });
    assert.equal(input.isError, undefined);
    assert.equal(f.http.state.value, "saferuntime-test");
    const afterInput = payload(input).after;
    assert.ok(isRecord(afterInput));
    const entered = await client.callTool({
      name: "mobile_press_key",
      arguments: { targetToken: selected.targetToken, observationId: afterInput.observationId, key: "ENTER" },
    });
    assert.equal(entered.isError, undefined);
    const listedApps = await client.callTool({
      name: "mobile_app_management",
      arguments: { targetToken: selected.targetToken, action: { kind: "list" } },
    });
    assert.equal(listedApps.isError, undefined);
    assert.deepEqual(payload(listedApps), {
      platform: "ios",
      apps: [
        { packageName: "example.demo" },
        { packageName: "example.runner.xctrunner" },
        { packageName: "example.target-app" },
      ],
    });
    const appIpa = path.join(f.directory, "business-app.ipa");
    await writeFile(appIpa, "fixture-business-ipa");
    const installed = await client.callTool({
      name: "mobile_app_management",
      arguments: { targetToken: selected.targetToken, action: { kind: "install", filePath: appIpa } },
    });
    assert.equal(installed.isError, undefined);
    assert.deepEqual(payload(installed), { platform: "ios", status: "installed", packageName: null });
    const terminated = await client.callTool({
      name: "mobile_app_management",
      arguments: { targetToken: selected.targetToken, action: { kind: "terminate", packageName: "example.demo" } },
    });
    assert.equal(terminated.isError, undefined);
    assert.deepEqual(payload(terminated), { platform: "ios", status: "terminated", packageName: "example.demo" });
    const runnerUninstall = await client.callTool({
      name: "mobile_app_management",
      arguments: { targetToken: selected.targetToken, action: { kind: "uninstall", packageName: "example.runner.xctrunner" } },
    });
    assert.equal(runnerUninstall.isError, true);
    assert.equal((payload(runnerUninstall).error as { code?: string })?.code, "APP_UNINSTALL_FAILED");
    const uninstalled = await client.callTool({
      name: "mobile_app_management",
      arguments: { targetToken: selected.targetToken, action: { kind: "uninstall", packageName: "example.target-app" } },
    });
    assert.equal(uninstalled.isError, undefined);
    assert.deepEqual(payload(uninstalled), { platform: "ios", status: "uninstalled", packageName: "example.target-app" });
    const stopped = await client.callTool({ name: "mobile_ios_runtime",
      arguments: { action: { kind: "stop", runtimeToken } } });
    assert.equal(stopped.isError, undefined);
    assert.equal(payload(stopped).wdaPortClosed, true);
    assert.equal(f.http.state.sessionId, null);
    const stale = await client.callTool({ name: "mobile_observe", arguments: { targetToken: selected.targetToken } });
    assert.equal(stale.isError, true);
  });

  test(`managed main stdio connects before runtime startup over ${mode}`, async (t) => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
      env: {
        ...getDefaultEnvironment(),
        MOBILE_USE_ADB_PATH: missingAdbPath,
        MOBILE_USE_IOS_RUNTIME: "managed",
        MOBILE_USE_IOS_RUNNER_BUNDLE_ID: "example.runner.xctrunner",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "managed-main-entry-fixture", version: "0.1.0" }, { versionNegotiation: { mode } });
    t.after(() => client.close());
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some((tool) => tool.name === "mobile_ios_runtime"));
    const status = payload(await client.callTool({ name: "mobile_ios_runtime", arguments: { action: { kind: "status" } } }));
    assert.equal(status.state, "idle");
    assert.equal(status.runtimeToken, null);
    const filtered = payload(await client.callTool({
      name: "mobile_ios_runtime",
      arguments: { action: { kind: "status", endpointId: IOS_ENDPOINT } },
    }));
    assert.equal(filtered.state, "idle");
    assert.equal(filtered.udid, IOS_UDID);
  });

  test(`managed main stdio connects without MOBILE_USE_IOS_RUNNER_BUNDLE_ID and surfaces ios-runtime guidance over ${mode}`, async (t) => {
    const cleanEnv: Record<string, string> = {
      ...getDefaultEnvironment(),
      MOBILE_USE_ADB_PATH: missingAdbPath,
      MOBILE_USE_IOS_RUNTIME: "managed",
    };
    delete cleanEnv.MOBILE_USE_IOS_RUNNER_BUNDLE_ID;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
      env: cleanEnv,
      stderr: "pipe",
    });
    const client = new Client({ name: "unconfigured-managed-ios-fixture", version: "0.1.0" }, { versionNegotiation: { mode } });
    t.after(() => client.close());
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some((tool) => tool.name === "mobile_ios_runtime"));

    const doctorCall = await client.callTool({ name: "mobile_doctor", arguments: {} });
    assert.equal(doctorCall.isError, true);
    const doctorPayload = payload(doctorCall);
    assert.ok(isRecord(doctorPayload.error) && doctorPayload.error.code === "IOS_RUNTIME_CONFIG_INVALID");
    assert.ok(isRecord(doctorPayload.setup) && doctorPayload.setup.stage === "ios-runtime");

    const statusCall = await client.callTool({ name: "mobile_ios_runtime", arguments: { action: { kind: "status" } } });
    assert.equal(statusCall.isError, true);
    const statusPayload = payload(statusCall);
    assert.ok(isRecord(statusPayload.error) && statusPayload.error.code === "IOS_RUNTIME_CONFIG_INVALID");
    assert.ok(isRecord(statusPayload.setup) && statusPayload.setup.stage === "ios-runtime");
  });

  test(`passive USB listing works over MCP before managed runtime env vars are configured (${mode})`, async (t) => {
    const usb: UsbBackend = {
      async readBuid() { return "fixture-buid"; },
      async readPairRecord() { return Buffer.from("pair"); },
      async list() { return [{ udid: IOS_UDID, deviceId: 1 }, { udid: IOS_OTHER_UDID, deviceId: 2 }]; },
      async connect() { throw usbFailure("WDA_UNAVAILABLE"); },
    };
    const commands: RuntimeCommands = {
      async run() { return JSON.stringify({ version: "v1.3.2" }); },
      async start() { throw new Error("unexpected start"); },
    };
    const pool = new ManagedIosRuntimePool(
      () => readRuntimeConfig({ MOBILE_USE_IOS_RUNTIME: "managed" }),
      usb,
      commands,
      { platform: "win32" },
    );
    const iosService = new IosMobileUseService(undefined, Date.now, pool);
    const multiService = new MultiPlatformMobileService(unavailableAndroidService(), iosService, { hasExplicitIosConfig: true });
    const server = createMobileUseServer(multiService);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "passive-usb-mcp-fixture", version: "0.1.0" }, { versionNegotiation: { mode } });
    t.after(async () => { await client.close(); await server.close(); await multiService.stop(); });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const listed = payload(await client.callTool({ name: "mobile_list_devices", arguments: {} }));
    assert.ok(Array.isArray(listed.devices));
    assert.equal(listed.devices.length, 2);
    assert.ok(isRecord(listed.setup) && listed.setup.stage === "ios-runtime");
  });
}
