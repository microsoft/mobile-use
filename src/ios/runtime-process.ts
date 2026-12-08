import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { promisify } from "node:util";
import { open, writeFile } from "node:fs/promises";
import { checkCancelled, isRecord, MobileUseError } from "../errors.js";

export type RuntimeFailureStage = "install" | "runwda" | "image" | "tunnel";
const runtimeLogTailBytes = 64 * 1024;

export function runtimeFailure(code: "IOS_RUNTIME_FAILED" | "IOS_RUNTIME_NOT_READY" |
  "IOS_RUNTIME_CONFLICT" | "IOS_RUNTIME_CONFIG_INVALID" | "IOS_RUNTIME_CLEANUP_FAILED", uncertain = false) {
  return new MobileUseError(code, "The managed iOS runtime operation could not be verified.",
    code === "IOS_RUNTIME_CLEANUP_FAILED"
      ? "Inspect local runtime logs, WDA state and remaining owned processes, then fully restart the MCP server. Never uninstall or terminate foreign processes."
      : "Inspect the local runtime logs and device trust/Developer Mode. Stop this runtime explicitly before restarting; do not replay uncertain installation.",
    false, uncertain);
}

export function classifyRuntimeFailureLog(
  logText: string,
  stage: RuntimeFailureStage,
  uncertain = false,
): MobileUseError | null {
  if (!logText) return null;
  if (stage === "runwda" && /did not find test app|cannot get test app information|could not find .*xctrunner|no app found/i.test(logText)) {
    return new MobileUseError(
      "IOS_RUNTIME_FAILED",
      "The configured WebDriverAgent Runner is not installed on this iOS device.",
      "Verify MOBILE_USE_IOS_RUNNER_BUNDLE_ID matches the signed Runner, or ask the user to approve starting mobile_ios_runtime with installRunner: true using a signed .ipa.",
      false,
      uncertain,
    );
  }
  if (/developer mode.*(?:disabled|not enabled|required|off)|enable developer mode|0xe8008022/i.test(logText)) {
    return new MobileUseError(
      "IOS_RUNTIME_FAILED",
      "Developer Mode is not enabled on this iOS device.",
      "Enable Settings > Privacy & Security > Developer Mode on the iPhone/iPad, restart if prompted, unlock it, and start mobile_ios_runtime again.",
      false,
      uncertain,
    );
  }
  if (/not been explicitly trusted|untrusted developer|profile has not been explicitly trusted/i.test(logText)) {
    return new MobileUseError(
      "IOS_RUNTIME_FAILED",
      "The WebDriverAgent Runner Developer App profile is not trusted on this device.",
      "On the unlocked iPhone/iPad, open Settings > General > VPN & Device Management, trust the Developer App profile, and start mobile_ios_runtime again.",
      false,
      uncertain,
    );
  }
  if (/0xe8008015|0xe8008016|0xe8008018|0xe8008019|applicationverificationfailed|provisioning profile|code signature|signature is invalid|profile.*expired|certificate.*expired/i.test(logText)) {
    return new MobileUseError(
      "IOS_RUNTIME_FAILED",
      "The WebDriverAgent Runner signature or provisioning profile is invalid or expired.",
      "Personal Apple ID signatures expire after 7 days. Re-sign WebDriverAgentRunner.ipa for this device UDID, start mobile_ios_runtime with installRunner: true (after user approval), and re-trust the Developer App.",
      false,
      uncertain,
    );
  }
  if (/timed out while enabling automation mode|device is locked|kAMDPasswordProtectedError|passcode protected|unlock the device/i.test(logText)) {
    return new MobileUseError(
      "IOS_RUNTIME_FAILED",
      "The iOS device was locked or did not enable automation mode in time while starting WebDriverAgent.",
      "Unlock the iPhone/iPad manually, keep it awake on the home screen, stop this runtime if needed, and start mobile_ios_runtime again.",
      false,
      uncertain,
    );
  }
  return null;
}

export async function readLogTail(logPath: string | undefined): Promise<string> {
  if (!logPath) return "";
  try {
    const handle = await open(logPath, "r");
    try {
      const { size } = await handle.stat();
      if (size <= 0) return "";
      const length = Math.min(size, runtimeLogTailBytes);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, size - length));
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

export async function diagnoseRuntimeFailure(
  logPath: string | undefined,
  stage: RuntimeFailureStage,
  uncertain = false,
): Promise<MobileUseError> {
  return classifyRuntimeFailureLog(await readLogTail(logPath), stage, uncertain)
    ?? runtimeFailure("IOS_RUNTIME_FAILED", uncertain);
}

export interface OwnedProcess {
  exited: Promise<void>;
  assertRunning(): void;
  stop(): Promise<void>;
}

export interface RuntimeCommands {
  run(file: string, args: string[], timeoutMs: number, signal?: AbortSignal, mutating?: boolean, logPath?: string,
    environment?: NodeJS.ProcessEnv, output?: "stdout" | "stderr"): Promise<string>;
  start(file: string, args: string[], logPath: string, environment?: NodeJS.ProcessEnv): Promise<OwnedProcess>;
}

const execute = promisify(execFile);
function childEnvironment(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, ...environment, ENABLE_GO_IOS_AGENT: "", GO_IOS_AGENT_HOST: "127.0.0.1" };
}

async function commandLog(logPath: string | undefined, value: unknown, mutating: boolean) {
  if (!logPath) return;
  const record = isRecord(value) ? value : {};
  const output = [record.stdout, record.stderr, record.message].filter((entry) => typeof entry === "string").join("\n");
  try { await writeFile(logPath, output, { flag: "wx", mode: 0o600 }); }
  catch { throw runtimeFailure("IOS_RUNTIME_FAILED", mutating); }
}

export const runtimeCommands: RuntimeCommands = {
  async run(file, args, timeout, signal, mutating = false, logPath, environment, stream = "stdout") {
    checkCancelled(signal);
    let output: { stdout: string; stderr: string };
    try {
      output = await execute(file, args, {
        timeout, signal, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        env: childEnvironment(environment),
      });
    } catch (error) {
      await commandLog(logPath, error, mutating);
      if (signal?.aborted) {
        throw new MobileUseError("CANCELLED", "The runtime command was cancelled.",
          "Check the device and runtime before restarting; cancellation does not prove device-side work stopped.", false, mutating);
      }
      throw runtimeFailure("IOS_RUNTIME_FAILED", mutating);
    }
    await commandLog(logPath, output, mutating);
    return output[stream];
  },
  async start(file, args, logPath, environment) {
    const log = createWriteStream(logPath, { flags: "wx", mode: 0o600 });
    try { await once(log, "open"); } catch { throw runtimeFailure("IOS_RUNTIME_FAILED"); }
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      env: childEnvironment(environment),
    });
    let ended = false;
    const exited = new Promise<void>((resolve) => {
      const exit = () => { ended = true; resolve(); };
      child.once("error", exit);
      child.once("exit", exit);
      log.on("error", () => { exit(); child.kill(); });
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => {
      if (log.destroyed) resolve();
      else log.end(resolve);
    }));
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    try { await once(child, "spawn"); }
    catch { await closed; throw runtimeFailure("IOS_RUNTIME_FAILED"); }
    let stopping: Promise<void> | undefined;
    return {
      exited,
      assertRunning() { if (ended) throw runtimeFailure("IOS_RUNTIME_FAILED"); },
      stop() {
        stopping ??= (async () => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
          let force: ReturnType<typeof setTimeout> | undefined;
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([closed, new Promise<never>((_resolve, reject) => {
              force = setTimeout(() => child.kill("SIGKILL"), 5000);
              deadline = setTimeout(() => reject(runtimeFailure("IOS_RUNTIME_CLEANUP_FAILED")), 10000);
            })]);
          } finally { clearTimeout(force); clearTimeout(deadline); }
        })();
        return stopping;
      },
    };
  },
};
