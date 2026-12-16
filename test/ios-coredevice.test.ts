import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkCancelled, MobileUseError } from "../src/errors.js";
import {
  COREDEVICE_BRIDGE_SOURCE_SHA256,
  COREDEVICE_BRIDGE_SWIFT_SOURCE,
} from "../src/ios/coredevice-bridge-source.js";
import {
  isNativeUsbHidIosVersion,
  isSupportedCoreDeviceIosVersion,
  parseXcodeVersion,
  readCoreDeviceConfig,
  type BridgeRecordingState,
  type CoreDeviceBridge,
  type CoreDeviceBridgeRecording,
  type CoreDeviceContext,
  type CoreDeviceHostInfo,
  type CoreDeviceInputMeta,
  type CoreDeviceRawDevice,
} from "../src/ios/coredevice-bridge.js";
import { CoreDeviceIosService } from "../src/ios/coredevice-service.js";
import { mp4, png } from "./helpers.js";

class SmokeCoreDeviceBridge implements CoreDeviceBridge {
  onLost?: (udid?: string) => void;
  xcodeVersion = "27.0";
  xcodeMajor = 27;
  stateDir: string;
  readonly calls: Array<{ op: string; meta?: CoreDeviceInputMeta }> = [];
  readonly devices = new Map<string, CoreDeviceRawDevice>();
  locked = false;
  bundleId = "example.demo";
  pid = 412;
  editorValue = "hello";
  private readonly recordings = new Map<string, { udid: string; stagingPath: string; state: BridgeRecordingState }>();

  constructor(stateDir: string, initialDevices: CoreDeviceRawDevice[]) {
    this.stateDir = stateDir;
    for (const dev of initialDevices) {
      this.devices.set(dev.udid, dev);
    }
  }

  async hostInfo(signal?: AbortSignal): Promise<CoreDeviceHostInfo> {
    checkCancelled(signal);
    return {
      xcodeVersion: this.xcodeVersion,
      xcodeMajor: this.xcodeMajor,
      bridgePath: "/tmp/ios-usb-bridge",
    };
  }

  async stateDirectory(signal?: AbortSignal): Promise<string> {
    checkCancelled(signal);
    return this.stateDir;
  }

  async listDevices(signal?: AbortSignal): Promise<CoreDeviceRawDevice[]> {
    checkCancelled(signal);
    return [...this.devices.values()];
  }

  async readContext(udid: string, _deviceName?: string, signal?: AbortSignal): Promise<CoreDeviceContext> {
    checkCancelled(signal);
    if (!this.devices.has(udid)) {
      throw new MobileUseError("TRANSPORT_LOST", "Disconnected", "Reconnect USB.");
    }
    return {
      locked: this.locked,
      display: { width: 80, height: 160, scale: 2, rotation: 0 },
      app: { bundleId: this.bundleId, pid: this.pid },
    };
  }

  async readHierarchy(udid: string, signal?: AbortSignal): Promise<unknown> {
    checkCancelled(signal);
    if (!this.devices.has(udid)) {
      throw new MobileUseError("TRANSPORT_LOST", "Disconnected", "Reconnect USB.");
    }
    return {
      role: "AXApplication",
      identifier: this.bundleId,
      label: "Demo",
      enabled: true,
      visible: true,
      frame: { x: 0, y: 0, width: 40, height: 80 },
      children: [
        {
          role: "AXButton",
          identifier: "continue-btn",
          label: "Continue",
          enabled: true,
          visible: true,
          frame: { x: 5, y: 5, width: 10, height: 10 },
        },
        {
          role: "AXTextField",
          identifier: "notes-input",
          label: "Notes",
          value: this.editorValue,
          enabled: true,
          visible: true,
          focused: true,
          frame: { x: 5, y: 25, width: 20, height: 10 },
        },
      ],
    };
  }

  async captureScreenshot(_udid: string, _deviceName?: string, signal?: AbortSignal) {
    checkCancelled(signal);
    return { png: png(80, 160, 8), width: 80, height: 160 };
  }

  async tap(_udid: string, _normX: number, _normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "tap", ...(meta ? { meta } : {}) });
  }

  async doubleTap(_udid: string, _normX: number, _normY: number, delayMs: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "doubleTap", ...(meta ? { meta } : {}) });
    return delayMs;
  }

  async longPress(_udid: string, _normX: number, _normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "longPress", ...(meta ? { meta } : {}) });
  }

  async swipe(_udid: string, _fx: number, _fy: number, _tx: number, _ty: number, _ms: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "swipe", ...(meta ? { meta } : {}) });
  }

  async home(_udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "home", ...(meta ? { meta } : {}) });
    this.bundleId = "com.apple.springboard";
    this.pid = 60;
  }

  async enter(_udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "enter", ...(meta ? { meta } : {}) });
  }

  async typeText(_udid: string, text: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "typeText", ...(meta ? { meta } : {}) });
    this.editorValue += text;
  }

  async wake(_udid: string, _dismissSwipe: boolean, signal?: AbortSignal, meta?: CoreDeviceInputMeta) {
    checkCancelled(signal);
    this.calls.push({ op: "wake", ...(meta ? { meta } : {}) });
    this.locked = false;
  }

  async listApps(_udid: string, signal?: AbortSignal): Promise<string[]> {
    checkCancelled(signal);
    return ["com.apple.Preferences", "example.demo"];
  }

  async launchApp(_udid: string, bundleId: string, signal?: AbortSignal) {
    checkCancelled(signal);
    this.bundleId = bundleId;
    this.pid = 777;
  }

  async terminateApp(_udid: string, _pid: number, signal?: AbortSignal) {
    checkCancelled(signal);
    this.bundleId = "com.apple.springboard";
    this.pid = 60;
  }

  async installApp(_udid: string, _ipaPath: string, signal?: AbortSignal) {
    checkCancelled(signal);
  }

  async uninstallApp(_udid: string, _bundleId: string, signal?: AbortSignal) {
    checkCancelled(signal);
  }

  async recordingCapabilities(_udid: string, _deviceName?: string, signal?: AbortSignal) {
    checkCancelled(signal);
  }

  async recordingStart(params: { udid: string; recordingId: string; stagingPath: string }, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording> {
    checkCancelled(signal);
    await writeFile(params.stagingPath, mp4());
    this.recordings.set(params.recordingId, { udid: params.udid, stagingPath: params.stagingPath, state: "recording" });
    return { recordingId: params.recordingId, udid: params.udid, stagingPath: params.stagingPath, state: "recording" };
  }

  async recordingStatus(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording> {
    checkCancelled(signal);
    const rec = this.recordings.get(recordingId);
    return {
      recordingId,
      udid: rec?.udid ?? "",
      stagingPath: rec?.stagingPath ?? "",
      state: rec?.state ?? "completed-unsaved",
    };
  }

  async recordingStop(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording> {
    checkCancelled(signal);
    const rec = this.recordings.get(recordingId);
    if (rec) {
      await writeFile(rec.stagingPath, mp4());
      rec.state = "completed-unsaved";
    }
    return {
      recordingId,
      udid: rec?.udid ?? "",
      stagingPath: rec?.stagingPath ?? "",
      state: "completed-unsaved",
    };
  }

  async close(): Promise<void> {}
}

test("CoreDevice supports both iOS 27+ UniversalHID and iOS 18+ Bluetooth HID compatibility", async () => {
  assert.deepEqual(parseXcodeVersion("Xcode 27.0\nBuild version 27A100\n"), { version: "27.0", major: 27, minor: 0 });
  assert.deepEqual(parseXcodeVersion("Xcode 16.2\nBuild version 16C5032a\n"), { version: "16.2", major: 16, minor: 2 });
  assert.equal(isSupportedCoreDeviceIosVersion("18.0"), true);
  assert.equal(isSupportedCoreDeviceIosVersion("27.0"), true);
  assert.equal(isSupportedCoreDeviceIosVersion("17.6"), false);
  assert.equal(isNativeUsbHidIosVersion("27.0"), true);
  assert.equal(isNativeUsbHidIosVersion("18.4"), false);
  assert.match(COREDEVICE_BRIDGE_SOURCE_SHA256, /^[0-9a-f]{64}$/);
  assert.ok(COREDEVICE_BRIDGE_SWIFT_SOURCE.includes("BluetoothHidController"));
  assert.ok(COREDEVICE_BRIDGE_SWIFT_SOURCE.includes("UniversalHID"));

  const cfg = readCoreDeviceConfig({ MOBILE_USE_IOS_BT_ADDRESS: "AA:BB:CC:DD:EE:FF" }, "darwin", "/Users/dev");
  assert.equal(cfg.bluetoothAddress, "AA:BB:CC:DD:EE:FF");

  const tempDir = await mkdtemp(path.join(tmpdir(), "mobile-use-coredevice-"));
  try {
    const bridge = new SmokeCoreDeviceBridge(tempDir, [
      {
        udid: "00008140-IOS27",
        coreDeviceId: "cd-27",
        name: "Dev iPhone 27",
        model: "iPhone19,1",
        iosVersion: "27.0",
        transport: "wired",
        pairingState: "paired",
        tunnelState: "connected",
        developerMode: "enabled",
        ddiServicesAvailable: true,
        btPaired: false,
      },
      {
        udid: "00008130-IOS18",
        coreDeviceId: "cd-18",
        name: "Dev iPhone 18",
        model: "iPhone16,2",
        iosVersion: "18.4",
        transport: "wired",
        pairingState: "paired",
        tunnelState: "connected",
        developerMode: "enabled",
        ddiServicesAvailable: true,
        btPaired: true,
      },
      {
        udid: "00008130-IOS18-UNPAIRED",
        coreDeviceId: "cd-18-no-bt",
        name: "Unpaired iPhone 18",
        model: "iPhone16,1",
        iosVersion: "18.2",
        transport: "wired",
        pairingState: "paired",
        tunnelState: "connected",
        developerMode: "enabled",
        ddiServicesAvailable: true,
        btPaired: false,
      },
    ]);

    const service = new CoreDeviceIosService(bridge, Date.now);

    const devices = await service.listDevices();
    assert.equal(devices.find((d) => d.endpointId === "ios:usb:00008140-IOS27")?.selectable, true);
    assert.equal(devices.find((d) => d.endpointId === "ios:usb:00008130-IOS18")?.selectable, true);
    assert.equal(devices.find((d) => d.endpointId === "ios:usb:00008130-IOS18-UNPAIRED")?.selectable, false);

    // Select & drive iOS 18.4 device under Xcode 16.2 compatibility
    bridge.xcodeVersion = "16.2";
    bridge.xcodeMajor = 16;
    const selected18 = await service.selectDevice("ios:usb:00008130-IOS18");
    const obs18 = await service.observe(selected18.targetToken);
    const btn = obs18.observation.elements.find((e) => e.text === "Continue");
    assert.ok(btn);

    const tapRes = await service.act(selected18.targetToken, obs18.observation.observationId, {
      kind: "tap",
      target: { elementRef: btn.ref },
    });
    assert.equal(tapRes.dispatchStatus, "dispatched");
    assert.deepEqual(bridge.calls.at(-1), {
      op: "tap",
      meta: { iosVersion: "18.4", deviceName: "Dev iPhone 18" },
    });

    const outMp4 = path.join(tempDir, "clip.mp4");
    const started = await service.screenRecording(selected18.targetToken, { kind: "start", filePath: outMp4 });
    assert.ok("recordingId" in started);
    const stopped = await service.screenRecording(selected18.targetToken, {
      kind: "stop",
      recordingId: started.recordingId,
    });
    assert.ok("status" in stopped && stopped.status === "saved");

    await service.stop();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
