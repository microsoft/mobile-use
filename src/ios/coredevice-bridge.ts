import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { checkCancelled, isRecord, MobileUseError, type ErrorCode } from "../errors.js";
import { COREDEVICE_BRIDGE_SOURCE_SHA256, COREDEVICE_BRIDGE_SWIFT_SOURCE } from "./coredevice-bridge-source.js";

export const MIN_COREDEVICE_XCODE_MAJOR = 16;
export const NATIVE_UHID_XCODE_MAJOR = 27;
export const MIN_COREDEVICE_IOS_MAJOR = 18;
export const NATIVE_UHID_IOS_MAJOR = 27;
const MAX_NDJSON_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;
const INSTALL_BRIDGE_TIMEOUT_MS = 120_000;

export interface CoreDeviceHostInfo {
  xcodeVersion: string;
  xcodeMajor?: number;
  bridgePath: string;
}

export interface CoreDeviceRawDevice {
  udid: string;
  coreDeviceId: string;
  name: string;
  model: string;
  iosVersion: string;
  transport: string;
  pairingState: string;
  tunnelState: string;
  developerMode: string;
  ddiServicesAvailable: boolean;
  btPaired?: boolean;
}

export interface CoreDeviceInputMeta {
  iosVersion?: string;
  deviceName?: string;
}

export interface CoreDeviceDisplay {
  width: number;
  height: number;
  scale: number;
  rotation: number;
}

export interface CoreDeviceContext {
  locked: boolean;
  display: CoreDeviceDisplay;
  app: { bundleId: string; pid: number };
}

export type BridgeRecordingState = "starting" | "recording" | "completed-unsaved" | "stopped-failed";

export interface CoreDeviceBridgeRecording {
  recordingId: string;
  udid: string;
  state: BridgeRecordingState;
  stagingPath: string;
  timeLimitSeconds?: number;
  error?: string;
}

export interface CoreDeviceBridge {
  onLost?: (udid?: string) => void;
  hostInfo(signal?: AbortSignal): Promise<CoreDeviceHostInfo>;
  stateDirectory(signal?: AbortSignal): Promise<string>;
  listDevices(signal?: AbortSignal): Promise<CoreDeviceRawDevice[]>;
  readContext(udid: string, deviceName?: string, signal?: AbortSignal): Promise<CoreDeviceContext>;
  readHierarchy(udid: string, signal?: AbortSignal): Promise<unknown>;
  captureScreenshot(udid: string, deviceName?: string, signal?: AbortSignal): Promise<{ png: Buffer; width: number; height: number }>;
  tap(udid: string, normX: number, normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  doubleTap(udid: string, normX: number, normY: number, delayMs: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<number>;
  longPress(udid: string, normX: number, normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  swipe(
    udid: string,
    fromNormX: number,
    fromNormY: number,
    toNormX: number,
    toNormY: number,
    durationMs: number,
    signal?: AbortSignal,
    meta?: CoreDeviceInputMeta,
  ): Promise<void>;
  home(udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  enter(udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  typeText(udid: string, text: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  wake(udid: string, dismissSwipe: boolean, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void>;
  listApps(udid: string, signal?: AbortSignal): Promise<string[]>;
  launchApp(udid: string, bundleId: string, signal?: AbortSignal): Promise<void>;
  terminateApp(udid: string, pid: number, signal?: AbortSignal): Promise<void>;
  installApp(udid: string, ipaPath: string, signal?: AbortSignal): Promise<void>;
  uninstallApp(udid: string, bundleId: string, signal?: AbortSignal): Promise<void>;
  recordingCapabilities(udid: string, deviceName?: string, signal?: AbortSignal): Promise<void>;
  recordingStart(
    params: {
      udid: string;
      recordingId: string;
      stagingPath: string;
      deviceName?: string;
      timeLimitSeconds?: number;
    },
    signal?: AbortSignal,
  ): Promise<CoreDeviceBridgeRecording>;
  recordingStatus(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording>;
  recordingStop(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording>;
  close(): Promise<void>;
}

export interface CoreDeviceConfig {
  stateDirectory: string;
  bridgePath?: string;
  bluetoothAddress?: string;
}

export function parseMajorMinorVersion(raw: string): { major: number; minor: number } | null {
  const match = /^(\d+)(?:\.(\d+))?(?:\.\d+)*$/.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return { major, minor };
}

export function isSupportedCoreDeviceIosVersion(iosVersion: string): boolean {
  const parsed = parseMajorMinorVersion(iosVersion);
  return parsed !== null && parsed.major >= MIN_COREDEVICE_IOS_MAJOR;
}

export function isNativeUsbHidIosVersion(iosVersion: string): boolean {
  const parsed = parseMajorMinorVersion(iosVersion);
  return parsed !== null && parsed.major >= NATIVE_UHID_IOS_MAJOR;
}

export function parseXcodeVersion(output: string): { version: string; major: number; minor: number } | null {
  const match = /^Xcode\s+(\d+(?:\.\d+)*)\b/m.exec(output);
  if (!match?.[1]) return null;
  const parsed = parseMajorMinorVersion(match[1]);
  if (!parsed) return null;
  return { version: match[1], major: parsed.major, minor: parsed.minor };
}

function validDarwinLocalPath(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (!value.startsWith("/") || value.startsWith("//") || value === "/") return false;
  const parts = value.slice(1).split("/");
  if (!parts.every((part) => part.length > 0 && part !== "." && part !== "..")) return false;
  return parts[0] !== "dev" && parts[0] !== "proc" && parts[0] !== "sys";
}

function validBluetoothAddress(value: string): boolean {
  return /^[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}$/.test(value.trim());
}

export function coreDeviceFailure(code: ErrorCode, detail?: string, actionMayHaveRun = false): MobileUseError {
  switch (code) {
    case "UNSUPPORTED_HOST":
      return new MobileUseError(
        code,
        detail ?? "Signing-free CoreDevice iOS 18+ mode is supported only on macOS hosts with Xcode 16+ (Xcode 27+ for pure-USB iOS 27+ UniversalHID).",
        "Run on macOS with Xcode 16+ installed, or use MOBILE_USE_IOS_RUNTIME=managed or MOBILE_USE_IOS_RUNTIME=external.",
      );
    case "IOS_RUNTIME_CONFIG_INVALID":
      return new MobileUseError(
        code,
        detail ?? "Signing-free CoreDevice configuration is invalid.",
        "Ensure Xcode 16+ is installed and selected via xcode-select, and ensure optional MOBILE_USE_IOS_BRIDGE_PATH, MOBILE_USE_IOS_STATE_DIR, and MOBILE_USE_IOS_BT_ADDRESS are valid.",
      );
    case "DEVICE_UNSUPPORTED":
      return new MobileUseError(
        code,
        detail ?? "Signing-free CoreDevice mode requires a physical USB iPhone or iPad running iOS/iPadOS 18.0+ with Xcode 16+.",
        "Connect a physical USB iOS 18.0+ device on macOS with Xcode 16+ (Xcode 27+ for iOS 27+ USB UniversalHID, or Bluetooth HID paired for iOS 18–26), or use MOBILE_USE_IOS_RUNTIME=managed for iOS 17.",
      );
    case "DEVICE_UNAUTHORIZED":
      return new MobileUseError(
        code,
        detail ?? "The USB iOS device is not paired and trusted with this Mac.",
        "Unlock the iPhone, connect it via USB, tap Trust This Computer on the device, and retry.",
      );
    case "IOS_RUNTIME_NOT_READY":
      return new MobileUseError(
        code,
        detail ?? "Xcode 27 Developer Disk Image (DDI) services are not mounted or Developer Mode is disabled on the iOS 27+ device.",
        "Enable Developer Mode on the iPhone (Settings > Privacy & Security > Developer Mode), unlock the device while connected to Xcode 27+, and retry.",
      );
    case "DEVICE_NOT_FOUND":
      return new MobileUseError(
        code,
        detail ?? "The requested USB iOS device is not connected.",
        "Connect the physical iOS 27+ device via USB, run mobile_list_devices, and select an attached ios:usb:<UDID> endpoint.",
      );
    case "TRANSPORT_LOST":
      return new MobileUseError(
        code,
        detail ?? "The CoreDevice USB connection or local bridge daemon was lost.",
        "Verify the USB cable and device state, run mobile_list_devices, and re-select the device before continuing.",
        false,
        actionMayHaveRun,
      );
    default:
      return new MobileUseError(
        code,
        detail ?? "The CoreDevice iOS operation failed.",
        "Inspect the USB connection, Developer Mode, and unlocked device state before retrying.",
        false,
        actionMayHaveRun,
      );
  }
}

export function readCoreDeviceConfig(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): CoreDeviceConfig {
  if (platform !== "darwin") {
    throw coreDeviceFailure("UNSUPPORTED_HOST");
  }
  const rawBridgePath = environment.MOBILE_USE_IOS_BRIDGE_PATH;
  if (rawBridgePath !== undefined && !validDarwinLocalPath(rawBridgePath)) {
    throw coreDeviceFailure(
      "IOS_RUNTIME_CONFIG_INVALID",
      "MOBILE_USE_IOS_BRIDGE_PATH must be a clean absolute local path on macOS.",
    );
  }
  const rawStateDir = environment.MOBILE_USE_IOS_STATE_DIR;
  if (rawStateDir !== undefined && !validDarwinLocalPath(rawStateDir)) {
    throw coreDeviceFailure(
      "IOS_RUNTIME_CONFIG_INVALID",
      "MOBILE_USE_IOS_STATE_DIR must be a clean absolute local directory path on macOS.",
    );
  }
  const rawBtAddress = environment.MOBILE_USE_IOS_BT_ADDRESS;
  if (rawBtAddress !== undefined && !validBluetoothAddress(rawBtAddress)) {
    throw coreDeviceFailure(
      "IOS_RUNTIME_CONFIG_INVALID",
      "MOBILE_USE_IOS_BT_ADDRESS must be a 6-byte Bluetooth MAC address such as AA:BB:CC:DD:EE:FF.",
    );
  }
  const defaultStateDir = path.posix.join(homedir || "/tmp", "Library", "Caches", "mobile-use", "ios-bridge");
  const stateDirectory = rawStateDir ?? (validDarwinLocalPath(defaultStateDir) ? defaultStateDir : "/tmp/mobile-use-ios-bridge");
  return {
    stateDirectory,
    ...(rawBridgePath !== undefined ? { bridgePath: rawBridgePath } : {}),
    ...(rawBtAddress !== undefined ? { bluetoothAddress: rawBtAddress.trim() } : {}),
  };
}

export interface BridgeDaemonHandle {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exited: Promise<number | null>;
  kill(): void;
}

export interface CoreDeviceSystemOps {
  platform?: NodeJS.Platform;
  homedir?: string;
  runCommand(executable: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<string>;
  spawnDaemon(executable: string, args: readonly string[], extraEnv?: NodeJS.ProcessEnv): BridgeDaemonHandle;
  fileExists(targetPath: string): Promise<boolean>;
  ensureDir(dirPath: string): Promise<void>;
  writeText(filePath: string, content: string): Promise<void>;
  chmodExecutable(filePath: string): Promise<void>;
  atomicRename(fromPath: string, toPath: string): Promise<void>;
  removeForce(targetPath: string): Promise<void>;
}

const defaultSystemOps: CoreDeviceSystemOps = {
  runCommand(executable, args, timeoutMs, signal) {
    checkCancelled(signal);
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const child = spawn(executable, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 256 * 1024) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 256 * 1024) stderr += chunk;
      });
      const onAbort = () => {
        child.kill("SIGTERM");
        finish(() => reject(new MobileUseError("CANCELLED", "The operation was cancelled.", "Observe again before continuing.")));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(coreDeviceFailure("IOS_RUNTIME_FAILED", `Command timed out: ${executable}`)));
      }, timeoutMs);
      child.once("error", () => {
        finish(() => reject(coreDeviceFailure("IOS_RUNTIME_CONFIG_INVALID", `Required Xcode developer tool is unavailable: ${executable}`)));
      });
      child.once("close", (code) => {
        if (code === 0) {
          finish(() => resolve(stdout));
        } else {
          const summary = stderr.trim().split(/\r?\n/)[0] || `${executable} exited with status ${String(code)}`;
          finish(() => reject(coreDeviceFailure("IOS_RUNTIME_CONFIG_INVALID", summary)));
        }
      });
    });
  },
  spawnDaemon(executable, args, extraEnv) {
    const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(executable, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited,
      kill() {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
      },
    };
  },
  async fileExists(targetPath) {
    try {
      const info = await lstat(targetPath);
      return info.isFile();
    } catch {
      return false;
    }
  },
  async ensureDir(dirPath) {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
  },
  async writeText(filePath, content) {
    await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  },
  async chmodExecutable(filePath) {
    await chmod(filePath, 0o700);
  },
  async atomicRename(fromPath, toPath) {
    await rename(fromPath, toPath);
  },
  async removeForce(targetPath) {
    await rm(targetPath, { force: true });
  },
};

const knownBridgeCodes = new Set<ErrorCode>([
  "UNSUPPORTED_HOST",
  "INVALID_INPUT",
  "UNSUPPORTED_OPERATION",
  "DEVICE_NOT_FOUND",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_UNSUPPORTED",
  "TRANSPORT_LOST",
  "HIERARCHY_UNAVAILABLE",
  "DISPLAY_STATE_UNAVAILABLE",
  "CAPTURE_UNAVAILABLE",
  "APP_LIST_UNAVAILABLE",
  "APP_LAUNCH_FAILED",
  "APP_TERMINATE_FAILED",
  "APP_INSTALL_FAILED",
  "APP_UNINSTALL_FAILED",
  "RECORDING_CAPABILITIES_UNAVAILABLE",
  "RECORDING_FAILED",
  "RECORDING_NOT_FOUND",
  "RECORDING_STOP_FAILED",
  "IOS_RUNTIME_CONFIG_INVALID",
  "IOS_RUNTIME_NOT_READY",
  "IOS_RUNTIME_FAILED",
]);

function mapBridgeError(raw: unknown, actionMayHaveRun = false): MobileUseError {
  if (isRecord(raw) && typeof raw.code === "string" && typeof raw.message === "string") {
    const code = knownBridgeCodes.has(raw.code as ErrorCode) ? (raw.code as ErrorCode) : "IOS_RUNTIME_FAILED";
    return coreDeviceFailure(code, raw.message, actionMayHaveRun);
  }
  return coreDeviceFailure("IOS_RUNTIME_FAILED", undefined, actionMayHaveRun);
}

interface PendingRpc {
  resolve(value: Record<string, unknown>): void;
  reject(error: MobileUseError): void;
  cleanup(): void;
}

export class SwiftCoreDeviceBridge implements CoreDeviceBridge {
  onLost?: (udid?: string) => void;
  private readonly ops: CoreDeviceSystemOps;
  private cachedHost: CoreDeviceHostInfo | undefined;
  private compilePromise: Promise<CoreDeviceHostInfo> | undefined;
  private daemon: BridgeDaemonHandle | undefined;
  private daemonReadyPromise: Promise<BridgeDaemonHandle> | undefined;
  private readonly pending = new Map<string, PendingRpc>();
  private closing = false;

  constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    ops: Partial<CoreDeviceSystemOps> = {},
  ) {
    this.ops = { ...defaultSystemOps, ...ops };
  }

  private readConfig(): CoreDeviceConfig {
    return readCoreDeviceConfig(
      this.environment,
      this.ops.platform ?? process.platform,
      this.ops.homedir ?? os.homedir(),
    );
  }

  async stateDirectory(signal?: AbortSignal): Promise<string> {
    checkCancelled(signal);
    const config = this.readConfig();
    await this.ops.ensureDir(config.stateDirectory);
    return config.stateDirectory;
  }

  async hostInfo(signal?: AbortSignal): Promise<CoreDeviceHostInfo> {
    checkCancelled(signal);
    const config = this.readConfig();
    if (this.cachedHost) return this.cachedHost;
    if (!this.compilePromise) {
      this.compilePromise = this.prepareHostAndBinary(config, signal).finally(() => {
        this.compilePromise = undefined;
      });
    }
    const info = await this.compilePromise;
    checkCancelled(signal);
    this.cachedHost = info;
    return info;
  }

  private async prepareHostAndBinary(config: CoreDeviceConfig, signal?: AbortSignal): Promise<CoreDeviceHostInfo> {
    const xcodeOut = await this.ops.runCommand("/usr/bin/xcodebuild", ["-version"], 15_000, signal);
    const parsedXcode = parseXcodeVersion(xcodeOut);
    if (!parsedXcode) {
      throw coreDeviceFailure(
        "IOS_RUNTIME_CONFIG_INVALID",
        "Could not parse Xcode version from xcodebuild -version. Ensure full Xcode 16+ is installed and selected.",
      );
    }
    if (parsedXcode.major < MIN_COREDEVICE_XCODE_MAJOR) {
      throw coreDeviceFailure(
        "DEVICE_UNSUPPORTED",
        `Signing-free CoreDevice iOS 18+ mode requires Xcode ${MIN_COREDEVICE_XCODE_MAJOR}.0+ (found Xcode ${parsedXcode.version}).`,
      );
    }
    await this.ops.runCommand("/usr/bin/xcrun", ["devicectl", "--version"], 15_000, signal);

    if (config.bridgePath) {
      if (!(await this.ops.fileExists(config.bridgePath))) {
        throw coreDeviceFailure(
          "IOS_RUNTIME_CONFIG_INVALID",
          `Configured MOBILE_USE_IOS_BRIDGE_PATH does not exist: ${config.bridgePath}`,
        );
      }
      return { xcodeVersion: parsedXcode.version, xcodeMajor: parsedXcode.major, bridgePath: config.bridgePath };
    }

    await this.ops.ensureDir(config.stateDirectory);
    const binaryName = `ios-usb-bridge-${COREDEVICE_BRIDGE_SOURCE_SHA256.slice(0, 16)}-xc${parsedXcode.major}_${parsedXcode.minor}`;
    const finalBinPath = path.posix.join(config.stateDirectory, binaryName);
    if (await this.ops.fileExists(finalBinPath)) {
      return { xcodeVersion: parsedXcode.version, xcodeMajor: parsedXcode.major, bridgePath: finalBinPath };
    }

    const nonce = randomUUID();
    const tempSwiftPath = path.posix.join(config.stateDirectory, `.bridge-${nonce}.swift`);
    const tempBinPath = path.posix.join(config.stateDirectory, `.bridge-${nonce}.bin`);
    try {
      await this.ops.writeText(tempSwiftPath, COREDEVICE_BRIDGE_SWIFT_SOURCE);
      await this.ops.runCommand(
        "/usr/bin/xcrun",
        [
          "swiftc",
          "-O",
          "-framework", "AppKit",
          "-framework", "AVFoundation",
          "-framework", "CoreMedia",
          "-framework", "CoreMediaIO",
          "-framework", "IOBluetooth",
          tempSwiftPath,
          "-o",
          tempBinPath,
        ],
        90_000,
        signal,
      );
      await this.ops.chmodExecutable(tempBinPath);
      await this.ops.atomicRename(tempBinPath, finalBinPath);
      return { xcodeVersion: parsedXcode.version, xcodeMajor: parsedXcode.major, bridgePath: finalBinPath };
    } finally {
      await this.ops.removeForce(tempSwiftPath);
      await this.ops.removeForce(tempBinPath);
    }
  }

  private async ensureDaemon(signal?: AbortSignal): Promise<BridgeDaemonHandle> {
    checkCancelled(signal);
    if (this.closing) throw coreDeviceFailure("SERVER_STOPPED");
    if (this.daemon) return this.daemon;
    if (!this.daemonReadyPromise) {
      this.daemonReadyPromise = (async () => {
        const config = this.readConfig();
        const info = await this.hostInfo(signal);
        const proc = this.ops.spawnDaemon(
          info.bridgePath,
          [],
          config.bluetoothAddress ? { MOBILE_USE_IOS_BT_ADDRESS: config.bluetoothAddress } : undefined,
        );
        this.attachDaemonStreams(proc);
        this.daemon = proc;
        return proc;
      })().finally(() => {
        this.daemonReadyPromise = undefined;
      });
    }
    const handle = await this.daemonReadyPromise;
    checkCancelled(signal);
    return handle;
  }

  private attachDaemonStreams(proc: BridgeDaemonHandle) {
    let buffer = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_NDJSON_LINE_BYTES) {
        buffer = "";
        this.failDaemon(coreDeviceFailure("IOS_RUNTIME_FAILED", "CoreDevice bridge output exceeded size limit.", true));
        proc.kill();
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line) continue;
        this.handleDaemonLine(line);
      }
    });
    proc.exited.then(() => {
      if (this.daemon === proc) {
        this.daemon = undefined;
      }
      if (!this.closing) {
        this.failDaemon(coreDeviceFailure("TRANSPORT_LOST", "The local CoreDevice USB bridge exited unexpectedly.", true));
        this.onLost?.();
      }
    });
  }

  private handleDaemonLine(line: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "string") return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    entry.cleanup();
    if (parsed.ok === true && isRecord(parsed.result)) {
      entry.resolve(parsed.result);
    } else {
      entry.reject(mapBridgeError(parsed.error));
    }
  }

  private failDaemon(error: MobileUseError) {
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error);
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    mutating = false,
    timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const proc = await this.ensureDaemon(signal);
    checkCancelled(signal);
    const id = randomUUID();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(
          new MobileUseError(
            "CANCELLED",
            "The operation was cancelled.",
            "Observe again before continuing.",
            false,
            mutating,
          ),
        );
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(coreDeviceFailure("IOS_RUNTIME_FAILED", `CoreDevice bridge request timed out (${method}).`, mutating));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject: (err) => {
          reject(
            mutating && !err.actionMayHaveRun
              ? new MobileUseError(err.code, err.message, err.remediation, err.retryable, true)
              : err,
          );
        },
        cleanup,
      });
      const payload = `${JSON.stringify({ id, method, params })}\n`;
      proc.stdin.write(payload, "utf8", (writeErr) => {
        if (writeErr) {
          if (this.pending.delete(id)) {
            cleanup();
            reject(coreDeviceFailure("TRANSPORT_LOST", "Failed writing to CoreDevice USB bridge.", mutating));
          }
        }
      });
    });
  }

  async listDevices(signal?: AbortSignal): Promise<CoreDeviceRawDevice[]> {
    const res = await this.request("list_devices", {}, signal);
    if (!Array.isArray(res.devices)) throw coreDeviceFailure("IOS_RUNTIME_FAILED", "Malformed device list from CoreDevice bridge.");
    return res.devices.flatMap((item): CoreDeviceRawDevice[] => {
      if (!isRecord(item) || typeof item.udid !== "string" || !item.udid) return [];
      return [{
        udid: item.udid,
        coreDeviceId: typeof item.coreDeviceId === "string" ? item.coreDeviceId : item.udid,
        name: typeof item.name === "string" ? item.name : "",
        model: typeof item.model === "string" && item.model ? item.model : "iPhone",
        iosVersion: typeof item.iosVersion === "string" ? item.iosVersion : "",
        transport: typeof item.transport === "string" ? item.transport : "unknown",
        pairingState: typeof item.pairingState === "string" ? item.pairingState : "unpaired",
        tunnelState: typeof item.tunnelState === "string" ? item.tunnelState : "disconnected",
        developerMode: typeof item.developerMode === "string" ? item.developerMode : "disabled",
        ddiServicesAvailable: item.ddiServicesAvailable === true,
        ...(typeof item.btPaired === "boolean" ? { btPaired: item.btPaired } : {}),
      }];
    });
  }

  async readContext(udid: string, deviceName?: string, signal?: AbortSignal): Promise<CoreDeviceContext> {
    const res = await this.request("context", { udid, ...(deviceName ? { deviceName } : {}) }, signal);
    if (
      typeof res.locked !== "boolean" ||
      !isRecord(res.display) ||
      typeof res.display.width !== "number" ||
      typeof res.display.height !== "number" ||
      typeof res.display.scale !== "number" ||
      typeof res.display.rotation !== "number" ||
      !isRecord(res.app) ||
      typeof res.app.bundleId !== "string" ||
      typeof res.app.pid !== "number"
    ) {
      throw coreDeviceFailure("DISPLAY_STATE_UNAVAILABLE", "CoreDevice returned malformed display or foreground context.");
    }
    return {
      locked: res.locked,
      display: {
        width: res.display.width,
        height: res.display.height,
        scale: res.display.scale,
        rotation: res.display.rotation,
      },
      app: {
        bundleId: res.app.bundleId,
        pid: res.app.pid,
      },
    };
  }

  async readHierarchy(udid: string, signal?: AbortSignal): Promise<unknown> {
    const res = await this.request("hierarchy", { udid }, signal);
    if (!("root" in res)) {
      throw coreDeviceFailure("HIERARCHY_UNAVAILABLE", "CoreDevice did not return an accessibility root element.");
    }
    return res.root;
  }

  async captureScreenshot(udid: string, deviceName?: string, signal?: AbortSignal): Promise<{ png: Buffer; width: number; height: number }> {
    const res = await this.request("screenshot", { udid, ...(deviceName ? { deviceName } : {}) }, signal);
    if (typeof res.pngBase64 !== "string" || typeof res.width !== "number" || typeof res.height !== "number") {
      throw coreDeviceFailure("CAPTURE_UNAVAILABLE", "CoreDevice returned malformed screenshot data.");
    }
    return {
      png: Buffer.from(res.pngBase64, "base64"),
      width: res.width,
      height: res.height,
    };
  }

  async tap(udid: string, normX: number, normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("tap", { udid, normX, normY, ...meta }, signal, true);
  }

  async doubleTap(udid: string, normX: number, normY: number, delayMs: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<number> {
    const res = await this.request("double_tap", { udid, normX, normY, delayMs, ...meta }, signal, true);
    return typeof res.actualGapMs === "number" && res.actualGapMs >= 0 ? Math.round(res.actualGapMs) : delayMs;
  }

  async longPress(udid: string, normX: number, normY: number, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("long_press", { udid, normX, normY, ...meta }, signal, true);
  }

  async swipe(
    udid: string,
    fromNormX: number,
    fromNormY: number,
    toNormX: number,
    toNormY: number,
    durationMs: number,
    signal?: AbortSignal,
    meta?: CoreDeviceInputMeta,
  ): Promise<void> {
    await this.request(
      "swipe",
      { udid, fromNormX, fromNormY, toNormX, toNormY, durationMs, ...meta },
      signal,
      true,
    );
  }

  async home(udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("home", { udid, ...meta }, signal, true);
  }

  async enter(udid: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("enter", { udid, ...meta }, signal, true);
  }

  async typeText(udid: string, text: string, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("type_text", { udid, text, ...meta }, signal, true);
  }

  async wake(udid: string, dismissSwipe: boolean, signal?: AbortSignal, meta?: CoreDeviceInputMeta): Promise<void> {
    await this.request("wake", { udid, dismissSwipe, ...meta }, signal, true);
  }

  async listApps(udid: string, signal?: AbortSignal): Promise<string[]> {
    const res = await this.request("list_apps", { udid }, signal);
    if (!Array.isArray(res.bundleIds) || !res.bundleIds.every((id) => typeof id === "string")) {
      throw coreDeviceFailure("APP_LIST_UNAVAILABLE", "CoreDevice returned malformed installed app list.");
    }
    return res.bundleIds as string[];
  }

  async launchApp(udid: string, bundleId: string, signal?: AbortSignal): Promise<void> {
    await this.request("launch_app", { udid, bundleId }, signal, true);
  }

  async terminateApp(udid: string, pid: number, signal?: AbortSignal): Promise<void> {
    await this.request("terminate_app", { udid, pid }, signal, true);
  }

  async installApp(udid: string, ipaPath: string, signal?: AbortSignal): Promise<void> {
    await this.request("install_app", { udid, ipaPath }, signal, true, INSTALL_BRIDGE_TIMEOUT_MS);
  }

  async uninstallApp(udid: string, bundleId: string, signal?: AbortSignal): Promise<void> {
    await this.request("uninstall_app", { udid, bundleId }, signal, true, INSTALL_BRIDGE_TIMEOUT_MS);
  }

  async recordingCapabilities(udid: string, deviceName?: string, signal?: AbortSignal): Promise<void> {
    await this.request("recording_capabilities", { udid, ...(deviceName ? { deviceName } : {}) }, signal);
  }

  private parseBridgeRecording(res: Record<string, unknown>): CoreDeviceBridgeRecording {
    const validStates = new Set<BridgeRecordingState>(["starting", "recording", "completed-unsaved", "stopped-failed"]);
    if (
      typeof res.recordingId !== "string" ||
      typeof res.udid !== "string" ||
      typeof res.state !== "string" ||
      !validStates.has(res.state as BridgeRecordingState) ||
      typeof res.stagingPath !== "string"
    ) {
      throw coreDeviceFailure("RECORDING_FAILED", "CoreDevice returned malformed recording status.");
    }
    return {
      recordingId: res.recordingId,
      udid: res.udid,
      state: res.state as BridgeRecordingState,
      stagingPath: res.stagingPath,
      ...(typeof res.timeLimitSeconds === "number" ? { timeLimitSeconds: res.timeLimitSeconds } : {}),
      ...(typeof res.error === "string" ? { error: res.error } : {}),
    };
  }

  async recordingStart(
    params: {
      udid: string;
      recordingId: string;
      stagingPath: string;
      deviceName?: string;
      timeLimitSeconds?: number;
    },
    signal?: AbortSignal,
  ): Promise<CoreDeviceBridgeRecording> {
    const res = await this.request("recording_start", { ...params }, signal, true);
    return this.parseBridgeRecording(res);
  }

  async recordingStatus(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording> {
    const res = await this.request("recording_status", { recordingId }, signal, false);
    return this.parseBridgeRecording(res);
  }

  async recordingStop(recordingId: string, signal?: AbortSignal): Promise<CoreDeviceBridgeRecording> {
    const res = await this.request("recording_stop", { recordingId }, signal, true);
    return this.parseBridgeRecording(res);
  }

  async close(): Promise<void> {
    this.closing = true;
    const active = this.daemon;
    this.daemon = undefined;
    this.failDaemon(coreDeviceFailure("SERVER_STOPPED", "The mobile-use service has stopped."));
    if (active) {
      active.kill();
      await active.exited;
    }
  }
}
