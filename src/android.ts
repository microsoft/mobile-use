import { isIP } from "node:net";
import { crc32, inflateSync } from "node:zlib";
import { setTimeout } from "node:timers/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { compareNetworkZones, parseMdnsServices, parseNetworkAddress, readInterfaceIpv6Scopes } from "./adb.js";
import type { AdbConnection, InterfaceScopeMap, RunOptions } from "./adb.js";
import { localApkFile, parseAndroidUser, parseForegroundApp, parseInstalledApps, parsePackageStopped, validatePackageName } from "./apps.js";
import { checkCancelled, isRecord, MobileUseError, publicError } from "./errors.js";
import { doubleTap, prepareGestures } from "./gestures.js";
import { appendUnicodeText, isAdbText, prepareTextInput, unicodeHierarchy, validateText } from "./text-input.js";
import { ScreenRecorder } from "./recording.js";
export { validateText } from "./text-input.js";
import type { AppOperationResult, DeviceEndpoint, DeviceIdentity, ForegroundApp, InstalledApps, PreparedGestures, PreparedTextInput, RecordingAction, RecordingResult, Rect, ScreenElement, ScreenWindow, WakeResult } from "./types.js";

export interface Hierarchy {
  rotation: number | null;
  elements: Omit<ScreenElement, "ref">[];
  windows: ScreenWindow[];
  scope: "active-window" | "interactive-windows";
}

export interface Screenshot {
  image: Buffer;
  width: number;
  height: number;
}

export interface DisplayState {
  width: number;
  height: number;
  rotation: number;
}

export function isPointerButton(element: Omit<ScreenElement, "ref">): boolean {
  return element.enabled === true && element.windowId !== undefined &&
    !!element.packageName && !!element.resourceId &&
    ["android.widget.Button", "android.widget.ImageButton"].includes(element.className);
}

function diagnosticSection(lines: string[], heading: string, unavailable: () => never): string[] {
  const headings = lines.flatMap((line, index) => line.trim() === heading ? [index] : []);
  const start = headings.length === 1 ? headings[0] : undefined;
  if (start === undefined) return unavailable();
  const indentation = lines[start]?.search(/\S/) ?? -1;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (line.search(/\S/) <= indentation) break;
    body.push(line);
  }
  return body;
}

function displayStateError(cause?: string): MobileUseError {
  return new MobileUseError(
    "DISPLAY_STATE_UNAVAILABLE",
    `The primary display's geometry and rotation could not be verified${cause ? ` (${cause})` : ""}.`,
    "Observe again before input. Unrecognized or ambiguous display diagnostics cannot establish safe input geometry.",
    true,
  );
}

export function parseDisplayState(output: string): DisplayState {
  if (Buffer.byteLength(output) > 1024 * 1024) throw displayStateError();
  const unavailable = (): never => { throw displayStateError(); };
  const lines = output.split(/\r?\n/);
  const headings = lines.flatMap((line, index) => {
    const match = /^\s*Display: mDisplayId=(0|[1-9]\d*)(?:\s|$)/.exec(line);
    return match ? [{ index, id: match[1] }] : [];
  });
  const primary = headings.filter((heading) => heading.id === "0");
  const start = primary.length === 1 ? primary[0]?.index : undefined;
  if (start === undefined) throw displayStateError();
  // DisplayRotation is a sibling of the display header in WindowManager diagnostics.
  const end = headings.find((heading) => heading.index > start)?.index;
  const display = lines.slice(start + 1, end);
  const sizes = display.filter((line) => /^\s*init=/.test(line))
    .flatMap((line) => [...line.matchAll(/\bcur=(\d+)x(\d+)(?=\s|$)/g)]);
  const rotationSection = diagnosticSection(display, "DisplayRotation", unavailable);
  const rotations = rotationSection.flatMap((line) => [...line.matchAll(/\bmRotation=(\S+)/g)]);
  const rotation = new Map<string, number>([
    ["0", 0], ["1", 1], ["2", 2], ["3", 3],
    ["ROTATION_0", 0], ["ROTATION_90", 1], ["ROTATION_180", 2], ["ROTATION_270", 3],
  ]).get(rotations.length === 1 ? rotations[0]?.[1] ?? "" : "");
  if (sizes.length !== 1 || rotation === undefined) throw displayStateError();
  const width = Number(sizes[0]?.[1]);
  const height = Number(sizes[0]?.[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || width > 8192 || height > 8192) throw displayStateError();
  return { width, height, rotation };
}

export interface KeyguardState {
  showing: boolean;
  secure: boolean;
  inputRestricted: boolean;
  screenOn: boolean;
  userId: number;
}

function keyguardUnavailable(): never {
  throw new MobileUseError(
    "KEYGUARD_STATE_UNAVAILABLE",
    "The device's lock-screen state could not be established.",
    "Wake and unlock the phone manually. Unrecognized OEM lock-screen diagnostics are not safe to dismiss.",
  );
}

function parseKeyguardPolicy(output: string): {
  state: Omit<KeyguardState, "userId">;
  delegate: Map<string, string>;
  monitor: Map<string, string>;
} {
  if (Buffer.byteLength(output) > 128 * 1024) keyguardUnavailable();
  const fields = (lines: string[]): Map<string, string> => {
    const indentation = lines.reduce((minimum, line) => Math.min(minimum, line.search(/\S/)), Infinity);
    const values = new Map<string, string>();
    for (const line of lines) {
      if (line.search(/\S/) !== indentation) continue;
      const match = /^\s*(\w+)=(\S+)\s*$/.exec(line);
      if (match?.[1] && match[2]) {
        if (values.has(match[1])) keyguardUnavailable();
        values.set(match[1], match[2]);
      }
    }
    return values;
  };
  const delegateSection = diagnosticSection(output.split(/\r?\n/), "KeyguardServiceDelegate", keyguardUnavailable);
  const delegate = fields(delegateSection);
  const monitor = fields(diagnosticSection(delegateSection, "KeyguardStateMonitor", keyguardUnavailable));
  const flag = (values: Map<string, string>, name: string): boolean => {
    const value = values.get(name);
    if (value !== "true" && value !== "false") keyguardUnavailable();
    return value === "true";
  };
  // Delegate caches can lag the live monitor.
  const showing = flag(monitor, "mIsShowing");
  const inputRestricted = flag(monitor, "mInputRestricted");
  const secure = flag(delegate, "secure");
  const simSecure = flag(monitor, "mSimSecure");
  if (!flag(delegate, "systemIsReady") || !flag(delegate, "bootCompleted")) keyguardUnavailable();
  const screen = delegate.get("screenState");
  if (!["SCREEN_STATE_OFF", "SCREEN_STATE_TURNING_ON", "SCREEN_STATE_ON", "SCREEN_STATE_TURNING_OFF"].includes(screen ?? "")) keyguardUnavailable();
  return { state: { showing, secure: secure || simSecure, inputRestricted, screenOn: screen === "SCREEN_STATE_ON" }, delegate, monitor };
}

export function parseKeyguardState(output: string): KeyguardState {
  const { state, delegate, monitor } = parseKeyguardPolicy(output);
  const user = monitor.get("mCurrentUserId");
  const delegateUser = delegate.get("currentUser");
  if (!user || !/^(0|[1-9]\d*)$/.test(user) ||
    !Number.isSafeInteger(Number(user)) ||
    (delegateUser !== "-10000" && delegateUser !== user) ||
    (delegate.has("mCurrentUserId") && delegate.get("mCurrentUserId") !== user)) keyguardUnavailable();
  return { ...state, userId: Number(user) };
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_UINT64 = 18446744073709551615n;
const SCREENCAP_MULTI_DISPLAY_WARNING =
  /^\[Warning\] Multiple displays were found[^\r\n]*\r?\n(?:(?:A display ID [^\r\n]*|See "dumpsys SurfaceFlinger --display-id"[^\r\n]*)\r?\n){0,2}/;

function invalidImage(): never {
  throw new MobileUseError(
    "INVALID_IMAGE",
    "Screen capture was not a complete supported PNG image.",
    "Observe again on an unlocked, non-protected primary display. Do not bypass capture protection.",
    true,
  );
}

function multiDisplayCaptureUnavailable(detail: string): never {
  throw new MobileUseError(
    "CAPTURE_UNAVAILABLE",
    `Multi-display screen capture failed: ${detail}`,
    "Observe again on an unlocked, non-protected primary display. Hierarchy remains available.",
    true,
  );
}

function hasScreencapMultiDisplayWarning(output: Buffer): boolean {
  const prefix = output.subarray(0, 1024).toString("latin1");
  return SCREENCAP_MULTI_DISPLAY_WARNING.test(prefix);
}

export function parsePrimaryPhysicalDisplayId(output: string): string {
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  let inPrimary = false;
  const found: string[] = [];
  for (const line of lines) {
    const displayIdMatch = /^\s*mDisplayId=(\d+)\s*$/.exec(line);
    if (displayIdMatch) {
      inPrimary = displayIdMatch[1] === "0";
      continue;
    }
    if (/^\s*Display \d+:/.test(line) || /^\S/.test(line)) {
      inPrimary = false;
      continue;
    }
    if (!inPrimary) continue;
    const baseInfoMatch = /^\s*mBaseDisplayInfo=(.*)$/.exec(line);
    if (!baseInfoMatch) continue;
    const uniqueIds = [...(baseInfoMatch[1] ?? "").matchAll(/\buniqueId\s+"([^"]+)"/g)].map((m) => m[1] ?? "");
    if (uniqueIds.length !== 1) {
      multiDisplayCaptureUnavailable("primary display 0 uniqueId in dumpsys display is missing or ambiguous.");
    }
    const localMatch = /^local:(\d+)$/.exec(uniqueIds[0]!);
    if (!localMatch) {
      multiDisplayCaptureUnavailable(`primary display 0 uniqueId "${uniqueIds[0]}" is not a local physical display.`);
    }
    const physicalId = localMatch[1]!;
    if (BigInt(physicalId) > MAX_UINT64) {
      multiDisplayCaptureUnavailable(`primary display 0 physical ID "${physicalId}" is out of range.`);
    }
    found.push(physicalId);
  }
  if (found.length !== 1) {
    multiDisplayCaptureUnavailable("primary display 0 physical ID could not be uniquely resolved from dumpsys display.");
  }
  return found[0]!;
}

function readPng(image: Buffer): { width: number; height: number; channels: number; raw: Buffer } {
  if (image.length > 5 * 1024 * 1024) {
    throw new MobileUseError(
      "CAPTURE_UNAVAILABLE",
      "The PNG exceeds the 5 MiB image limit.",
      "Use a simpler non-sensitive screen. The plugin will not change device resolution automatically.",
    );
  }
  if (!image.subarray(0, 8).equals(PNG_SIGNATURE)) invalidImage();
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let ended = false;
  const compressed: Buffer[] = [];
  while (offset + 12 <= image.length) {
    const size = image.readUInt32BE(offset);
    if (size > image.length - offset - 12) invalidImage();
    const type = image.subarray(offset + 4, offset + 8).toString("ascii");
    const data = image.subarray(offset + 8, offset + 8 + size);
    if (crc32(image.subarray(offset + 4, offset + 8 + size)) !== image.readUInt32BE(offset + 8 + size)) invalidImage();
    if (type === "IHDR") {
      if (offset !== 8 || size !== 13) invalidImage();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const color = data[9];
      channels = color === 6 ? 4 : color === 2 ? 3 : 0;
      if (!width || !height || width > 8192 || height > 8192 || data[8] !== 8 || !channels ||
        data[10] !== 0 || data[11] !== 0 || data[12] !== 0) invalidImage();
    } else if (!width) {
      invalidImage();
    } else if (type === "IDAT") {
      compressed.push(data);
    } else if (type === "IEND") {
      if (size !== 0 || offset + 12 !== image.length) invalidImage();
      ended = true;
      break;
    } else if (/^[A-Z]/.test(type) || type === "tRNS") {
      invalidImage();
    }
    offset += size + 12;
  }
  const stride = width * channels + 1;
  const expected = stride * height;
  if (!ended || !compressed.length || expected > 64 * 1024 * 1024) invalidImage();
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected });
  } catch {
    invalidImage();
  }
  if (raw.length !== expected) invalidImage();
  for (let row = 0; row < height; row++) {
    if ((raw[row * stride] ?? 255) > 4) invalidImage();
  }
  return { width, height, channels, raw };
}

export function validatePng(image: Buffer): { width: number; height: number } {
  const { width, height } = readPng(image);
  return { width, height };
}

export function decodePng(image: Buffer): { width: number; height: number; channels: number; pixels: Buffer } {
  const { width, height, channels, raw } = readPng(image);
  const rowBytes = width * channels;
  const pixels = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    for (let x = 0; x < rowBytes; x++) {
      const offset = y * rowBytes + x;
      const left = x >= channels ? pixels[offset - channels] ?? 0 : 0;
      const above = y > 0 ? pixels[offset - rowBytes] ?? 0 : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[offset - rowBytes - channels] ?? 0 : 0;
      let predictor = 0;
      switch (filter) {
        case 0: break;
        case 1: predictor = left; break;
        case 2: predictor = above; break;
        case 3: predictor = Math.floor((left + above) / 2); break;
        case 4: {
          const estimate = left + above - upperLeft;
          const a = Math.abs(estimate - left);
          const b = Math.abs(estimate - above);
          const c = Math.abs(estimate - upperLeft);
          predictor = a <= b && a <= c ? left : b <= c ? above : upperLeft;
          break;
        }
        default: invalidImage();
      }
      pixels[offset] = (raw[y * (rowBytes + 1) + x + 1] ?? 0) + predictor;
    }
  }
  return { width, height, channels, pixels };
}

function hierarchyError(): never {
  throw new MobileUseError(
    "HIERARCHY_UNAVAILABLE",
    "UI Automator did not return a valid bounded hierarchy.",
    "Observe again after the screen is idle. Custom-drawn or protected screens may not expose semantic UI data.",
    true,
  );
}

function readAttributes(value: unknown): Record<string, string> {
  if (!isRecord(value)) hierarchyError();
  const attributes: Record<string, string> = {};
  for (const [name, text] of Object.entries(value)) {
    if (typeof text !== "string") hierarchyError();
    attributes[name] = text;
  }
  return attributes;
}

function readFlag(attributes: Record<string, string>, name: string): boolean | null {
  switch (attributes[name]) {
    case undefined: return null;
    case "false": return false;
    case "true": return true;
    default: return hierarchyError();
  }
}

function readBounds(value: string): Rect {
  if (!value.startsWith("[") || !value.endsWith("]")) hierarchyError();
  const corners = value.slice(1, -1).split("][");
  if (corners.length !== 2) hierarchyError();
  const coordinates = corners.flatMap((corner) => corner.split(","));
  if (coordinates.length !== 4 || coordinates.some((coordinate) => !/^-?[0-9]+$/.test(coordinate))) hierarchyError();
  const numbers = coordinates.map(Number);
  if (!numbers.every(Number.isSafeInteger)) hierarchyError();
  const [x, y, right, bottom] = numbers;
  if (x === undefined || y === undefined || right === undefined || bottom === undefined) hierarchyError();
  const width = right - x;
  const height = bottom - y;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) hierarchyError();
  return { x, y, width, height };
}

function screenNode(attributes: Record<string, string>): Omit<ScreenElement, "ref"> | null {
  const className = attributes.class;
  if (!className || !attributes.bounds) hierarchyError();
  const bounds = readBounds(attributes.bounds);
  const password = readFlag(attributes, "password");
  const text = password === true ? "[redacted]" : attributes.text ?? "";
  const label = attributes["content-desc"] || attributes.hint || "";
  if (text.length + label.length > 4096) hierarchyError();
  const textHash = attributes["text-sha256"];
  if (textHash !== undefined && !/^[0-9a-f]{64}$/.test(textHash)) hierarchyError();
  const windowIdentity = attributes["window-identity"];
  if (windowIdentity !== undefined && (!/^[0-9a-f]{1,8}:u(0|[1-9]\d*)$/.test(windowIdentity) ||
      Number(windowIdentity.split(":u")[1]) > 0x7fffffff)) hierarchyError();
  const node = {
    bounds, className, text, label, password,
    ...(textHash !== undefined && password === false ? { textHash } : {}),
    ...(windowIdentity !== undefined ? { windowIdentity } : {}),
    ...(attributes.package ? { packageName: attributes.package } : {}),
    resourceId: attributes["resource-id"] || null,
    editable: className.endsWith("EditText"),
    enabled: readFlag(attributes, "enabled"),
    focused: readFlag(attributes, "focused"),
    clickable: readFlag(attributes, "clickable"),
    scrollable: readFlag(attributes, "scrollable"),
  };
  const meaningful = node.text || node.label || node.resourceId || node.editable || node.clickable || node.scrollable;
  return meaningful && bounds.width > 0 && bounds.height > 0 ? node : null;
}

export function parseHierarchy(output: string): Hierarchy {
  if (Buffer.byteLength(output) > 2 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(output)) hierarchyError();
  const opening = /<(hierarchy|displays)\b/.exec(output);
  if (!opening) hierarchyError();
  const tag = opening[1];
  const closingTag = `</${tag}>`;
  const closing = output.lastIndexOf(closingTag);
  const emptyRoot = /^<(?:hierarchy|displays)\b[^>]*\/>/.exec(output.slice(opening.index));
  const document = emptyRoot?.[0] ?? (closing >= opening.index ? output.slice(opening.index, closing + closingTag.length) : "");
  if (!document || XMLValidator.validate(document) !== true) hierarchyError();
  const tree: unknown = new XMLParser({
    preserveOrder: true,
    ignoreDeclaration: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: false,
    // fast-xml-parser also gates XML numeric character references behind this option.
    htmlEntities: true,
  }).parse(document);
  if (!Array.isArray(tree) || tree.length !== 1) hierarchyError();
  const root: unknown = tree[0];
  if (!isRecord(root)) hierarchyError();
  const elements: Hierarchy["elements"] = [];
  const windows: ScreenWindow[] = [];
  let rotation: number | null = null;
  let traversed = 0;
  let bytes = 0;
  const collectHierarchy = (entry: Record<string, unknown>, windowId?: number): void => {
    if (!Array.isArray(entry.hierarchy)) hierarchyError();
    const value = readAttributes(entry[":@"]).rotation;
    if (value === undefined || !["0", "1", "2", "3"].includes(value) ||
      (rotation !== null && rotation !== Number(value))) hierarchyError();
    rotation = Number(value);
    const pending = entry.hierarchy.map((child: unknown) => ({ entry: child, depth: 1 })).reverse();
    while (pending.length) {
      const frame = pending.pop();
      if (!frame || !isRecord(frame.entry) || !Array.isArray(frame.entry.node)) hierarchyError();
      if (frame.depth > 64 || ++traversed > 2000) hierarchyError();
      const node = screenNode(readAttributes(frame.entry[":@"]));
      if (node) {
        const element = { ...node, ...(windowId !== undefined ? { windowId } : {}) };
        bytes += Buffer.byteLength(JSON.stringify(element));
        if (elements.length === 500 || bytes > 512 * 1024) hierarchyError();
        elements.push(element);
      }
      for (let index = frame.entry.node.length - 1; index >= 0; index--) {
        pending.push({ entry: frame.entry.node[index], depth: frame.depth + 1 });
      }
    }
  };
  if (tag === "hierarchy") {
    collectHierarchy(root);
    return { rotation, elements, windows, scope: "active-window" };
  }
  if (!Array.isArray(root.displays) || root.displays.length > 32) hierarchyError();
  let primary: unknown[] | undefined;
  const displayIds = new Set<number>();
  const integer = (value: string | undefined): number => {
    if (value === undefined || !/^(?:0|[1-9]\d*)$/.test(value) || Number(value) > 0x7fffffff) hierarchyError();
    return Number(value);
  };
  for (const display of root.displays) {
    if (!isRecord(display) || !Array.isArray(display.display)) hierarchyError();
    const id = integer(readAttributes(display[":@"]).id);
    if (displayIds.has(id)) hierarchyError();
    displayIds.add(id);
    if (id === 0) primary = display.display;
  }
  if (!primary) hierarchyError();
  const pending = primary.map((entry) => ({ entry, depth: 1 })).reverse();
  const seen = new Map<number, string>();
  let windowCount = 0;
  while (pending.length) {
    const frame = pending.pop();
    if (!frame || !isRecord(frame.entry) || !Array.isArray(frame.entry.window) ||
      frame.depth > 16 || ++windowCount > 128) hierarchyError();
    const attributes = readAttributes(frame.entry[":@"]);
    const children: Record<string, unknown>[] = [];
    let hierarchy: Record<string, unknown> | undefined;
    for (const child of frame.entry.window) {
      if (!isRecord(child)) hierarchyError();
      if (Array.isArray(child.window)) children.push(child);
      else if (Array.isArray(child.hierarchy) && !hierarchy) hierarchy = child;
      else hierarchyError();
    }
    const active = readFlag(attributes, "active");
    const focused = readFlag(attributes, "focused");
    if (active === null || focused === null || !attributes.bounds ||
      !attributes.type || !/^TYPE_[A-Z0-9_]{1,48}$/.test(attributes.type)) hierarchyError();
    const bounds = readBounds(attributes.bounds);
    if (bounds.width < 0 || bounds.height < 0) hierarchyError();
    const window: ScreenWindow = {
      id: integer(attributes.id), displayId: 0, bounds,
      layer: integer(attributes.layer), type: attributes.type, active, focused,
      hierarchy: hierarchy ? "ok" : "unavailable",
    };
    const signature = JSON.stringify({ window, hierarchy });
    const existing = seen.get(window.id);
    if (existing !== undefined && existing !== signature) hierarchyError();
    if (existing === undefined) {
      seen.set(window.id, signature);
      windows.push(window);
      if (hierarchy) collectHierarchy(hierarchy, window.id);
    }
    for (let index = children.length - 1; index >= 0; index--) {
      pending.push({ entry: children[index], depth: frame.depth + 1 });
    }
  }
  windows.sort((a, b) => b.layer - a.layer || a.id - b.id);
  return { rotation, elements, windows, scope: "interactive-windows" };
}

interface ProcNetEndpoint {
  host: string;
  altHost: string | null;
  port: number;
  loopback: boolean;
}

interface AdbdTcpSocketSummary {
  listenPorts: ReadonlySet<number>;
  established: readonly ProcNetEndpoint[];
}

function unverifiedWirelessError(): MobileUseError {
  return new MobileUseError(
    "TRANSPORT_UNVERIFIED",
    "This endpoint could not be qualified as modern paired Wireless debugging.",
    "The user must pair/connect using Android Wireless debugging's connection address. Legacy TCP and unverifiable endpoints are not supported.",
  );
}

function parseProcNetEndpoint(raw: string): ProcNetEndpoint | null {
  const match = /^([0-9A-Fa-f]{8}|[0-9A-Fa-f]{32}):([0-9A-Fa-f]{4})$/.exec(raw);
  if (!match?.[1] || !match[2]) return null;
  const ipHex = match[1];
  const port = Number.parseInt(match[2], 16);
  if (ipHex.length === 8) {
    const b0 = Number.parseInt(ipHex.slice(6, 8), 16);
    const b1 = Number.parseInt(ipHex.slice(4, 6), 16);
    const b2 = Number.parseInt(ipHex.slice(2, 4), 16);
    const b3 = Number.parseInt(ipHex.slice(0, 2), 16);
    return { host: `${b0}.${b1}.${b2}.${b3}`, altHost: null, port, loopback: b0 === 127 };
  }
  const bytes: number[] = [];
  for (let word = 0; word < 4; word++) {
    const chunk = ipHex.slice(word * 8, word * 8 + 8);
    bytes.push(
      Number.parseInt(chunk.slice(6, 8), 16),
      Number.parseInt(chunk.slice(4, 6), 16),
      Number.parseInt(chunk.slice(2, 4), 16),
      Number.parseInt(chunk.slice(0, 2), 16),
    );
  }
  const groups = Array.from(
    { length: 8 },
    (_, index) => ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16),
  );
  const ipv6Host = new URL(`http://[${groups.join(":")}]`).hostname;
  const v4Mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (v4Mapped) {
    return {
      host: `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`,
      altHost: ipv6Host,
      port,
      loopback: bytes[12] === 127,
    };
  }
  const v6Loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  return { host: ipv6Host, altHost: null, port, loopback: v6Loopback };
}

export function parseAdbdTcpSockets(output: string): AdbdTcpSocketSummary {
  if (Buffer.byteLength(output) > 1024 * 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(output)) {
    throw unverifiedWirelessError();
  }
  const lines = output.replaceAll("\r\n", "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 8192) throw unverifiedWirelessError();
  let headers = 0;
  const listenPorts = new Set<number>();
  const established: ProcNetEndpoint[] = [];
  for (const line of lines) {
    if (/^sl\s+local_address\s+rem(?:ote)?_address\s+st\b/.test(line)) {
      headers++;
      continue;
    }
    const [slot, rawLocal, rawRemote, rawState, , , , rawUid] = line.split(/\s+/);
    if (!slot || !/^\d+:$/.test(slot) || !rawLocal || !rawRemote ||
      !rawState || !/^[0-9A-Fa-f]{2}$/.test(rawState) || !rawUid || !/^\d+$/.test(rawUid)) {
      throw unverifiedWirelessError();
    }
    if (rawUid !== "2000") continue;
    const local = parseProcNetEndpoint(rawLocal);
    const remote = parseProcNetEndpoint(rawRemote);
    if (!local || !remote) throw unverifiedWirelessError();
    const state = rawState.toUpperCase();
    if (state === "0A" && !local.loopback) {
      listenPorts.add(local.port);
    } else if (state === "01" && !local.loopback && !remote.loopback) {
      established.push(local);
    }
  }
  if (headers === 0) throw unverifiedWirelessError();
  return { listenPorts, established };
}

export class AndroidBackend {
  private gestureHelperPath: string | undefined;
  private textHelperPath: string | undefined;
  private multiDisplay = false;
  private readonly recorder = new ScreenRecorder((args, options) => this.command(args, options));

  constructor(
    private readonly adb: AdbConnection,
    private readonly endpoint: DeviceEndpoint,
    private readonly targetSignal: AbortSignal,
    private readonly assertCurrent: () => void,
    private readonly interfaceScopes: () => InterfaceScopeMap = readInterfaceIpv6Scopes,
  ) {}

  private async command(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    this.assertCurrent();
    if (!this.endpoint.transportId) {
      throw new MobileUseError("TRANSPORT_LOST", "The selected endpoint has no transport ID.", "Rediscover and reselect.");
    }
    const signal = options.signal ? AbortSignal.any([this.targetSignal, options.signal]) : this.targetSignal;
    return this.adb.run(["-t", this.endpoint.transportId, ...args], { ...options, signal });
  }

  private async property(name: string, signal?: AbortSignal): Promise<string> {
    const output = await this.command(["shell", "getprop", name], signal ? { signal } : {});
    const value = output.toString("utf8").trim();
    if (output.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new MobileUseError("DEVICE_METADATA_UNAVAILABLE", "A device property is malformed or exceeds the size limit.", "Check the selected device's build and authorization.");
    }
    return value;
  }

  private unverifiedWireless(): MobileUseError {
    return unverifiedWirelessError();
  }

  private async globalSetting(name: string, signal?: AbortSignal): Promise<string> {
    let output: Buffer;
    try {
      output = await this.command(["shell", "settings", "get", "global", name], signal ? { signal } : {});
    } catch (error) {
      if (error instanceof MobileUseError && error.code === "ADB_FAILED") {
        throw this.unverifiedWireless();
      }
      throw error;
    }
    const value = output.toString("utf8").trim();
    if (output.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new MobileUseError("DEVICE_METADATA_UNAVAILABLE", "A device setting is malformed or exceeds the size limit.", "Check the selected device's build and authorization.");
    }
    return value;
  }

  private async adbdTcpSockets(signal?: AbortSignal): Promise<AdbdTcpSocketSummary> {
    let output: Buffer;
    try {
      output = await this.command(["shell", "cat", "/proc/net/tcp", "/proc/net/tcp6"], signal ? { signal } : {});
    } catch (error) {
      if (error instanceof MobileUseError && error.code === "ADB_FAILED") {
        throw this.unverifiedWireless();
      }
      throw error;
    }
    return parseAdbdTcpSockets(output.toString("utf8"));
  }

  private async verifyRetailWirelessTls(hardwareSerial: string | null, signal?: AbortSignal): Promise<void> {
    if (!hardwareSerial) throw this.unverifiedWireless();
    const prefix = `adb-${hardwareSerial}-`;
    const matchesDeviceInstance = (instance: string): boolean =>
      instance.startsWith(prefix) && /^[A-Za-z0-9]+$/.test(instance.slice(prefix.length));
    const endpointAddress = this.endpoint.kind === "network"
      ? parseNetworkAddress(this.endpoint.endpointId)
      : null;
    if (this.endpoint.kind === "network" && !endpointAddress) {
      throw this.unverifiedWireless();
    }
    const suffix = "._adb-tls-connect._tcp";
    const expectedInstance = this.endpoint.kind === "paired-wireless" && this.endpoint.endpointId.endsWith(suffix)
      ? this.endpoint.endpointId.slice(0, -suffix.length)
      : null;
    if (this.endpoint.kind === "paired-wireless" && (!expectedInstance || !matchesDeviceInstance(expectedInstance))) {
      throw this.unverifiedWireless();
    }
    const [debuggable, serviceTcpPort, persistTcpPort, wifiEnabled, sockets] = await Promise.all([
      this.property("ro.debuggable", signal),
      this.property("service.adb.tcp.port", signal),
      this.property("persist.adb.tcp.port", signal),
      this.globalSetting("adb_wifi_enabled", signal),
      this.adbdTcpSockets(signal),
    ]);
    if (debuggable !== "0" || wifiEnabled !== "1" ||
      !/^(?:|0|-1)$/.test(serviceTcpPort) || !/^(?:|0|-1)$/.test(persistTcpPort)) {
      throw this.unverifiedWireless();
    }
    if (sockets.listenPorts.size !== 1) {
      throw this.unverifiedWireless();
    }
    const [tlsPort] = sockets.listenPorts;
    if (!tlsPort || tlsPort < 1 || tlsPort > 65535 || tlsPort === 5555 ||
      sockets.established.some((entry) => entry.port === 5555)) {
      throw this.unverifiedWireless();
    }
    if (endpointAddress) {
      if (endpointAddress.port !== String(tlsPort)) {
        throw this.unverifiedWireless();
      }
      const isIpHost = isIP(endpointAddress.host) === 4 || endpointAddress.host.startsWith("[");
      if (!sockets.established.some((entry) =>
        entry.port === tlsPort &&
        (!isIpHost || entry.host === endpointAddress.host || entry.altHost === endpointAddress.host))) {
        throw this.unverifiedWireless();
      }
    } else if (!sockets.established.some((entry) => entry.port === tlsPort)) {
      throw this.unverifiedWireless();
    }
    const combined = signal ? AbortSignal.any([this.targetSignal, signal]) : this.targetSignal;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.assertCurrent();
      checkCancelled(signal);
      let rawMdns: Buffer;
      try {
        rawMdns = await this.adb.run(["mdns", "services"], { signal: combined });
      } catch (error) {
        if (this.targetSignal.aborted && !signal?.aborted) this.assertCurrent();
        if (error instanceof MobileUseError && error.code === "ADB_FAILED") {
          throw this.unverifiedWireless();
        }
        throw error;
      }
      this.assertCurrent();
      const services = parseMdnsServices(rawMdns.toString("utf8"));
      const deviceServices = services.filter((entry) => matchesDeviceInstance(entry.instance));
      const singleInstance = new Set(deviceServices.map((entry) => entry.instance)).size === 1;
      const allMatchTlsPort = deviceServices.length > 0 &&
        deviceServices.every((entry) => entry.port === String(tlsPort));
      if (endpointAddress) {
        const scopes = this.interfaceScopes();
        if (services.some((entry) =>
          !matchesDeviceInstance(entry.instance) &&
          entry.host === endpointAddress.host &&
          entry.port === endpointAddress.port &&
          compareNetworkZones(endpointAddress.zone, entry.zone, scopes) !== "different")) {
          throw this.unverifiedWireless();
        }
        const matched = singleInstance && allMatchTlsPort && deviceServices.some((entry) =>
          entry.host === endpointAddress.host &&
          entry.port === endpointAddress.port &&
          compareNetworkZones(endpointAddress.zone, entry.zone, scopes) === "same",
        );
        if (!matched) {
          if (attempt === 0) {
            await setTimeout(150, undefined, { signal: combined }).catch((error: unknown) => {
              if (this.targetSignal.aborted && !signal?.aborted) this.assertCurrent();
              checkCancelled(signal);
              throw error;
            });
            continue;
          }
          throw this.unverifiedWireless();
        }
        return;
      }
      if (!singleInstance || !allMatchTlsPort || deviceServices[0]?.instance !== expectedInstance) {
        if (attempt === 0) {
          await setTimeout(150, undefined, { signal: combined }).catch((error: unknown) => {
            if (this.targetSignal.aborted && !signal?.aborted) this.assertCurrent();
            checkCancelled(signal);
            throw error;
          });
          continue;
        }
        throw this.unverifiedWireless();
      }
      return;
    }
    throw this.unverifiedWireless();
  }

  async screenRecording(action: RecordingAction, requestSignal?: AbortSignal): Promise<RecordingResult> {
    const signal = requestSignal ? AbortSignal.any([this.targetSignal, requestSignal]) : this.targetSignal;
    if (action.kind === "capabilities") return this.recorder.capabilities(signal);
    if (action.kind === "status") return this.recorder.status(signal);
    if (action.kind === "stop") return this.recorder.stop(action.recordingId, signal);
    return this.recorder.start(action.filePath, action.timeLimitSeconds, async () => {
      const { state: lock } = parseKeyguardPolicy((await this.command(["shell", "dumpsys", "window", "policy"], { signal })).toString("utf8"));
      if (lock.showing || lock.inputRestricted || !lock.screenOn) {
        throw new MobileUseError("MANUAL_UNLOCK_REQUIRED", "Recording requires an already awake and unlocked phone.", "Wake and unlock manually. Never record authentication screens.");
      }
    }, signal);
  }

  async identity(signal?: AbortSignal): Promise<DeviceIdentity> {
    const [sdk, androidVersion, serial, qemu] = await Promise.all([
      this.property("ro.build.version.sdk", signal),
      this.property("ro.build.version.release", signal),
      this.property("ro.serialno", signal),
      this.property("ro.kernel.qemu", signal),
    ]);
    if (!/^\d+$/.test(sdk) || !androidVersion) {
      throw new MobileUseError("DEVICE_METADATA_UNAVAILABLE", "The Android version could not be established.", "Check the selected device's build and authorization.");
    }
    const apiLevel = Number(sdk);
    if (!Number.isSafeInteger(apiLevel)) {
      throw new MobileUseError("DEVICE_METADATA_UNAVAILABLE", "The Android API level is invalid.", "Check the selected device's build.");
    }
    if (apiLevel < 30 || qemu === "1" || this.endpoint.kind === "emulator") {
      throw new MobileUseError("DEVICE_UNSUPPORTED", "A real Android 11+ phone or tablet is required.", "Select supported physical hardware.");
    }
    const hardwareSerial = serial && !/^(unknown|null|0+)$/i.test(serial) ? serial : null;
    let wirelessEvidence: DeviceIdentity["wirelessEvidence"] = "not-applicable";
    if (this.endpoint.kind === "network" || this.endpoint.kind === "paired-wireless") {
      const [tlsPort, enabled] = await Promise.all([
        this.property("service.adb.tls.port", signal),
        this.property("persist.adb.tls_server.enable", signal),
      ]);
      if (tlsPort !== "" || enabled !== "") {
        const validPort = /^[1-9]\d{0,4}$/.test(tlsPort) && Number(tlsPort) <= 65535;
        const addressPort = /:(\d+)$/.exec(this.endpoint.endpointId)?.[1];
        if (!validPort || !["1", "true"].includes(enabled) ||
          (this.endpoint.kind === "network" && addressPort !== tlsPort)) {
          throw this.unverifiedWireless();
        }
        wirelessEvidence = this.endpoint.kind === "network" ? "device-tls-port" : "adb-tls-connect-service";
      } else {
        await this.verifyRetailWirelessTls(hardwareSerial, signal);
        wirelessEvidence = "adb-tls-connect-service";
      }
    }
    return {
      hardwareSerial,
      androidVersion, apiLevel, wirelessEvidence,
    };
  }

  private async capturePrimaryPhysicalDisplay(signal?: AbortSignal): Promise<Screenshot> {
    let dump: Buffer;
    try {
      dump = await this.command(["shell", "dumpsys", "-t", "2", "display"], signal ? { signal } : {});
    } catch (error) {
      const failure = publicError(error);
      if (failure.code === "ADB_FAILED" || failure.code === "ADB_TIMEOUT") {
        multiDisplayCaptureUnavailable("dumpsys display failed while resolving primary display 0.");
      }
      throw error;
    }
    const physicalId = parsePrimaryPhysicalDisplayId(dump.toString("utf8"));
    let image: Buffer;
    try {
      image = await this.command(["exec-out", "screencap", "-p", "-d", physicalId], signal ? { signal } : {});
    } catch (error) {
      const failure = publicError(error);
      if (failure.code === "ADB_FAILED" || failure.code === "ADB_TIMEOUT") {
        multiDisplayCaptureUnavailable(`screencap -d ${physicalId} failed for primary display 0.`);
      }
      throw error;
    }
    if (!image.subarray(0, 8).equals(PNG_SIGNATURE)) {
      multiDisplayCaptureUnavailable(`screencap -d ${physicalId} did not return a PNG for primary display 0.`);
    }
    try {
      return { image, ...validatePng(image) };
    } catch (error) {
      if (error instanceof MobileUseError && error.code === "INVALID_IMAGE") {
        multiDisplayCaptureUnavailable(`screencap -d ${physicalId} returned an invalid PNG for primary display 0.`);
      }
      throw error;
    }
  }

  async screenshot(signal?: AbortSignal): Promise<Screenshot> {
    if (this.multiDisplay) {
      return this.capturePrimaryPhysicalDisplay(signal);
    }
    const output = await this.command(["exec-out", "screencap", "-p"], signal ? { signal } : {});
    if (output.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return { image: output, ...validatePng(output) };
    }
    if (hasScreencapMultiDisplayWarning(output)) {
      this.multiDisplay = true;
      return this.capturePrimaryPhysicalDisplay(signal);
    }
    return { image: output, ...validatePng(output) };
  }

  async hierarchy(signal?: AbortSignal): Promise<Hierarchy> {
    if (this.textHelperPath) {
      const before = await this.displayState(signal);
      const output = await unicodeHierarchy((args, options) => this.command(args, options), this.textHelperPath, before.rotation, signal);
      const after = await this.displayState(signal);
      if (before.rotation !== after.rotation || before.width !== after.width || before.height !== after.height) {
        throw new MobileUseError("STALE_OBSERVATION", "Display state changed during Unicode hierarchy capture.", "Observe again on the primary display.");
      }
      return parseHierarchy(output.toString("utf8"));
    }
    // UI Automator opens /dev/tty as a file; raw exec-out has no controlling terminal.
    const output = await this.command(["shell", "-tt", "uiautomator", "dump", "--windows", "/dev/tty"], signal ? { signal } : {});
    return parseHierarchy(output.toString("utf8"));
  }

  async displayState(signal?: AbortSignal): Promise<DisplayState> {
    for (let attempt = 0; ; attempt++) {
      checkCancelled(signal);
      const deadline = AbortSignal.timeout(2000);
      const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const output = await this.command(["shell", "dumpsys", "window", "displays"], { signal: readSignal });
        this.assertCurrent();
        checkCancelled(signal);
        checkCancelled(this.targetSignal);
        if (deadline.aborted) throw displayStateError("ADB_TIMEOUT");
        return parseDisplayState(output.toString("utf8"));
      } catch (error) {
        this.assertCurrent();
        checkCancelled(signal);
        checkCancelled(this.targetSignal);
        const failure = publicError(error);
        const timedOut = failure.code === "CANCELLED" && deadline.aborted;
        if (!timedOut && !["DISPLAY_STATE_UNAVAILABLE", "ADB_FAILED", "ADB_TIMEOUT"].includes(failure.code)) throw failure;
        if (attempt === 1) throw displayStateError(timedOut ? "ADB_TIMEOUT" : failure.code);
      }
    }
  }

  async tap(x: number, y: number, signal?: AbortSignal): Promise<void> {
    await this.input("tap", [x, y], signal);
  }

  async longPress(x: number, y: number, signal?: AbortSignal): Promise<void> {
    // Zero movement duration retains the native long-press wait without sending MOVE events.
    const output = await this.command([
      "shell", "input", "touchscreen", "-d", "0", "draganddrop",
      String(x), String(y), String(x), String(y), "0", "2>&1",
    ], { mutating: true, ...(signal ? { signal } : {}) });
    if (output.toString("utf8").trim()) {
      throw new MobileUseError(
        "ADB_FAILED", "Android's native long-press command returned diagnostics; delivery is uncertain.",
        "Inspect the phone before further input. Do not replay automatically or bypass device input restrictions.", false, true,
      );
    }
  }

  async prepareGestures(signal?: AbortSignal): Promise<PreparedGestures> {
    this.gestureHelperPath = undefined;
    const prepared = await prepareGestures((args, options) => this.command(args, options), signal);
    this.gestureHelperPath = prepared.remotePath;
    return prepared;
  }

  async doubleTap(x: number, y: number, delayMs: number, signal?: AbortSignal): Promise<number> {
    return doubleTap((args, options) => this.command(args, options), this.gestureHelperPath, x, y, delayMs, signal);
  }

  async swipe(from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number, signal?: AbortSignal): Promise<void> {
    await this.input("swipe", [from.x, from.y, to.x, to.y, durationMs], signal);
  }

  async prepareTextInput(signal?: AbortSignal): Promise<PreparedTextInput> {
    this.textHelperPath = undefined;
    const prepared = await prepareTextInput((args, options) => this.command(args, options), signal);
    this.textHelperPath = prepared.remotePath;
    return prepared;
  }

  async typeText(text: string, signal?: AbortSignal, field?: ScreenElement, foreground?: ForegroundApp): Promise<void> {
    validateText(text);
    if (!isAdbText(text)) {
      if (!field || !foreground) {
        throw new MobileUseError("ELEMENT_CHANGED", "Unicode input requires a verified native field and foreground app.", "Observe and focus an approved non-password EditText again.");
      }
      await appendUnicodeText((args, options) => this.command(args, options), this.textHelperPath, text, field, foreground, signal);
      return;
    }
    // The allowlist excludes shell syntax and literal %, so only Android's space encoding is needed.
    await this.input("text", [text.split(" ").join("%s")], signal);
  }

  async key(key: "HOME" | "BACK" | "ENTER", signal?: AbortSignal): Promise<void> {
    await this.input("keyevent", [{ HOME: 3, BACK: 4, ENTER: 66 }[key]], signal);
  }

  async wake(signal?: AbortSignal): Promise<WakeResult> {
    let woken = false;
    try {
      // WAKEUP does not toggle an already awake display off.
      await this.input("keyevent", [224], signal);
      woken = true;
      const options = signal ? { signal } : {};
      let dismissed = false;
      let userId: number | undefined;
      for (let attempt = 0; attempt < 10; attempt++) {
        checkCancelled(signal);
        const output = await this.command(["shell", "dumpsys", "window", "policy"], options);
        const state = parseKeyguardState(output.toString("utf8"));
        if (userId !== undefined && userId !== state.userId) {
          throw new MobileUseError("WAKE_FAILED", "The Android user changed during wake.", "Unlock the intended user manually before continuing.");
        }
        userId = state.userId;
        if (state.showing || state.inputRestricted) {
          if (state.secure) {
            throw new MobileUseError(
              "MANUAL_UNLOCK_REQUIRED",
              "The phone requires manual authentication.",
              "Unlock it yourself using its PIN, password, pattern, or biometrics. Never send credentials to Copilot.",
            );
          }
          if (state.screenOn && !dismissed) {
            const response = await this.command(["shell", "wm", "dismiss-keyguard"], { ...options, mutating: true });
            if (response.toString("utf8").trim()) {
              throw new MobileUseError("WAKE_FAILED", "Android did not confirm the unsecured keyguard dismissal.", "Dismiss the lock screen manually; do not replay the action automatically.");
            }
            dismissed = true;
          }
        } else if (state.screenOn) {
          return { status: "awake-and-unlocked", keyguardDismissed: dismissed };
        }
        if (attempt < 9) await setTimeout(250, undefined, options);
      }
      throw new MobileUseError("WAKE_FAILED", "The display did not become awake and unlocked within the verification window.", "Check the phone and unlock it manually before continuing.");
    } catch (error) {
      const original = publicError(error);
      const failure = signal?.aborted
        ? new MobileUseError("CANCELLED", "The wake operation was cancelled.", "Check the phone before continuing; do not automatically replay the action.", false, original.actionMayHaveRun)
        : original;
      if (woken || failure.actionMayHaveRun || !(error instanceof MobileUseError)) {
        throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
      }
      throw failure;
    }
  }

  private async input(verb: "tap" | "swipe" | "text" | "keyevent", values: readonly (string | number)[], signal?: AbortSignal): Promise<void> {
    await this.command(["shell", "input", verb, ...values.map(String)], { mutating: true, ...(signal ? { signal } : {}) });
  }

  private async currentUser(signal?: AbortSignal): Promise<number> {
    const output = await this.command(["shell", "am", "get-current-user"], signal ? { signal } : {});
    return parseAndroidUser(output.toString("utf8"));
  }

  async listApps(signal?: AbortSignal): Promise<InstalledApps> {
    return this.appsForUser(await this.currentUser(signal), signal);
  }

  private async appsForUser(userId: number, signal?: AbortSignal): Promise<InstalledApps> {
    const output = await this.command(["shell", "pm", "list", "packages", "--user", String(userId)], signal ? { signal } : {});
    return parseInstalledApps(output.toString("utf8"), userId);
  }

  async getForegroundApp(signal?: AbortSignal): Promise<ForegroundApp | null> {
    const output = await this.command(["shell", "dumpsys", "activity", "activities"], signal ? { signal } : {});
    return parseForegroundApp(output.toString("utf8"));
  }

  private async requireInstalled(packageName: string, userId: number, signal?: AbortSignal): Promise<void> {
    if (!(await this.appsForUser(userId, signal)).apps.some((app) => app.packageName === packageName)) {
      throw new MobileUseError("APP_NOT_FOUND", "The requested app is not installed for the current Android user.", "List apps and use the exact requested package. No installation was attempted.");
    }
  }

  private async appMutation<T>(
    args: readonly string[],
    verify: (output: string) => Promise<T>,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<T> {
    let dispatched = false;
    try {
      const output = await this.command(args, { mutating: true, timeoutMs, ...(signal ? { signal } : {}) });
      dispatched = true;
      this.assertCurrent();
      checkCancelled(signal);
      checkCancelled(this.targetSignal);
      return await verify(output.toString("utf8"));
    } catch (error) {
      const failure = publicError(error);
      if (dispatched || failure.actionMayHaveRun || !(error instanceof MobileUseError)) {
        throw new MobileUseError(failure.code, failure.message, failure.remediation, false, true);
      }
      throw failure;
    }
  }

  async terminateApp(packageName: string, signal?: AbortSignal): Promise<AppOperationResult> {
    validatePackageName(packageName);
    const userId = await this.currentUser(signal);
    await this.requireInstalled(packageName, userId, signal);
    return this.appMutation(["shell", "am", "force-stop", "--user", String(userId), packageName], async (output) => {
      if (output.trim()) {
        throw new MobileUseError("APP_TERMINATE_FAILED", "Android did not confirm force-stop of the requested app.", "Check the app manually before repeating termination.");
      }
      const state = await this.command(["shell", "dumpsys", "package", packageName], signal ? { signal } : {});
      if (!parsePackageStopped(state.toString("utf8"), userId)) {
        throw new MobileUseError("APP_TERMINATE_FAILED", "The app is not marked stopped after force-stop.", "Check the app manually before repeating termination.");
      }
      return { status: "terminated", packageName, userId };
    }, signal);
  }

  async installApp(filePath: string, signal?: AbortSignal): Promise<AppOperationResult> {
    const apk = await localApkFile(filePath, signal);
    const userId = await this.currentUser(signal);
    return this.appMutation(["install", "--streaming", "--user", String(userId), apk], async (output) => {
      if (!/^(?:Performing Streamed Install\r?\n)?Success\s*$/.test(output.trim())) {
        throw new MobileUseError("APP_INSTALL_FAILED", "Android did not confirm the APK installation.", "Check the device's installed apps before considering another attempt. Do not bypass installation policy.");
      }
      return { status: "installed", packageName: null, userId };
    }, signal, 120_000);
  }

  async uninstallApp(packageName: string, signal?: AbortSignal): Promise<AppOperationResult> {
    validatePackageName(packageName);
    const userId = await this.currentUser(signal);
    await this.requireInstalled(packageName, userId, signal);
    return this.appMutation(["shell", "pm", "uninstall", "--user", String(userId), packageName], async (output) => {
      if (output.trim() !== "Success" ||
        (await this.appsForUser(userId, signal)).apps.some((app) => app.packageName === packageName)) {
        throw new MobileUseError("APP_UNINSTALL_FAILED", "Removal of the requested app was not confirmed.", "Check the current Android user's apps before considering another attempt.");
      }
      return { status: "uninstalled", packageName, userId };
    }, signal);
  }

  async launchApp(packageName: string, signal?: AbortSignal): Promise<number> {
    validatePackageName(packageName);
    const userId = await this.currentUser(signal);
    const options = signal ? { signal } : {};
    const resolved = (await this.command([
      "shell", "cmd", "package", "resolve-activity", "--brief", "--user", String(userId),
      "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-p", packageName,
    ], options)).toString("utf8");
    const components: string[] = [];
    for (const line of resolved.split("\n")) {
      const candidate = line.trim();
      const parts = candidate.split("/");
      if (parts.length === 2 && parts[0] === packageName && parts[1] &&
        /^\.?[A-Za-z0-9_.$]+$/.test(parts[1])) components.push(candidate);
    }
    const component = components.length === 1 ? components[0] : undefined;
    if (!component) {
      throw new MobileUseError("APP_NOT_FOUND", "No unique launcher was found for the requested installed app.", "Check the package name and current Android user; launching never installs an app.");
    }
    // Validated components cannot contain a single quote; quoting also preserves Java's $ names.
    const output = (await this.command(["shell", "am", "start", "-W", "--user", String(userId), "-n", `'${component}'`], {
      mutating: true, ...options,
    })).toString("utf8");
    if (!/^Status:\s*ok\s*$/m.test(output) || /^Error\b/m.test(output)) {
      throw new MobileUseError("APP_LAUNCH_FAILED", "Android did not confirm dispatch of the app launch.", "Observe the screen before attempting another launch.", false, true);
    }
    return userId;
  }
}
