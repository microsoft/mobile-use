import { access, constants, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { checkCancelled, isRecord, MobileUseError } from "../errors.js";
import type { IosInstalledApps } from "../mobile-service.js";
import { iosBundleIdSchema } from "./wda.js";

const MAX_IOS_APP_LIST_BYTES = 2 * 1024 * 1024;
const MAX_IOS_APP_COUNT = 10_000;
const MAX_IPA_BYTES = 1024 * 1024 * 1024;

export interface IpaPathOptions {
  platform?: NodeJS.Platform;
  fs?: {
    lstat(targetPath: string): Promise<{ isFile(): boolean; size: number }>;
    realpath(targetPath: string): Promise<string>;
    accessReadable(targetPath: string): Promise<void>;
  };
}

const defaultIpaFs: NonNullable<IpaPathOptions["fs"]> = {
  lstat: (targetPath) => lstat(targetPath),
  realpath: (targetPath) => realpath(targetPath),
  accessReadable: (targetPath) => access(targetPath, constants.R_OK),
};

function validIpaPath(value: string, platform: NodeJS.Platform): boolean {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (platform === "win32") {
    if (!/^[A-Za-z]:\\/.test(value) || value.slice(2).includes(":") || value.includes("/")) return false;
    const parts = value.slice(3).split("\\");
    return parts.every((part) => part.length > 0 && part !== "." && part !== ".." &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)) &&
      path.win32.extname(value).toLowerCase() === ".ipa";
  }
  if (platform === "darwin" || platform === "linux") {
    if (!value.startsWith("/") || value.startsWith("//") || value === "/") return false;
    const parts = value.slice(1).split("/");
    if (!parts.every((part) => part.length > 0 && part !== "." && part !== "..")) return false;
    if (parts[0] === "dev" || parts[0] === "proc" || parts[0] === "sys") return false;
    return path.posix.extname(value).toLowerCase() === ".ipa";
  }
  return false;
}

export async function localIpaFile(
  filePath: string,
  signal?: AbortSignal,
  options: IpaPathOptions = {},
): Promise<string> {
  const invalid = (): never => {
    throw new MobileUseError(
      "INVALID_APP_FILE",
      "iOS installation requires a readable local .ipa file, between 1 byte and 1 GiB, at an absolute local path.",
      "Choose an existing signed local iOS .ipa file. URLs, network/UNC/device paths, symlinks, special files, directories, .apk, .app, and .zip files are unsupported.",
    );
  };
  checkCancelled(signal);
  const platform = options.platform ?? process.platform;
  const fsOps = options.fs ?? defaultIpaFs;
  if (!validIpaPath(filePath, platform)) invalid();
  try {
    const initial = await fsOps.lstat(filePath);
    if (!initial.isFile()) invalid();
    const resolved = await fsOps.realpath(filePath);
    if (!validIpaPath(resolved, platform)) invalid();
    const info = await fsOps.lstat(resolved);
    if (!info.isFile() || info.size < 1 || info.size > MAX_IPA_BYTES) invalid();
    await fsOps.accessReadable(resolved);
    checkCancelled(signal);
    return resolved;
  } catch (error) {
    if (error instanceof MobileUseError) throw error;
    return invalid();
  }
}

export function parseIosInstalledApps(output: string): IosInstalledApps {
  const unavailable = (): never => {
    throw new MobileUseError(
      "APP_LIST_UNAVAILABLE",
      "The iOS device did not return a complete supported app inventory.",
      "Verify the managed USB runtime and device connection. Malformed or oversized inventories are not truncated.",
    );
  };
  if (Buffer.byteLength(output) > MAX_IOS_APP_LIST_BYTES) unavailable();
  const trimmed = output.trim();
  if (!trimmed) return { platform: "ios", apps: [] };

  const packages = new Set<string>();
  const addPackage = (candidate: unknown): void => {
    if (typeof candidate !== "string" || !iosBundleIdSchema.safeParse(candidate).success) return unavailable();
    if (packages.size >= MAX_IOS_APP_COUNT && !packages.has(candidate)) return unavailable();
    packages.add(candidate);
  };

  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return unavailable(); }
    if (!Array.isArray(parsed)) return unavailable();
    for (const entry of parsed) {
      if (!isRecord(entry)) return unavailable();
      const id = entry.CFBundleIdentifier ?? entry.bundleId ?? entry.packageName;
      addPackage(id);
    }
    return { platform: "ios", apps: [...packages].sort().map((packageName) => ({ packageName })) };
  }

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("{")) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return unavailable(); }
      if (!isRecord(parsed)) return unavailable();
      if (parsed.level === "ERROR" || typeof parsed.err === "string") return unavailable();
      if (typeof parsed.CFBundleIdentifier === "string") {
        addPackage(parsed.CFBundleIdentifier);
        continue;
      }
      if (typeof parsed.bundleId === "string") {
        addPackage(parsed.bundleId);
        continue;
      }
      // Reject unexpected JSON diagnostic lines that do not represent installed app records.
      return unavailable();
    }
    const token = line.split(/\s+/, 1)[0] ?? "";
    if (!iosBundleIdSchema.safeParse(token).success) return unavailable();
    addPackage(token);
  }
  return { platform: "ios", apps: [...packages].sort().map((packageName) => ({ packageName })) };
}
