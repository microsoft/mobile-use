import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import {
  androidForbiddenCopyPatterns,
  assertForbiddenAbsent,
  assertSafeOutDir,
  defaultAndroidOutDir,
  isSameOrAncestor,
  isSamePath,
  pathsOverlap,
  pluginRoot,
  protectedRepoDirectories,
  resolveCanonicalPath,
  root,
  runAndroidStudioTarget,
  verifyAndroidStudioArtifact,
} from "./build-plugin.mjs";

const defaultDistDir = path.join(root, "dist");
const usageMessage =
  "Usage: node scripts\\pack-android-plugin.mjs [--out-dir <path>] [--source-dir <path>] | --verify <zip-path> [--sha256 <path>] [--extract-dir <path>]";

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_MADE_BY = 0x0314; // Unix (3) + ZIP 2.0 (20)
const ZIP_VERSION_NEEDED = 20; // ZIP 2.0 (STORE / DEFLATE)
const ZIP_UTF8_FLAG = 0x0800; // Bit 11: UTF-8 file names, no encryption, no data descriptor
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_DOS_TIME = 0x0000; // 00:00:00
const ZIP_DOS_DATE = 0x2821; // 2000-01-01 (valid in every timezone and ZIP implementation)
const ZIP_EXTERNAL_FILE_ATTRS = (0o100644 << 16) >>> 0; // Regular file, rw-r--r--
const ZIP_UNIX_FILE_TYPE_MASK = 0o170000;
const ZIP_UNIX_SYMLINK_TYPE = 0o120000;
const ZIP_UINT16_MAX = 0xffff;
const ZIP_UINT32_MAX = 0xffffffff;

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const REQUIRED_ROOT_FILES = [
  "LICENSE",
  "THIRD_PARTY_NOTICES",
  "assets/mobile-use.png",
  "mcp.json",
  "plugin.json",
  "server/index.mjs",
  "skills/mobile-use/SKILL.md",
  "skills/mobile-use/references/screen-recording.md",
];

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

function compareCodePoints(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function getArchiveFileNames(version) {
  if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid package.json version for Android plugin release archive: ${version ?? "(missing)"}.`);
  }
  const zipFileName = `mobile-use-android-plugin-${version}.zip`;
  return {
    zipFileName,
    sha256FileName: `${zipFileName}.sha256`,
  };
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function formatSha256File(digestHex, zipFileName) {
  if (!/^[0-9a-f]{64}$/.test(digestHex)) {
    throw new Error(`Invalid SHA-256 digest: ${digestHex}`);
  }
  if (!zipFileName || /[\\/\r\n]/.test(zipFileName)) {
    throw new Error(`Invalid archive filename for SHA-256 file: ${zipFileName}`);
  }
  return `${digestHex}  ${zipFileName}\n`;
}

export function parseSha256File(content) {
  if (typeof content !== "string") {
    throw new Error("SHA-256 checksum file content must be a string.");
  }
  if (content.includes("\r")) {
    throw new Error("SHA-256 checksum file must use LF line endings.");
  }
  const match = /^([0-9a-f]{64})  ([^\n/\\]+)\n$/.exec(content);
  if (!match) {
    throw new Error("Invalid SHA-256 checksum file format; expected '<64-hex>  <filename>\\n'.");
  }
  return { digest: match[1], filename: match[2] };
}

export function validateArchiveEntryPath(entryPath) {
  if (typeof entryPath !== "string" || entryPath.length === 0) {
    throw new Error("Archive entry path must be a non-empty string.");
  }
  if (/[\x00-\x1f\x7f]/.test(entryPath)) {
    throw new Error(`Archive entry path contains control characters: ${JSON.stringify(entryPath)}.`);
  }
  if (entryPath.includes("\\")) {
    throw new Error(`Archive entry path must use forward slashes only: ${entryPath}.`);
  }
  if (entryPath.startsWith("/") || entryPath.endsWith("/")) {
    throw new Error(`Archive entry path must not have a leading or trailing slash: ${entryPath}.`);
  }
  if (/^[A-Za-z]:/.test(entryPath)) {
    throw new Error(`Archive entry path must not contain a drive letter: ${entryPath}.`);
  }
  const segments = entryPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Archive entry path contains an invalid segment (${JSON.stringify(segment)}): ${entryPath}.`);
    }
  }
  if (segments[0].includes(":")) {
    throw new Error(`Archive entry path must not contain a drive prefix: ${entryPath}.`);
  }
  if (Buffer.byteLength(entryPath, "utf8") > ZIP_UINT16_MAX) {
    throw new Error(`Archive entry path exceeds ZIP filename byte limit: ${entryPath}.`);
  }
  return entryPath;
}

export function validateArchiveEntries(entries, { requirePluginRootFiles = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("Archive must contain at least one file entry.");
  }
  if (entries.length > ZIP_UINT16_MAX) {
    throw new Error(`Archive exceeds ZIP32 entry limit (${entries.length} > ${ZIP_UINT16_MAX}).`);
  }

  const seenExact = new Set();
  const seenLower = new Set();

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Archive entry must be an object with path and data.");
    }
    const entryPath = validateArchiveEntryPath(entry.path);
    if (seenExact.has(entryPath)) {
      throw new Error(`Archive contains duplicate entry path: ${entryPath}.`);
    }
    const lower = entryPath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Archive contains case-colliding entry path: ${entryPath}.`);
    }
    seenExact.add(entryPath);
    seenLower.add(lower);

    if (!(entry.data instanceof Uint8Array)) {
      throw new Error(`Archive entry data must be a Buffer or Uint8Array: ${entryPath}.`);
    }
    if (entry.data.byteLength === 0) {
      throw new Error(`Archive entry must not be empty (0 bytes): ${entryPath}.`);
    }
    if (entry.data.byteLength > ZIP_UINT32_MAX) {
      throw new Error(`Archive entry exceeds ZIP32 size limit: ${entryPath}.`);
    }
  }

  if (requirePluginRootFiles) {
    const missing = REQUIRED_ROOT_FILES.filter((required) => !seenExact.has(required));
    if (missing.length > 0) {
      throw new Error(
        `Archive is missing required root-level Android plugin files (ensure there is no wrapper directory): ${missing.join(", ")}.`,
      );
    }
  }
}

export function createDeterministicZip(entries, options = {}) {
  validateArchiveEntries(entries, options);

  const sorted = [...entries].sort((left, right) => compareCodePoints(left.path, right.path));
  const localParts = [];
  const centralDirParts = [];
  let localHeaderOffset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.path, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const uncompressedSize = rawBuf.length;
    const entryCrc = crc32(rawBuf) >>> 0;
    const deflated = deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < uncompressedSize;
    const method = useDeflate ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
    const payload = useDeflate ? deflated : rawBuf;

    if (localHeaderOffset > ZIP_UINT32_MAX) {
      throw new Error(`ZIP local header offset exceeds ZIP32 limit for ${entry.path}.`);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(ZIP_DOS_TIME, 10);
    localHeader.writeUInt16LE(ZIP_DOS_DATE, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_HEADER_SIGNATURE, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
    centralHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(ZIP_DOS_TIME, 12);
    centralHeader.writeUInt16LE(ZIP_DOS_DATE, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(ZIP_EXTERNAL_FILE_ATTRS, 38);
    centralHeader.writeUInt32LE(localHeaderOffset, 42);
    centralDirParts.push(centralHeader, nameBuf);

    localHeaderOffset += 30 + nameBuf.length + payload.length;
  }

  const centralDirOffset = localHeaderOffset;
  const centralDirSize = centralDirParts.reduce((sum, part) => sum + part.length, 0);
  if (centralDirOffset > ZIP_UINT32_MAX || centralDirSize > ZIP_UINT32_MAX) {
    throw new Error("ZIP central directory exceeds ZIP32 limits.");
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralDirParts, eocd]);
}

export function readAndValidateZip(zipBuffer, options = {}) {
  const buf = Buffer.isBuffer(zipBuffer)
    ? zipBuffer
    : Buffer.from(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);
  if (buf.length < 22) {
    throw new Error("ZIP archive is truncated (smaller than EOCD record).");
  }

  const eocdOffset = buf.length - 22;
  if (buf.readUInt32LE(eocdOffset) !== ZIP_EOCD_SIGNATURE) {
    throw new Error("ZIP archive is missing a standard End of Central Directory record at EOF.");
  }
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const commentLength = buf.readUInt16LE(eocdOffset + 20);

  if (diskNumber !== 0 || cdStartDisk !== 0 || commentLength !== 0) {
    throw new Error("ZIP archive must be single-disk with no archive comment.");
  }
  if (entriesOnDisk !== totalEntries) {
    throw new Error(`ZIP EOCD entry count mismatch (${entriesOnDisk} != ${totalEntries}).`);
  }
  if (centralDirOffset + centralDirSize !== eocdOffset) {
    throw new Error("ZIP central directory bounds do not align with EOCD record.");
  }

  const entries = [];
  let cursor = centralDirOffset;
  const cdEnd = centralDirOffset + centralDirSize;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > cdEnd) {
      throw new Error(`ZIP central directory header #${index} is truncated.`);
    }
    if (buf.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_HEADER_SIGNATURE) {
      throw new Error(`ZIP central directory header #${index} has invalid signature.`);
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const dosTime = buf.readUInt16LE(cursor + 12);
    const dosDate = buf.readUInt16LE(cursor + 14);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const entryCommentLen = buf.readUInt16LE(cursor + 32);
    const entryDisk = buf.readUInt16LE(cursor + 34);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + entryCommentLen > cdEnd) {
      throw new Error(`ZIP central directory metadata #${index} is truncated.`);
    }
    if (entryDisk !== 0) {
      throw new Error(`ZIP entry #${index} references non-zero disk ${entryDisk}.`);
    }
    if ((flags & 0x0001) !== 0) {
      throw new Error(`ZIP entry #${index} must not be encrypted.`);
    }
    if ((flags & 0x0008) !== 0) {
      throw new Error(`ZIP entry #${index} must not use streaming data descriptors.`);
    }
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error(`ZIP entry #${index} uses unsupported compression method ${method}.`);
    }

    const entryPath = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    validateArchiveEntryPath(entryPath);

    const unixHost = (versionMadeBy >>> 8) === 3;
    const unixType = (externalAttrs >>> 16) & ZIP_UNIX_FILE_TYPE_MASK;
    if (unixHost && unixType === ZIP_UNIX_SYMLINK_TYPE) {
      throw new Error(`ZIP archive must not contain symlinks: ${entryPath}.`);
    }

    if (localHeaderOffset + 30 > centralDirOffset) {
      throw new Error(`ZIP local file header for ${entryPath} is out of bounds.`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
      throw new Error(`ZIP local file header for ${entryPath} has invalid signature.`);
    }
    const localFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const localCrc = buf.readUInt32LE(localHeaderOffset + 14);
    const localCompressedSize = buf.readUInt32LE(localHeaderOffset + 18);
    const localUncompressedSize = buf.readUInt32LE(localHeaderOffset + 22);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;

    if (dataOffset + compressedSize > centralDirOffset) {
      throw new Error(`ZIP payload for ${entryPath} extends past local data section.`);
    }
    const localName = buf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen).toString("utf8");
    if (
      localName !== entryPath ||
      localFlags !== flags ||
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new Error(`ZIP local header disagrees with central directory for ${entryPath}.`);
    }

    const compressedSlice = buf.subarray(dataOffset, dataOffset + compressedSize);
    const data = method === ZIP_METHOD_DEFLATE
      ? inflateRawSync(compressedSlice)
      : Buffer.from(compressedSlice);

    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP uncompressed size mismatch for ${entryPath} (${data.length} != ${uncompressedSize}).`);
    }
    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${entryPath}.`);
    }

    entries.push({
      path: entryPath,
      data,
      method,
      flags,
      dosTime,
      dosDate,
      externalAttrs,
      crc: expectedCrc,
    });
    cursor += 46 + nameLen + extraLen + entryCommentLen;
  }

  if (cursor !== cdEnd) {
    throw new Error("ZIP central directory has trailing unparsed bytes.");
  }

  validateArchiveEntries(entries, options);
  return entries;
}

async function collectArtifactEntries(sourceDir, baseDir = sourceDir) {
  const entries = [];
  for (const dirent of await readdir(sourceDir, { withFileTypes: true })) {
    const fullPath = path.join(sourceDir, dirent.name);
    if (dirent.isSymbolicLink()) {
      throw new Error(`Android plugin artifact must not contain symlinks: ${path.relative(baseDir, fullPath)}.`);
    }
    if (dirent.isDirectory()) {
      entries.push(...await collectArtifactEntries(fullPath, baseDir));
      continue;
    }
    if (!dirent.isFile()) {
      throw new Error(`Unexpected non-file entry in Android plugin artifact: ${path.relative(baseDir, fullPath)}.`);
    }
    const relPosix = path.relative(baseDir, fullPath).split(path.sep).join("/");
    validateArchiveEntryPath(relPosix);
    const data = await readFile(fullPath);
    if (data.length === 0) {
      throw new Error(`Android plugin artifact file must not be empty: ${relPosix}.`);
    }
    entries.push({ path: relPosix, data });
  }
  entries.sort((left, right) => compareCodePoints(left.path, right.path));
  return entries;
}

async function verifyExtraArtifactContents(artifactDir) {
  const logoBytes = await readFile(path.join(artifactDir, "assets", "mobile-use.png"));
  if (logoBytes.length < PNG_MAGIC.length || !logoBytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new Error("Android plugin assets/mobile-use.png is not a valid PNG file.");
  }
  const licenseText = await readFile(path.join(artifactDir, "LICENSE"), "utf8");
  if (!licenseText.includes("MIT License")) {
    throw new Error("Android plugin LICENSE does not contain MIT License text.");
  }
  assertForbiddenAbsent(licenseText, androidForbiddenCopyPatterns, "LICENSE");
}

async function assertSafeZipOutDir(outDir) {
  const canonicalRoot = await resolveCanonicalPath(root);
  const canonicalPluginRoot = await resolveCanonicalPath(pluginRoot);
  const canonicalOutDir = await resolveCanonicalPath(outDir);

  if (isSameOrAncestor(canonicalOutDir, canonicalRoot)) {
    throw new Error(`Refusing to write release archive to repository root or ancestor: ${canonicalOutDir}.`);
  }
  if (pathsOverlap(canonicalOutDir, canonicalPluginRoot)) {
    throw new Error(`Refusing to write release archive into tracked plugin directory: ${canonicalOutDir}.`);
  }
  for (const protectedName of protectedRepoDirectories) {
    const canonicalProtected = await resolveCanonicalPath(path.join(canonicalRoot, protectedName));
    if (pathsOverlap(canonicalOutDir, canonicalProtected)) {
      throw new Error(`Refusing to write release archive into protected repository path: ${canonicalOutDir}.`);
    }
  }

  try {
    const existing = await stat(canonicalOutDir);
    if (!existing.isDirectory()) {
      throw new Error(`Release archive output path is not a directory: ${canonicalOutDir}.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return canonicalOutDir;
}

async function resetDirectory(dir) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dir)) {
    await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

async function assertSafeOutputFilePath(filePath) {
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink at release output path: ${filePath}.`);
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-file entry at release output path: ${filePath}.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function writeOutputFileAtomically(filePath, data, encoding = undefined) {
  await assertSafeOutputFilePath(filePath);
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  try {
    await writeFile(tempPath, data, encoding ? { encoding, flag: "wx" } : { flag: "wx" });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function extractValidatedZip(zipBuffer, destinationDir, options = {}) {
  const entries = readAndValidateZip(zipBuffer, options);
  const canonicalDest = await resolveCanonicalPath(destinationDir);
  await mkdir(canonicalDest, { recursive: true });

  for (const entry of entries) {
    const targetPath = path.resolve(canonicalDest, ...entry.path.split("/"));
    if (!isSameOrAncestor(canonicalDest, targetPath) || isSamePath(canonicalDest, targetPath)) {
      throw new Error(`ZIP entry escapes destination directory: ${entry.path}.`);
    }
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, entry.data);
  }
  return entries;
}

export async function packAndroidPlugin({ outDir = null, sourceDir = null } = {}) {
  const packageInfo = await readJson(path.join(root, "package.json"));
  const { zipFileName, sha256FileName } = getArchiveFileNames(packageInfo.version);
  const targetOutDir = await assertSafeZipOutDir(outDir ?? defaultDistDir);

  let artifactDir = sourceDir;
  let tempBuildDir = null;

  try {
    if (artifactDir !== null) {
      const sourceStats = await lstat(artifactDir);
      if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
        throw new Error(`--source-dir must be a real directory: ${artifactDir}.`);
      }
      const canonicalSource = await resolveCanonicalPath(artifactDir);
      if (isSameOrAncestor(canonicalSource, targetOutDir)) {
        throw new Error(`Refusing to write release archive inside --source-dir: ${targetOutDir}.`);
      }
    } else if (outDir === null) {
      const manifest = await readJson(path.join(pluginRoot, "plugin.json"));
      const mcp = await readJson(path.join(pluginRoot, "mcp.json"));
      await runAndroidStudioTarget({ packageInfo, manifest, mcp, outDir: defaultAndroidOutDir, check: false });
      artifactDir = defaultAndroidOutDir;
    } else {
      tempBuildDir = await mkdtemp(path.join(tmpdir(), "mobile-use-android-pack-stage-"));
      const manifest = await readJson(path.join(pluginRoot, "plugin.json"));
      const mcp = await readJson(path.join(pluginRoot, "mcp.json"));
      await runAndroidStudioTarget({ packageInfo, manifest, mcp, outDir: tempBuildDir, check: false });
      artifactDir = tempBuildDir;
    }

    await verifyAndroidStudioArtifact(artifactDir, packageInfo);
    await verifyExtraArtifactContents(artifactDir);

    const entries = await collectArtifactEntries(artifactDir);
    const zipBuffer = createDeterministicZip(entries);
    const validatedEntries = readAndValidateZip(zipBuffer);
    const digest = sha256Hex(zipBuffer);
    const sha256Text = formatSha256File(digest, zipFileName);

    await mkdir(targetOutDir, { recursive: true });
    const zipPath = path.join(targetOutDir, zipFileName);
    const sha256Path = path.join(targetOutDir, sha256FileName);
    await assertSafeOutputFilePath(zipPath);
    await assertSafeOutputFilePath(sha256Path);
    await writeOutputFileAtomically(zipPath, zipBuffer);
    await writeOutputFileAtomically(sha256Path, sha256Text, "utf8");

    return {
      version: packageInfo.version,
      zipPath,
      sha256Path,
      sha256: digest,
      sizeBytes: zipBuffer.length,
      entries: validatedEntries.map((entry) => entry.path),
    };
  } finally {
    if (tempBuildDir !== null) {
      await rm(tempBuildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

export async function verifyAndroidPluginZip({ zipPath, sha256Path = null, extractDir = null }) {
  const packageInfo = await readJson(path.join(root, "package.json"));
  const resolvedZipPath = path.resolve(zipPath);
  const resolvedShaPath = path.resolve(sha256Path ?? `${resolvedZipPath}.sha256`);

  const zipBuffer = await readFile(resolvedZipPath);
  const sha256Content = await readFile(resolvedShaPath, "utf8");
  const { digest: expectedDigest, filename: expectedFilename } = parseSha256File(sha256Content);
  const actualFilename = path.basename(resolvedZipPath);
  if (expectedFilename !== actualFilename) {
    throw new Error(
      `SHA-256 filename mismatch: expected ${expectedFilename} from checksum file, got ${actualFilename}.`,
    );
  }
  const actualDigest = sha256Hex(zipBuffer);
  if (actualDigest !== expectedDigest) {
    throw new Error(`SHA-256 digest mismatch for ${actualFilename}: expected ${expectedDigest}, got ${actualDigest}.`);
  }

  let tempExtractDir = null;
  let targetExtractDir;
  if (extractDir !== null) {
    const zipEntryPath = path.join(
      await resolveCanonicalPath(path.dirname(resolvedZipPath)),
      path.basename(resolvedZipPath),
    );
    const shaEntryPath = path.join(
      await resolveCanonicalPath(path.dirname(resolvedShaPath)),
      path.basename(resolvedShaPath),
    );
    targetExtractDir = await assertSafeOutDir(extractDir, "android-studio", [resolvedZipPath, resolvedShaPath]);
    if (pathsOverlap(targetExtractDir, zipEntryPath) || pathsOverlap(targetExtractDir, shaEntryPath)) {
      throw new Error(`Refusing to extract into directory overlapping release input path: ${targetExtractDir}.`);
    }
    await resetDirectory(targetExtractDir);
  } else {
    tempExtractDir = await mkdtemp(path.join(tmpdir(), "mobile-use-android-verify-"));
    targetExtractDir = tempExtractDir;
  }

  try {
    const entries = await extractValidatedZip(zipBuffer, targetExtractDir);
    await verifyAndroidStudioArtifact(targetExtractDir, packageInfo);
    await verifyExtraArtifactContents(targetExtractDir);
    return {
      version: packageInfo.version,
      zipPath: resolvedZipPath,
      sha256Path: resolvedShaPath,
      sha256: actualDigest,
      entries: entries.map((entry) => entry.path),
      extractedDir: extractDir !== null ? targetExtractDir : null,
    };
  } finally {
    if (tempExtractDir !== null) {
      await rm(tempExtractDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

function parseCliArgs(argv) {
  let outDir = null;
  let sourceDir = null;
  let verifyZip = null;
  let sha256Path = null;
  let extractDir = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      if (outDir !== null) throw new Error(`Duplicate --out-dir flag. ${usageMessage}`);
      const value = arg === "--out-dir" ? argv[++i] : arg.slice("--out-dir=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --out-dir value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      outDir = path.resolve(process.cwd(), value);
      continue;
    }
    if (arg === "--source-dir" || arg.startsWith("--source-dir=")) {
      if (sourceDir !== null) throw new Error(`Duplicate --source-dir flag. ${usageMessage}`);
      const value = arg === "--source-dir" ? argv[++i] : arg.slice("--source-dir=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --source-dir value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      sourceDir = path.resolve(process.cwd(), value);
      continue;
    }
    if (arg === "--verify" || arg.startsWith("--verify=")) {
      if (verifyZip !== null) throw new Error(`Duplicate --verify flag. ${usageMessage}`);
      const value = arg === "--verify" ? argv[++i] : arg.slice("--verify=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --verify value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      verifyZip = path.resolve(process.cwd(), value);
      continue;
    }
    if (arg === "--sha256" || arg.startsWith("--sha256=")) {
      if (sha256Path !== null) throw new Error(`Duplicate --sha256 flag. ${usageMessage}`);
      const value = arg === "--sha256" ? argv[++i] : arg.slice("--sha256=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --sha256 value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      sha256Path = path.resolve(process.cwd(), value);
      continue;
    }
    if (arg === "--extract-dir" || arg.startsWith("--extract-dir=")) {
      if (extractDir !== null) throw new Error(`Duplicate --extract-dir flag. ${usageMessage}`);
      const value = arg === "--extract-dir" ? argv[++i] : arg.slice("--extract-dir=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --extract-dir value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      extractDir = path.resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}. ${usageMessage}`);
  }

  if (verifyZip !== null && (outDir !== null || sourceDir !== null)) {
    throw new Error(`--verify cannot be combined with --out-dir or --source-dir. ${usageMessage}`);
  }
  if (verifyZip === null && (sha256Path !== null || extractDir !== null)) {
    throw new Error(`--sha256 and --extract-dir require --verify. ${usageMessage}`);
  }

  return { outDir, sourceDir, verifyZip, sha256Path, extractDir };
}

async function isDirectExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const entryPath = await resolveCanonicalPath(process.argv[1]);
  const modulePath = await resolveCanonicalPath(fileURLToPath(moduleUrl));
  return isSamePath(entryPath, modulePath);
}

if (await isDirectExecution(import.meta.url)) {
  const { outDir, sourceDir, verifyZip, sha256Path, extractDir } = parseCliArgs(process.argv.slice(2));
  if (verifyZip !== null) {
    const verified = await verifyAndroidPluginZip({ zipPath: verifyZip, sha256Path, extractDir });
    console.log(
      `Verified ${path.relative(root, verified.zipPath) || verified.zipPath} (${verified.entries.length} files, sha256 ${verified.sha256}).`,
    );
  } else {
    const packed = await packAndroidPlugin({ outDir, sourceDir });
    console.log(
      `Packed ${path.relative(root, packed.zipPath) || packed.zipPath} (${packed.entries.length} files, ${packed.sizeBytes} bytes, sha256 ${packed.sha256}).`,
    );
  }
}
