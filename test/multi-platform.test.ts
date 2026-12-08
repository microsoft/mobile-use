import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { MobileUseService } from "../src/device-session.js";
import { checkCancelled, isRecord, MobileUseError } from "../src/errors.js";
import { IosMobileUseService } from "../src/ios/device-session.js";
import { usbFailure, type UsbBackend, type UsbDevice } from "../src/ios/usb.js";
import {
  MultiPlatformFailureError,
  MultiPlatformMobileService,
} from "../src/multi-platform-service.js";
import { createMobileService } from "../src/service-factory.js";
import { createMobileUseServer } from "../src/tools.js";
import { createAndroidMobileUseServer } from "../src/tools-android.js";
import { editField, FakeAdb, FakeMonitors, hasCode, hierarchy, node, procNetTcpFixture, USB, USB_LINE } from "./helpers.js";
import { createIosFixture } from "./ios-fixture.js";
import { IOS_ENDPOINT, runtimeFixture, waitRuntimeState } from "./ios-runtime-fixture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = existsSync(path.join(here, "..", "src", "tools-android.ts"))
  ? path.resolve(here, "..")
  : path.resolve(here, "..", "..");
const missingAdbPath = path.join(
  tmpdir(),
  process.platform === "win32" ? "deliberately-missing-adb.exe" : "deliberately-missing-adb",
);

function payload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const block = result.content.find((entry) => entry.type === "text");
  assert.equal(block?.type, "text");
  const parsed: unknown = JSON.parse(block.text);
  assert.ok(isRecord(parsed));
  return parsed;
}

function fakeUsbBackend(listImpl: (signal?: AbortSignal) => Promise<UsbDevice[]>): UsbBackend {
  return {
    list: listImpl,
    async connect() {
      throw usbFailure("DEVICE_NOT_FOUND");
    },
    async readBuid() {
      return "00000000-0000000000000000";
    },
    async readPairRecord() {
      throw usbFailure("DEVICE_NOT_FOUND");
    },
  };
}

const unavailableIosUsb = fakeUsbBackend(async (signal) => {
  checkCancelled(signal);
  throw usbFailure("IOS_USB_UNAVAILABLE");
});

test("createMobileService ignores MOBILE_USE_PLATFORM and supports external WDA coexistence by default", async (t) => {
  const iosHttp = await createIosFixture();
  t.after(async () => {
    await iosHttp.close();
  });

  for (const legacyValue of [undefined, "android", "ios", "unsupported-legacy-mode"]) {
    const service = createMobileService(
      {
        MOBILE_USE_ADB_PATH: missingAdbPath,
        ...(legacyValue === undefined ? {} : { MOBILE_USE_PLATFORM: legacyValue }),
      },
      { iosUsb: unavailableIosUsb },
    );
    assert.ok(service instanceof MultiPlatformMobileService);
    assert.equal(service.iosManaged, true);
    await service.stop();
  }

  const externalModeService = createMobileService(
    {
      MOBILE_USE_ADB_PATH: missingAdbPath,
      MOBILE_USE_IOS_RUNTIME: "external",
      MOBILE_USE_WDA_URL: iosHttp.url,
    },
    { iosUsb: unavailableIosUsb },
  );
  t.after(async () => {
    await externalModeService.stop();
  });
  assert.equal(externalModeService.iosManaged, false);

  const defaultCoexistenceService = createMobileService(
    {
      MOBILE_USE_ADB_PATH: missingAdbPath,
      MOBILE_USE_WDA_URL: iosHttp.url,
    },
    { iosUsb: unavailableIosUsb },
  );
  t.after(async () => {
    await defaultCoexistenceService.stop();
  });
  assert.equal(defaultCoexistenceService.iosManaged, true);

  const combinedDoctor = await defaultCoexistenceService.doctor();
  assert.equal(combinedDoctor.status, "partial");
  assert.ok("android" in combinedDoctor.platforms && "ios" in combinedDoctor.platforms);
  assert.equal(combinedDoctor.platforms.android.status, "unavailable");
  assert.equal(combinedDoctor.platforms.ios.status, "ready");
  assert.equal(combinedDoctor.platforms.ios.platform, "ios");
  assert.match(JSON.stringify(combinedDoctor.platforms.ios.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(combinedDoctor.platforms.ios.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);

  const iosOnlyDoctor = await defaultCoexistenceService.doctor({ platform: "ios" });
  assert.equal("platform" in iosOnlyDoctor && iosOnlyDoctor.platform, "ios");
  assert.match(JSON.stringify(iosOnlyDoctor.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(iosOnlyDoctor.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);
});

test("default createMobileService with only MOBILE_USE_WDA_URL emits external WDA setup across listDevices, doctor, and MCP errors", async (t) => {
  const iosHttp = await createIosFixture();
  let iosHttpClosed = false;
  const service = createMobileService(
    {
      MOBILE_USE_ADB_PATH: missingAdbPath,
      MOBILE_USE_WDA_URL: iosHttp.url,
    },
    { iosUsb: unavailableIosUsb },
  );
  const server = createMobileUseServer(service);
  const client = new Client({ name: "external-wda-default-check", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await service.stop();
    if (!iosHttpClosed) {
      await iosHttp.close();
    }
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const unfilteredList = payload(await client.callTool({ name: "mobile_list_devices", arguments: {} }));
  assert.ok(isRecord(unfilteredList.platforms) && isRecord(unfilteredList.platforms.ios));
  assert.match(JSON.stringify(unfilteredList.platforms.ios.setup), /configured WDA endpoint/);
  assert.doesNotMatch(JSON.stringify(unfilteredList.platforms.ios.setup), /discovered USB iOS endpoints/);

  const iosFilteredList = payload(await client.callTool({
    name: "mobile_list_devices",
    arguments: { platform: "ios" },
  }));
  assert.match(JSON.stringify(iosFilteredList.setup), /configured WDA endpoint/);
  assert.doesNotMatch(JSON.stringify(iosFilteredList.setup), /discovered USB iOS endpoints/);

  const devices = iosFilteredList.devices as Array<{ endpointId: string }>;
  assert.equal(devices.length, 1);
  const wdaEndpointId = devices[0]!.endpointId;
  const selected = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: wdaEndpointId },
  }));
  const wdaToken = String(selected.targetToken);

  // Shut down external WDA server so active-token operations and subsequent discovery fail
  await iosHttp.close();
  iosHttpClosed = true;

  const brokenObserve = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: wdaToken, includeScreenshot: false },
  });
  assert.equal(brokenObserve.isError, true);
  const brokenObservePayload = payload(brokenObserve);
  assert.match(JSON.stringify(brokenObservePayload.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(brokenObservePayload.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);

  const unreachableList = await client.callTool({
    name: "mobile_list_devices",
    arguments: { platform: "ios" },
  });
  assert.equal(unreachableList.isError, true);
  const unreachableListPayload = payload(unreachableList);
  assert.equal((unreachableListPayload.error as { code?: string })?.code, "WDA_UNAVAILABLE");
  assert.match(JSON.stringify(unreachableListPayload.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(unreachableListPayload.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);

  const unreachableCombined = await client.callTool({
    name: "mobile_list_devices",
    arguments: {},
  });
  assert.equal(unreachableCombined.isError, true);
  const unreachableCombinedPayload = payload(unreachableCombined);
  assert.match(JSON.stringify(unreachableCombinedPayload.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(unreachableCombinedPayload.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);
});

test("default createMobileService with successful USB enumeration handles empty and attached USB inventories deterministically", async (t) => {
  const iosHttp = await createIosFixture();
  let iosHttpClosed = false;
  let usbInventory: UsbDevice[] = [
    { udid: "00008110-0011223344556677", deviceId: 1 },
  ];
  const deterministicUsb = fakeUsbBackend(async (signal) => {
    checkCancelled(signal);
    return [...usbInventory];
  });
  const service = createMobileService(
    {
      MOBILE_USE_ADB_PATH: missingAdbPath,
      MOBILE_USE_WDA_URL: iosHttp.url,
    },
    { iosUsb: deterministicUsb },
  );
  t.after(async () => {
    await service.stop();
    if (!iosHttpClosed) {
      await iosHttp.close();
    }
  });

  // Attached USB device + reachable external WDA: discovers both USB (offline until runtime started) and external WDA (selectable)
  const withAttachedUsb = await service.listDevices({ platform: "ios" });
  assert.equal(withAttachedUsb.devices.length, 2);
  assert.equal(withAttachedUsb.devices.some((d) => d.endpointId === "ios:usb:00008110-0011223344556677" && !d.selectable), true);
  assert.equal(withAttachedUsb.devices.some((d) => !d.endpointId.startsWith("ios:usb:") && d.selectable), true);
  assert.match(JSON.stringify(withAttachedUsb.setup), /configured WDA endpoint/);

  // Empty USB inventory + unreachable external WDA: returns offline external entry with external WDA setup guidance
  usbInventory = [];
  await iosHttp.close();
  iosHttpClosed = true;

  const withEmptyUsbAndDownWda = await service.listDevices({ platform: "ios" });
  assert.equal(withEmptyUsbAndDownWda.devices.length, 1);
  assert.equal(withEmptyUsbAndDownWda.devices[0]?.state, "offline");
  assert.equal(withEmptyUsbAndDownWda.devices[0]?.selectable, false);
  assert.match(JSON.stringify(withEmptyUsbAndDownWda.setup), /MOBILE_USE_WDA_URL/);
  assert.doesNotMatch(JSON.stringify(withEmptyUsbAndDownWda.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);
});

test("MultiPlatformMobileService preserves CANCELLED when Android fails with ADB_NOT_FOUND before iOS check is aborted", async (t) => {
  const missingAdb = new FakeAdb();
  missingAdb.handler = () => {
    throw new MobileUseError("ADB_NOT_FOUND", "adb missing", "Install Android Platform-Tools");
  };
  missingAdb.startServerHandler = async () => {
    throw new MobileUseError("ADB_NOT_FOUND", "adb missing", "Install Android Platform-Tools");
  };

  let abortDoctorController: AbortController | undefined;
  let abortListController: AbortController | undefined;
  const androidService = new MobileUseService(missingAdb);
  const iosService = new IosMobileUseService(undefined);
  iosService.doctor = async (signal?: AbortSignal) => {
    abortDoctorController?.abort();
    checkCancelled(signal);
    throw new Error("expected cancellation");
  };
  iosService.listDevices = async (signal?: AbortSignal) => {
    abortListController?.abort();
    checkCancelled(signal);
    throw new Error("expected cancellation");
  };

  const multi = new MultiPlatformMobileService(androidService, iosService);
  t.after(async () => {
    await multi.stop();
  });

  abortDoctorController = new AbortController();
  await assert.rejects(() => multi.doctor(abortDoctorController!.signal), hasCode("CANCELLED"));

  abortListController = new AbortController();
  await assert.rejects(() => multi.listDevices(abortListController!.signal), hasCode("CANCELLED"));
});

test("MultiPlatformMobileService simultaneous doctor and listDevices handle partial availability and platform filters", async (t) => {
  const iosHttp = await createIosFixture();
  t.after(async () => {
    await iosHttp.close();
  });

  const adb = new FakeAdb();
  adb.inventory = `List of devices attached\n${USB_LINE}\n`;
  const monitors = new FakeMonitors(adb);
  const androidReady = new MobileUseService(adb, monitors.factory);
  const iosReady = new IosMobileUseService(iosHttp.url);
  const bothReady = new MultiPlatformMobileService(androidReady, iosReady, { hasExplicitIosConfig: true });
  t.after(async () => {
    await bothReady.stop();
  });

  const fullDoctor = await bothReady.doctor();
  assert.ok("android" in fullDoctor.platforms && "ios" in fullDoctor.platforms);
  assert.equal(fullDoctor.status, "ready");
  assert.equal(fullDoctor.platforms.android.status, "ready");
  assert.equal(fullDoctor.platforms.ios.status, "ready");

  const filteredAndroidDoctor = await bothReady.doctor({ platform: "android" });
  assert.ok("platformToolsVersion" in filteredAndroidDoctor);

  const filteredIosDoctor = await bothReady.doctor({ platform: "ios" });
  assert.ok("platform" in filteredIosDoctor && filteredIosDoctor.platform === "ios");

  const fullList = await bothReady.listDevices();
  assert.equal(fullList.devices.length, 2);
  assert.deepEqual(fullList.devices.map((device) => device.platform).sort(), ["android", "ios"]);
  assert.equal(fullList.setup.stage, "select-device");
  assert.equal(fullList.platforms.android?.status, "ok");
  assert.equal(fullList.platforms.ios?.status, "ok");

  const androidOnlyList = await bothReady.listDevices({ platform: "android" });
  assert.equal(androidOnlyList.devices.length, 1);
  assert.equal(androidOnlyList.devices[0]?.platform, "android");
  assert.equal(androidOnlyList.platforms.ios, undefined);

  const iosOnlyList = await bothReady.listDevices({ platform: "ios" });
  assert.equal(iosOnlyList.devices.length, 1);
  assert.equal(iosOnlyList.devices[0]?.platform, "ios");
  assert.equal(iosOnlyList.platforms.android, undefined);

  // Android-only host (iOS unconfigured / unreachable)
  const unconfiguredIos = new IosMobileUseService(undefined);
  const androidOnlyHost = new MultiPlatformMobileService(
    new MobileUseService(adb, monitors.factory),
    unconfiguredIos,
    { hasExplicitIosConfig: false },
  );
  t.after(async () => {
    await androidOnlyHost.stop();
  });

  const androidHostDoctor = await androidOnlyHost.doctor();
  assert.ok("android" in androidHostDoctor.platforms && "ios" in androidHostDoctor.platforms);
  assert.equal(androidHostDoctor.status, "partial");
  assert.equal(androidHostDoctor.platforms.android.status, "ready");
  assert.equal(androidHostDoctor.platforms.ios.status, "unavailable");
  assert.ok(androidHostDoctor.platforms.ios.setup);

  const androidHostDevices = await androidOnlyHost.listDevices();
  assert.equal(androidHostDevices.devices.length, 1);
  assert.equal(androidHostDevices.devices[0]?.platform, "android");
  assert.equal(androidHostDevices.platforms.android?.status, "ok");
  assert.equal(androidHostDevices.platforms.ios?.status, "unavailable");
  await assert.rejects(() => androidOnlyHost.doctor({ platform: "ios" }), hasCode("WDA_CONFIG_INVALID"));
  await assert.rejects(() => androidOnlyHost.listDevices({ platform: "ios" }), hasCode("WDA_CONFIG_INVALID"));

  // iOS-only host (Android ADB missing)
  const missingAdb = new FakeAdb();
  missingAdb.handler = () => {
    throw new MobileUseError("ADB_NOT_FOUND", "ADB not installed.", "Install Android Platform-Tools.");
  };
  const iosOnlyHost = new MultiPlatformMobileService(
    new MobileUseService(missingAdb),
    new IosMobileUseService(iosHttp.url),
    { hasExplicitIosConfig: true },
  );
  t.after(async () => {
    await iosOnlyHost.stop();
  });

  const iosHostDoctor = await iosOnlyHost.doctor();
  assert.ok("android" in iosHostDoctor.platforms && "ios" in iosHostDoctor.platforms);
  assert.equal(iosHostDoctor.status, "partial");
  assert.equal(iosHostDoctor.platforms.ios.status, "ready");
  assert.equal(iosHostDoctor.platforms.android.status, "unavailable");
  assert.equal(iosHostDoctor.platforms.android.setup?.stage, "platform-tools");

  const iosHostDevices = await iosOnlyHost.listDevices();
  assert.equal(iosHostDevices.devices.length, 1);
  assert.equal(iosHostDevices.devices[0]?.platform, "ios");
  assert.equal(iosHostDevices.platforms.ios?.status, "ok");
  assert.equal(iosHostDevices.platforms.android?.status, "unavailable");
  await assert.rejects(() => iosOnlyHost.doctor({ platform: "android" }), hasCode("ADB_NOT_FOUND"));
  await assert.rejects(() => iosOnlyHost.listDevices({ platform: "android" }), hasCode("ADB_NOT_FOUND"));

  // Neither platform ready
  const neitherReady = new MultiPlatformMobileService(
    new MobileUseService(missingAdb),
    new IosMobileUseService(undefined),
    { hasExplicitIosConfig: false },
  );
  t.after(async () => {
    await neitherReady.stop();
  });

  await assert.rejects(
    () => neitherReady.doctor(),
    (error: unknown) => {
      assert.ok(error instanceof MultiPlatformFailureError);
      assert.equal(error.code, "ADB_NOT_FOUND");
      assert.equal(error.setup.stage, "host-setup");
      assert.equal(error.platforms.android?.status, "unavailable");
      assert.equal(error.platforms.ios?.status, "unavailable");
      return true;
    },
  );
  await assert.rejects(
    () => neitherReady.listDevices(),
    (error: unknown) => {
      assert.ok(error instanceof MultiPlatformFailureError);
      assert.equal(error.setup.stage, "host-setup");
      assert.equal(error.platforms.android?.status, "unavailable");
      assert.equal(error.platforms.ios?.status, "unavailable");
      return true;
    },
  );
});

test("concurrent Android and iOS targetToken routing, retirement, bounded FIFO, and cross-platform isolation over MCP", async (t) => {
  const adb = new FakeAdb();
  adb.inventory = `List of devices attached\n${USB_LINE}\n`;
  adb.xml = hierarchy(editField());
  const monitors = new FakeMonitors(adb);
  const androidService = new MobileUseService(adb, monitors.factory);

  const iosManagedFixture = await runtimeFixture(t);
  const multiService = new MultiPlatformMobileService(androidService, iosManagedFixture.service, {
    hasExplicitIosConfig: true,
  });
  const server = createMobileUseServer(multiService);
  const client = new Client({ name: "concurrent-multi-platform-fixture", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await multiService.stop();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  // Bring managed USB iOS runtime to ready
  const started = payload(await client.callTool({
    name: "mobile_ios_runtime",
    arguments: { action: { kind: "start", endpointId: IOS_ENDPOINT } },
  }));
  assert.equal(started.state, "preparing");
  await waitRuntimeState(iosManagedFixture.runtime, "awaiting-developer-trust");
  const confirmed = payload(await client.callTool({
    name: "mobile_ios_runtime",
    arguments: { action: { kind: "confirm_trust", runtimeToken: started.runtimeToken } },
  }));
  assert.equal(confirmed.state, "starting");
  await waitRuntimeState(iosManagedFixture.runtime, "ready");

  // Simultaneous discovery returns both Android and iOS selectable devices (1 Android + 2 USB iOS endpoints)
  const listed = payload(await client.callTool({ name: "mobile_list_devices", arguments: {} }));
  assert.ok(Array.isArray(listed.devices));
  assert.equal(listed.devices.length, 3);

  // Select both Android and iOS targets concurrently
  const selectedAndroid = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: USB },
  }));
  const selectedIos = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: IOS_ENDPOINT },
  }));
  const tokenA = String(selectedAndroid.targetToken);
  const tokenI = String(selectedIos.targetToken);
  assert.notEqual(tokenA, tokenI);

  // Concurrent observations route to their respective platform services
  const obsAResult = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenA, includeScreenshot: false },
  }));
  const obsIResult = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI, includeScreenshot: false },
  }));
  assert.ok(isRecord(obsAResult.observation) && obsAResult.observation.targetToken === tokenA);
  assert.ok(isRecord(obsIResult.observation) && obsIResult.observation.platform === "ios" && obsIResult.observation.targetToken === tokenI);
  const obsIdA = String(obsAResult.observation.observationId);
  const obsIdI = String(obsIResult.observation.observationId);

  // Key routing: BACK works on Android and returns UNSUPPORTED_OPERATION on iOS; HOME works on both
  const backA = await client.callTool({
    name: "mobile_press_key",
    arguments: { targetToken: tokenA, observationId: obsIdA, key: "BACK" },
  });
  assert.notEqual(backA.isError, true);

  const backI = await client.callTool({
    name: "mobile_press_key",
    arguments: { targetToken: tokenI, observationId: obsIdI, key: "BACK" },
  });
  assert.equal(backI.isError, true);
  assert.equal((payload(backI).error as { code?: string })?.code, "UNSUPPORTED_OPERATION");

  const reobsI = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI, includeScreenshot: false },
  }));
  assert.ok(isRecord(reobsI.observation));
  const homeI = await client.callTool({
    name: "mobile_press_key",
    arguments: { targetToken: tokenI, observationId: reobsI.observation.observationId, key: "HOME" },
  });
  assert.notEqual(homeI.isError, true);

  // Wake works on both Android and iOS tokens; screen recording remains Android-only
  const wakeA = await client.callTool({ name: "mobile_wake", arguments: { targetToken: tokenA } });
  assert.notEqual(wakeA.isError, true);
  const wakeI = await client.callTool({ name: "mobile_wake", arguments: { targetToken: tokenI } });
  assert.notEqual(wakeI.isError, true);
  assert.deepEqual(payload(wakeI), { status: "awake-and-unlocked", keyguardDismissed: false });

  const recA = await client.callTool({
    name: "mobile_screen_recording",
    arguments: { targetToken: tokenA, action: { kind: "capabilities" } },
  });
  assert.notEqual(recA.isError, true);
  const recI = await client.callTool({
    name: "mobile_screen_recording",
    arguments: { targetToken: tokenI, action: { kind: "capabilities" } },
  });
  assert.equal(recI.isError, true);
  assert.equal((payload(recI).error as { code?: string })?.code, "UNSUPPORTED_OPERATION");

  // Union app management schema accepts Android package names and hyphenated iOS Bundle IDs
  const launchA = await client.callTool({
    name: "mobile_app_management",
    arguments: { targetToken: tokenA, action: { kind: "launch", packageName: "example.poc" } },
  });
  assert.notEqual(launchA.isError, true);

  const launchI = await client.callTool({
    name: "mobile_app_management",
    arguments: { targetToken: tokenI, action: { kind: "launch", packageName: "example.target-app" } },
  });
  assert.notEqual(launchI.isError, true);

  const listAppsA = await client.callTool({
    name: "mobile_app_management",
    arguments: { targetToken: tokenA, action: { kind: "list" } },
  });
  assert.notEqual(listAppsA.isError, true);
  const listAppsI = await client.callTool({
    name: "mobile_app_management",
    arguments: { targetToken: tokenI, action: { kind: "list" } },
  });
  assert.notEqual(listAppsI.isError, true);
  assert.equal(payload(listAppsI).platform, "ios");
  assert.ok(Array.isArray(payload(listAppsI).apps));

  // Re-selecting Android retires old Android token (STALE_TARGET) without disturbing active iOS token
  const selectedAndroid2 = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: USB },
  }));
  const tokenA2 = String(selectedAndroid2.targetToken);
  const staleAndroid = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenA, includeScreenshot: false },
  });
  assert.equal(staleAndroid.isError, true);
  assert.equal((payload(staleAndroid).error as { code?: string })?.code, "STALE_TARGET");

  const activeIosAfterAndroidReselect = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI, includeScreenshot: false },
  }));
  assert.ok(isRecord(activeIosAfterAndroidReselect.observation) && activeIosAfterAndroidReselect.observation.platform === "ios");

  // Re-selecting iOS retires old iOS token (STALE_TARGET) without disturbing active Android token
  const selectedIos2 = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: IOS_ENDPOINT },
  }));
  const tokenI2 = String(selectedIos2.targetToken);
  const staleIos = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI, includeScreenshot: false },
  });
  assert.equal(staleIos.isError, true);
  const staleIosPayload = payload(staleIos);
  assert.equal((staleIosPayload.error as { code?: string })?.code, "STALE_TARGET");
  assert.equal(staleIosPayload.setup, undefined);

  const activeAndroidAfterIosReselect = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenA2, includeScreenshot: false },
  }));
  assert.ok(isRecord(activeAndroidAfterIosReselect.observation) && activeAndroidAfterIosReselect.observation.targetToken === tokenA2);

  // Unknown targetToken fails cleanly with TARGET_NOT_SELECTED
  const unknownCall = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: "00000000-0000-4000-8000-000000000000", includeScreenshot: false },
  });
  assert.equal(unknownCall.isError, true);
  assert.equal((payload(unknownCall).error as { code?: string })?.code, "TARGET_NOT_SELECTED");

  // Cross-platform isolation: mobile_start_adb_server retires Android tokens without disturbing active iOS session
  adb.startupAttempted = true;
  await client.callTool({ name: "mobile_start_adb_server", arguments: {} });
  const androidAfterAdbStart = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenA2, includeScreenshot: false },
  });
  assert.equal(androidAfterAdbStart.isError, true);
  const androidLostPayload = payload(androidAfterAdbStart);
  assert.equal((androidLostPayload.error as { code?: string })?.code, "TRANSPORT_LOST");
  assert.equal((androidLostPayload.setup as { stage?: string })?.stage, "connection");

  const iosAfterAdbStart = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI2, includeScreenshot: false },
  }));
  assert.ok(isRecord(iosAfterAdbStart.observation) && iosAfterAdbStart.observation.platform === "ios");

  // Bounded retired-token FIFO (> 256 retired tokens) evicts oldest retired token while keeping active tokens intact
  let latestAndroidToken = "";
  const firstBatchToken = String(
    payload(await client.callTool({ name: "mobile_select_device", arguments: { endpointId: USB } })).targetToken,
  );
  for (let i = 0; i < 260; i++) {
    latestAndroidToken = String(
      payload(await client.callTool({ name: "mobile_select_device", arguments: { endpointId: USB } })).targetToken,
    );
  }
  const evictedOldRetired = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: firstBatchToken, includeScreenshot: false },
  });
  assert.equal(evictedOldRetired.isError, true);
  assert.equal((payload(evictedOldRetired).error as { code?: string })?.code, "TARGET_NOT_SELECTED");

  const latestAndroidObs = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: latestAndroidToken, includeScreenshot: false },
  }));
  assert.ok(isRecord(latestAndroidObs.observation) && latestAndroidObs.observation.targetToken === latestAndroidToken);
  const latestIosObs = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI2, includeScreenshot: false },
  }));
  assert.ok(isRecord(latestIosObs.observation) && latestIosObs.observation.platform === "ios");

  // Platform-specific SetupGuidance on iOS TRANSPORT_LOST + cross-platform isolation on USB loss and stop
  iosManagedFixture.runtime.handleUsbDisconnected();
  const iosLostCall = await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: tokenI2, includeScreenshot: false },
  });
  assert.equal(iosLostCall.isError, true);
  const iosLostPayload = payload(iosLostCall);
  assert.equal((iosLostPayload.error as { code?: string })?.code, "TRANSPORT_LOST");
  assert.match(JSON.stringify(iosLostPayload.setup), /MOBILE_USE_IOS_RUNNER_BUNDLE_ID/);

  const stopCall = await client.callTool({
    name: "mobile_ios_runtime",
    arguments: { action: { kind: "stop", runtimeToken: started.runtimeToken } },
  });
  assert.notEqual(stopCall.isError, true);

  const androidAfterIosStop = payload(await client.callTool({
    name: "mobile_observe",
    arguments: { targetToken: latestAndroidToken, includeScreenshot: false },
  }));
  assert.ok(isRecord(androidAfterIosStop.observation) && androidAfterIosStop.observation.targetToken === latestAndroidToken);
});

test("backend disconnects on changing endpoints with null hardwareSerial retire unused router tokens into bounded FIFO", async (t) => {
  const adb = new FakeAdb();
  adb.properties["ro.serialno"] = "";
  const monitors = new FakeMonitors(adb);
  const iosManagedFixture = await runtimeFixture(t);
  const androidService = new MobileUseService(adb, monitors.factory);
  const multi = new MultiPlatformMobileService(androidService, iosManagedFixture.service);
  t.after(async () => {
    await multi.stop();
  });

  // Bring managed USB iOS runtime to ready, select it, then disconnect USB without ever calling a tool on that token
  const started = await multi.iosRuntime({ kind: "start", endpointId: IOS_ENDPOINT, installRunner: false });
  assert.ok(started.runtimeToken);
  await waitRuntimeState(iosManagedFixture.runtime, "awaiting-developer-trust");
  await multi.iosRuntime({ kind: "confirm_trust", runtimeToken: started.runtimeToken });
  await waitRuntimeState(iosManagedFixture.runtime, "ready");
  const iosSelected = await multi.selectDevice(IOS_ENDPOINT);
  const unusedDisconnectedIosToken = iosSelected.targetToken;
  iosManagedFixture.runtime.handleUsbDisconnected();

  // Simulate > 256 wireless reconnects on distinct host:port endpoints with hardwareSerial === null
  const reconnectTokens: string[] = [];
  for (let i = 0; i < 260; i++) {
    const port = 40000 + i;
    const endpoint = `192.0.2.10:${port}`;
    adb.properties["service.adb.tls.port"] = String(port);
    adb.procNetTcp = procNetTcpFixture([port], [{ localHex: "0000000000000000FFFF00000A0200C0", localPort: port }]);
    adb.inventory =
      `List of devices attached\n` +
      `${endpoint} device product:poc model:POC_Phone device:poc transport_id:${100 + i}\n`;
    await monitors.emit(adb.inventory);
    const selected = await multi.selectDevice(endpoint);
    assert.equal("hardwareSerial" in selected.identity ? selected.identity.hardwareSerial : "unexpected", null);
    reconnectTokens.push(selected.targetToken);
  }

  // Both the unused disconnected iOS token and the earliest unused Android reconnect tokens were moved out of activeTokens and evicted past 256
  await assert.rejects(
    () => multi.observe(unusedDisconnectedIosToken),
    hasCode("TARGET_NOT_SELECTED"),
  );
  await assert.rejects(
    () => multi.observe(reconnectTokens[0]!),
    hasCode("TARGET_NOT_SELECTED"),
  );

  // Recent disconnected token within the 256-entry FIFO still preserves TRANSPORT_LOST
  await assert.rejects(
    () => multi.observe(reconnectTokens[reconnectTokens.length - 2]!),
    hasCode("TRANSPORT_LOST"),
  );

  // Current active token remains usable
  const activeObs = await multi.observe(reconnectTokens[reconnectTokens.length - 1]!);
  assert.equal("targetToken" in activeObs.observation && activeObs.observation.targetToken, reconnectTokens[reconnectTokens.length - 1]);
});

test("stop() stops both Android and iOS services cleanly even if one rejects", async () => {
  let androidStopped = false;
  let iosStopped = false;
  const adb = new FakeAdb();
  const androidService = new MobileUseService(adb);
  androidService.stop = async () => {
    androidStopped = true;
    throw new Error("simulated android teardown failure");
  };
  const iosService = new IosMobileUseService(undefined);
  iosService.stop = async () => {
    iosStopped = true;
  };
  const multi = new MultiPlatformMobileService(androidService, iosService);
  await assert.rejects(() => multi.stop(), hasCode("INTERNAL_ERROR"));
  assert.equal(androidStopped, true);
  assert.equal(iosStopped, true);
});

test("createAndroidMobileUseServer exposes strict 12-tool Android surface with zero iOS or plist imports", async (t) => {
  const adb = new FakeAdb();
  adb.inventory = `List of devices attached\n${USB_LINE}\n`;
  const androidService = new MobileUseService(adb, new FakeMonitors(adb).factory);
  const androidServer = createAndroidMobileUseServer(androidService);
  const androidClient = new Client({ name: "android-only-server-check", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await androidClient.close();
    await androidServer.close();
    await androidService.stop();
  });
  await Promise.all([androidServer.connect(serverTransport), androidClient.connect(clientTransport)]);

  const tools = (await androidClient.listTools()).tools;
  assert.equal(tools.length, 12);
  assert.equal(tools.some((tool) => tool.name === "mobile_ios_runtime"), false);

  const selectTool = tools.find((tool) => tool.name === "mobile_select_device");
  assert.equal(selectTool?.annotations?.readOnlyHint, true);

  const doctorTool = tools.find((tool) => tool.name === "mobile_doctor");
  assert.equal(doctorTool?.inputSchema.properties?.platform, undefined);

  const listTool = tools.find((tool) => tool.name === "mobile_list_devices");
  assert.equal(listTool?.inputSchema.properties?.platform, undefined);

  const selected = payload(await androidClient.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: USB },
  }));
  const invalidHyphenatedPkg = await androidClient.callTool({
    name: "mobile_app_management",
    arguments: {
      targetToken: selected.targetToken,
      action: { kind: "launch", packageName: "example.target-app" },
    },
  });
  assert.equal(invalidHyphenatedPkg.isError, true);

  // Verify esbuild module graph of src/tools-android.ts has zero iOS, multi-platform, or plist inputs
  const bundleResult = await build({
    entryPoints: [path.join(root, "src", "tools-android.ts")],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "bundle",
  });
  const inputs = Object.keys(bundleResult.metafile.inputs).map((file) => file.replaceAll("\\", "/"));
  assert.ok(inputs.length > 0);
  for (const input of inputs) {
    assert.doesNotMatch(input, /(?:^|\/)src\/ios\//, `unexpected iOS module in Android tool graph: ${input}`);
    assert.doesNotMatch(input, /(?:^|\/)src\/prompts\/multi-platform\//, `unexpected multi-platform prompt module in Android tool graph: ${input}`);
    assert.doesNotMatch(input, /(?:^|\/)src\/multi-platform-service\.ts$/, `unexpected multi-platform router in Android tool graph: ${input}`);
    assert.doesNotMatch(input, /(?:^|\/)node_modules\/plist\//, `unexpected plist dependency in Android tool graph: ${input}`);
  }
});

test("interleaved mobile_tap and mobile_input_text across simultaneous Android and iOS targetTokens stay isolated", async (t) => {
  const adb = new FakeAdb();
  adb.inventory = `List of devices attached\n${USB_LINE}\n`;
  adb.xml = hierarchy(node() + editField());
  const iosHttp = await createIosFixture();
  const androidService = new MobileUseService(adb, new FakeMonitors(adb).factory);
  const iosService = new IosMobileUseService(iosHttp.url);
  const multiService = new MultiPlatformMobileService(androidService, iosService, {
    hasExplicitIosConfig: true,
  });
  const server = createMobileUseServer(multiService);
  const client = new Client({ name: "multi-platform-interleaved-input", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await multiService.stop();
    await iosHttp.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const listed = payload(await client.callTool({ name: "mobile_list_devices", arguments: {} }));
  const devices = listed.devices;
  assert.ok(Array.isArray(devices));
  const androidDevice = devices.find((device) => isRecord(device) && device.platform === "android");
  const iosDevice = devices.find((device) => isRecord(device) && device.platform === "ios");
  assert.ok(isRecord(androidDevice) && typeof androidDevice.endpointId === "string");
  assert.ok(isRecord(iosDevice) && typeof iosDevice.endpointId === "string");

  const tokenA = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: androidDevice.endpointId },
  })).targetToken;
  const tokenI = payload(await client.callTool({
    name: "mobile_select_device",
    arguments: { endpointId: iosDevice.endpointId },
  })).targetToken;
  assert.equal(typeof tokenA, "string");
  assert.equal(typeof tokenI, "string");
  assert.notEqual(tokenA, tokenI);

  const observe = async (targetToken: string) => {
    const res = await client.callTool({
      name: "mobile_observe",
      arguments: { targetToken, includeScreenshot: false },
    });
    assert.equal(res.isError, undefined);
    const body = payload(res).observation;
    assert.ok(isRecord(body));
    assert.equal(typeof body.observationId, "string");
    assert.ok(Array.isArray(body.elements));
    return body as { observationId: string; targetToken: string; elements: Array<Record<string, unknown>> };
  };

  const obsA1 = await observe(tokenA as string);
  const obsI1 = await observe(tokenI as string);
  const androidButton = obsA1.elements.find((element) => element.resourceId === "example.poc:id/demo");
  const iosButton = obsI1.elements.find((element) => element.resourceId === "button");
  assert.ok(androidButton && typeof androidButton.ref === "string");
  assert.ok(iosButton && typeof iosButton.ref === "string");

  const countWdaActions = () => iosHttp.calls.filter((call) => call.path.endsWith("/actions")).length;
  const countWdaValues = () => iosHttp.calls.filter((call) => call.path.endsWith("/value")).length;
  const errorCode = (res: Awaited<ReturnType<Client["callTool"]>>) =>
    (payload(res).error as { code?: string } | undefined)?.code;

  // 1. Tap on Android; verify ADB routing, refreshed Android observation, and untouched iOS fixture/observation
  const androidTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenA,
      action: { kind: "tap", observationId: obsA1.observationId, target: { elementRef: androidButton.ref } },
    },
  });
  assert.equal(androidTap.isError, undefined);
  const afterAndroidTap = payload(androidTap).after;
  assert.ok(isRecord(afterAndroidTap) && typeof afterAndroidTap.observationId === "string");
  assert.equal(afterAndroidTap.targetToken, tokenA);
  assert.notEqual(afterAndroidTap.observationId, obsA1.observationId);
  assert.equal(adb.inputs.length, 1);
  assert.deepEqual(adb.inputs[0]?.args, ["-t", "7", "shell", "input", "tap", "24", "18"]);
  assert.equal(countWdaActions(), 0);
  assert.equal(countWdaValues(), 0);

  // 2. Tap on iOS using obsI1 captured before the Android tap; verify WDA routing and untouched Android state
  const iosTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenI,
      action: { kind: "tap", observationId: obsI1.observationId, target: { elementRef: iosButton.ref } },
    },
  });
  assert.equal(iosTap.isError, undefined);
  const afterIosTap = payload(iosTap).after;
  assert.ok(isRecord(afterIosTap) && typeof afterIosTap.observationId === "string");
  assert.equal(afterIosTap.platform, "ios");
  assert.equal(afterIosTap.targetToken, tokenI);
  assert.notEqual(afterIosTap.observationId, obsI1.observationId);
  assert.equal(countWdaActions(), 1);
  assert.equal(adb.inputs.length, 1);

  // 3. Interleave native Unicode text input on iOS (no helper prep) using its refreshed observation
  const iosType1 = await client.callTool({
    name: "mobile_input_text",
    arguments: {
      targetToken: tokenI,
      action: { kind: "type_text", observationId: afterIosTap.observationId, text: "café🙂" },
    },
  });
  assert.equal(iosType1.isError, undefined);
  const afterIosType1 = payload(iosType1).after;
  assert.ok(isRecord(afterIosType1) && typeof afterIosType1.observationId === "string");
  assert.notEqual(afterIosType1.observationId, afterIosTap.observationId);
  assert.equal(iosHttp.state.value, "safecafé🙂");
  assert.equal(countWdaValues(), 1);
  assert.equal(adb.inputs.length, 1);

  // 4. Interleave ASCII text input on Android using afterAndroidTap captured before both iOS actions
  const androidType = await client.callTool({
    name: "mobile_input_text",
    arguments: {
      targetToken: tokenA,
      action: { kind: "type_text", observationId: afterAndroidTap.observationId, text: "hello-1" },
    },
  });
  assert.equal(androidType.isError, undefined);
  const afterAndroidType = payload(androidType).after;
  assert.ok(isRecord(afterAndroidType) && typeof afterAndroidType.observationId === "string");
  assert.notEqual(afterAndroidType.observationId, afterAndroidTap.observationId);
  assert.equal(adb.inputs.length, 2);
  assert.deepEqual(adb.inputs[1]?.args, ["-t", "7", "shell", "input", "text", "hello-1"]);
  assert.equal(iosHttp.state.value, "safecafé🙂");
  assert.equal(countWdaValues(), 1);

  // 5. Cross-token observation misuse on Android fails with STALE_OBSERVATION and consumes only Android's snapshot
  const crossTokenTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenA,
      action: { kind: "tap", observationId: afterIosType1.observationId, target: { elementRef: androidButton.ref } },
    },
  });
  assert.equal(crossTokenTap.isError, true);
  assert.equal(errorCode(crossTokenTap), "STALE_OBSERVATION");

  // Android's previous observation was consumed by the failed attempt
  const consumedAndroidObs = await client.callTool({
    name: "mobile_input_text",
    arguments: {
      targetToken: tokenA,
      action: { kind: "type_text", observationId: afterAndroidType.observationId, text: "stale" },
    },
  });
  assert.equal(consumedAndroidObs.isError, true);
  assert.equal(errorCode(consumedAndroidObs), "STALE_OBSERVATION");

  // iOS's observation remains intact and usable despite Android's failed attempts
  const iosType2 = await client.callTool({
    name: "mobile_input_text",
    arguments: {
      targetToken: tokenI,
      action: { kind: "type_text", observationId: afterIosType1.observationId, text: " ok" },
    },
  });
  assert.equal(iosType2.isError, undefined);
  const afterIosType2 = payload(iosType2).after;
  assert.ok(isRecord(afterIosType2) && typeof afterIosType2.observationId === "string");
  assert.equal(iosHttp.state.value, "safecafé🙂 ok");
  assert.equal(countWdaValues(), 2);

  // 6. Platform-specific helper gates stay isolated: Android blocks unprepared Unicode & supports gesture prepare,
  // while iOS rejects prepare with UNSUPPORTED_OPERATION and runs native double_tap without losing its observation
  const obsA2 = await observe(tokenA as string);
  const androidUnicodeUnprepared = await client.callTool({
    name: "mobile_input_text",
    arguments: {
      targetToken: tokenA,
      action: { kind: "type_text", observationId: obsA2.observationId, text: "café" },
    },
  });
  assert.equal(androidUnicodeUnprepared.isError, true);
  assert.equal(errorCode(androidUnicodeUnprepared), "TEXT_HELPER_NOT_PREPARED");

  const iosPrepareText = await client.callTool({
    name: "mobile_input_text",
    arguments: { targetToken: tokenI, action: { kind: "prepare" } },
  });
  assert.equal(iosPrepareText.isError, true);
  assert.equal(errorCode(iosPrepareText), "UNSUPPORTED_OPERATION");

  const iosPrepareTap = await client.callTool({
    name: "mobile_tap",
    arguments: { targetToken: tokenI, action: { kind: "prepare" } },
  });
  assert.equal(iosPrepareTap.isError, true);
  assert.equal(errorCode(iosPrepareTap), "UNSUPPORTED_OPERATION");

  const androidPrepareTap = await client.callTool({
    name: "mobile_tap",
    arguments: { targetToken: tokenA, action: { kind: "prepare" } },
  });
  assert.equal(androidPrepareTap.isError, undefined);
  assert.equal(payload(androidPrepareTap).status, "prepared");

  // iOS observation afterIosType2 is still valid after Android prepare and iOS rejected prepares
  const iosDoubleTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenI,
      action: {
        kind: "double_tap",
        observationId: afterIosType2.observationId,
        target: { elementRef: iosButton.ref },
        delayMs: 40,
      },
    },
  });
  assert.equal(iosDoubleTap.isError, undefined);
  const afterIosDoubleTap = payload(iosDoubleTap).after;
  assert.ok(isRecord(afterIosDoubleTap) && typeof afterIosDoubleTap.observationId === "string");
  assert.equal(countWdaActions(), 2);

  // Android prepared double_tap works cleanly while leaving iOS's latest observation intact
  const obsA3 = await observe(tokenA as string);
  const androidDoubleTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenA,
      action: {
        kind: "double_tap",
        observationId: obsA3.observationId,
        target: { elementRef: androidButton.ref },
        delayMs: 50,
      },
    },
  });
  assert.equal(androidDoubleTap.isError, undefined);
  assert.deepEqual(payload(androidDoubleTap).gestureTiming, { requestedDelayMs: 50, actualGapMs: 50 });

  // iOS's afterIosDoubleTap is still valid; reusing old afterIosType2 afterwards fails with STALE_OBSERVATION
  const iosFinalTap = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenI,
      action: { kind: "tap", observationId: afterIosDoubleTap.observationId, target: { elementRef: iosButton.ref } },
    },
  });
  assert.equal(iosFinalTap.isError, undefined);
  assert.equal(countWdaActions(), 3);

  const staleIosReuse = await client.callTool({
    name: "mobile_tap",
    arguments: {
      targetToken: tokenI,
      action: { kind: "tap", observationId: afterIosType2.observationId, target: { elementRef: iosButton.ref } },
    },
  });
  assert.equal(staleIosReuse.isError, true);
  assert.equal(errorCode(staleIosReuse), "STALE_OBSERVATION");
});
