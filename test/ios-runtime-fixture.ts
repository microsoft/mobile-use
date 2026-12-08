import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MobileUseError } from "../src/errors.js";
import type { IosRuntime, IosRuntimeStatus } from "../src/ios/runtime.js";
import { IosMobileUseService } from "../src/ios/device-session.js";
import { ManagedIosRuntime } from "../src/ios/runtime.js";
import { runtimeFailure, type OwnedProcess, type RuntimeCommands } from "../src/ios/runtime-process.js";
import { usbFailure, type UsbBackend } from "../src/ios/usb.js";
import { createIosFixture } from "./ios-fixture.js";

export const IOS_UDID = "00008110-0000000000000001";
export const IOS_OTHER_UDID = "00008110-0000000000000002";
export const IOS_ENDPOINT = `ios:usb:${IOS_UDID}`;

export async function waitRuntimeState(runtime: IosRuntime, state: IosRuntimeStatus["state"]): Promise<IosRuntimeStatus> {
  for (let i = 0; i < 400; i++) {
    const status = runtime.status();
    if (status.state === state) return status;
    if (status.error && ["failed", "cleanup-failed"].includes(status.state)) {
      throw new MobileUseError(status.error.code, status.error.message, status.error.remediation,
        status.error.retryable, status.error.actionMayHaveRun);
    }
    await delay(5);
  }
  throw new Error(`Fixture runtime did not reach ${state}.`);
}

export async function runtimeFixture(t: TestContext, options: { directory?: string; ipa?: boolean; tunnelPort?: number } = {}) {
  const http = await createIosFixture();
  const directory = options.directory ?? await mkdtemp(join(tmpdir(), "mobile-use-runtime-"));
  const ipaPath = join(directory, "signed.ipa");
  if (options.ipa) await writeFile(ipaPath, "fixture-user-validated-signed-package");
  const calls: Array<{ kind: "run" | "start"; args: string[]; signal: AbortSignal | undefined; logPath?: string; environment?: NodeJS.ProcessEnv }> = [];
  const usedLogPaths = new Set<string>();
  const events: string[] = [];
  const state = {
    connected: true, running: false, leaveRunnerRunning: false, closeRunnerWithTunnel: false, failImage: false, failInstall: false,
    failUninstall: false, failAppsList: false,
    failTunnelStop: false, badInfo: false, productVersion: "18.5",
    imageAutoNoMount: false, imageMounted: false, imageListOutput: undefined as string | undefined,
    installedAppsOutput: "example.demo Demo\nexample.target-app Target App\nexample.runner.xctrunner Runner\n" as string,
    installHook: undefined as (() => Promise<void>) | undefined,
    imageHook: undefined as (() => Promise<void>) | undefined,
    listHook: undefined as (() => Promise<void>) | undefined,
  };
  const exits = new Map<string, () => void>();
  const usb: UsbBackend = {
    async readBuid() { return "fixture-host-buid"; },
    async readPairRecord(udid) { assert.equal(udid, IOS_UDID); return Buffer.from("fixture-pair-record"); },
    async list() {
      await state.listHook?.();
      return [
        ...(state.connected ? [{ udid: IOS_UDID, deviceId: 1 }] : []),
        { udid: IOS_OTHER_UDID, deviceId: 2 },
      ];
    },
    async connect(udid, _port, signal) {
      assert.equal(udid, IOS_UDID);
      if (!state.connected) throw usbFailure("DEVICE_NOT_FOUND");
      if (!state.running) throw usbFailure("WDA_UNAVAILABLE");
      return new Promise((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(http.url).port), ...(signal ? { signal } : {}) });
        socket.once("error", reject);
        socket.once("connect", () => resolve(socket));
      });
    },
  };
  const commands: RuntimeCommands = {
    async run(_file, args, _timeout, signal, _mutating, logPath, environment, output) {
      if (logPath) {
        assert.equal(usedLogPaths.has(logPath), false, `log file must not be reused (wx semantics): ${logPath}`);
        usedLogPaths.add(logPath);
      }
      calls.push({ kind: "run", args, signal, ...(logPath ? { logPath } : {}), ...(environment ? { environment } : {}) });
      if (args[0] === "version") return JSON.stringify({ version: "v1.3.2" });
      assert.deepEqual(args.slice(0, 2), ["--udid", IOS_UDID]);
      if (args.includes("info")) return state.badInfo ? "broken JSON" :
        JSON.stringify({ UniqueDeviceID: IOS_UDID, ProductVersion: state.productVersion });
      if (args.includes("image") && args.includes("list")) {
        assert.equal(output, "stderr");
        return state.imageListOutput ?? JSON.stringify(state.imageMounted
          ? { level: "INFO", msg: "image signature", signature: "aabbccdd" }
          : { level: "INFO", msg: "none" });
      }
      if (args.includes("image")) {
        events.push("image");
        await state.imageHook?.();
        if (state.failImage) throw runtimeFailure("IOS_RUNTIME_FAILED", true);
        state.imageMounted = !state.imageAutoNoMount;
      }
      if (args.includes("apps")) {
        events.push("apps");
        if (state.failAppsList) throw runtimeFailure("IOS_RUNTIME_FAILED", false);
        return state.installedAppsOutput;
      }
      if (args.includes("install")) {
        events.push("install");
        await state.installHook?.();
        if (state.failInstall) throw runtimeFailure("IOS_RUNTIME_FAILED", true);
      }
      if (args.includes("uninstall")) {
        const uninstallIdx = args.indexOf("uninstall");
        const bundleId = uninstallIdx >= 0 ? args[uninstallIdx + 1] : undefined;
        assert.equal(args.includes("--bundleid"), false, "go-ios uninstall expects a positional bundleId");
        assert.equal(args.length, uninstallIdx + 2, "go-ios uninstall takes one positional bundleId argument");
        assert.notEqual(bundleId, "example.runner.xctrunner", "retention policy never uninstalls the WDA Runner");
        events.push("uninstall");
        if (state.failUninstall) throw runtimeFailure("IOS_RUNTIME_FAILED", true);
      }
      return "";
    },
    async start(_file, args, _logPath, environment) {
      calls.push({ kind: "start", args, signal: undefined, ...(environment ? { environment } : {}) });
      assert.deepEqual(args.slice(0, 2), ["--udid", IOS_UDID]);
      const name = args.includes("runwda") ? "wda" : "tunnel";
      events.push(`start-${name}`);
      if (name === "wda") state.running = true;
      let stopped = false;
      const exited = new Promise<void>((resolve) => exits.set(name, resolve));
      const owned: OwnedProcess = {
        exited,
        assertRunning() { if (stopped) throw runtimeFailure("IOS_RUNTIME_FAILED"); },
        async stop() {
          stopped = true;
          events.push(`stop-${name}`);
          if (name === "wda" && !state.leaveRunnerRunning && !state.closeRunnerWithTunnel) state.running = false;
          if (name === "tunnel" && state.closeRunnerWithTunnel) state.running = false;
          exits.get(name)?.();
          if (name === "tunnel" && state.failTunnelStop) throw runtimeFailure("IOS_RUNTIME_CLEANUP_FAILED");
        },
      };
      return owned;
    },
  };
  const runtime = new ManagedIosRuntime({
    executable: "fixture-go-ios", bundleId: "example.runner.xctrunner", stateDirectory: directory,
    ...(options.ipa ? { ipaPath } : {}), devicePort: 8100, tunnelPort: options.tunnelPort ?? 0,
  }, usb, commands, { platform: "win32", tunnelCheck: async () => {}, readinessTimeoutMs: 1000, pollMs: 5, stopTimeoutMs: 25 });
  const service = new IosMobileUseService(undefined, Date.now, runtime);
  let expectedCleanupFailure = false;
  t.after(async () => {
    try { await service.stop(); }
    catch (error) { if (!expectedCleanupFailure) throw error; }
    finally {
      await http.close();
      if (!options.directory) await rm(directory, { recursive: true, force: true });
    }
  });
  const start = async () => {
    await runtime.control({ kind: "start", endpointId: IOS_ENDPOINT, installRunner: options.ipa ?? false });
    return waitRuntimeState(runtime, "awaiting-developer-trust");
  };
  const ready = async () => {
    const started = await start();
    assert.ok(started.runtimeToken);
    await runtime.control({ kind: "confirm_trust", runtimeToken: started.runtimeToken });
    return waitRuntimeState(runtime, "ready");
  };
  return {
    runtime, service, http, calls, events, state, directory, start, ready,
    crash(name: string) { exits.get(name)?.(); },
    allowCleanupFailure() { expectedCleanupFailure = true; },
  };
}
