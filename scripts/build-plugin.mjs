import { build } from "esbuild";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = path.join(root, "plugins", "mobile-use");
const defaultAndroidOutDir = path.join(root, "dist", "mobile-use-android");
const validTargets = new Set(["awesome-copilot", "android-studio", "all"]);
const usageMessage =
  "Usage: node scripts\\build-plugin.mjs [--target awesome-copilot|android-studio|all] [--out-dir <path>] [--check] [--marketplace]";

const androidForbiddenMetafileInputs = [
  /(?:^|\/)src\/ios\//,
  /(?:^|\/)src\/prompts\/multi-platform\//,
  /(?:^|\/)src\/multi-platform-service\.ts$/,
  /(?:^|\/)src\/service-factory\.ts$/,
  /(?:^|\/)src\/tools\.ts$/,
  /(?:^|\/)node_modules\/plist\//,
];

const androidForbiddenGlobalPatterns = [
  { label: "plist", pattern: /\bplist\b/i },
  { label: "mobile_ios_runtime", pattern: /mobile_ios_runtime/i },
  { label: "ios-setup.md", pattern: /ios-setup\.md/i },
];

const androidForbiddenBundlePatterns = [
  ...androidForbiddenGlobalPatterns,
  { label: "WebDriverAgent", pattern: /WebDriverAgent/i },
  { label: "MOBILE_USE_WDA_URL", pattern: /MOBILE_USE_WDA_URL/i },
  { label: "MOBILE_USE_IOS_*", pattern: /MOBILE_USE_IOS_/i },
  { label: "go-ios", pattern: /go-ios/i },
];

const androidForbiddenCopyPatterns = [
  ...androidForbiddenGlobalPatterns,
  { label: "iOS", pattern: /\bios\b/i },
  { label: "WDA", pattern: /\bwda\b/i },
  { label: "WebDriverAgent", pattern: /webdriveragent/i },
  { label: "go-ios", pattern: /go-ios/i },
  { label: "Apple USB", pattern: /apple usb/i },
  { label: "MOBILE_USE_WDA_URL", pattern: /mobile_use_wda_url/i },
  { label: "MOBILE_USE_IOS_*", pattern: /mobile_use_ios_/i },
  { label: "MOBILE_USE_PLATFORM", pattern: /mobile_use_platform/i },
];

function parseCliArgs(argv) {
  let check = false;
  let marketplace = false;
  let explicitTarget = null;
  let outDir = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      if (check) throw new Error(`Duplicate --check flag. ${usageMessage}`);
      check = true;
      continue;
    }
    if (arg === "--marketplace") {
      if (marketplace || explicitTarget !== null) {
        throw new Error(`--marketplace cannot be duplicated or combined with --target. ${usageMessage}`);
      }
      marketplace = true;
      continue;
    }
    if (arg === "--target" || arg.startsWith("--target=")) {
      if (explicitTarget !== null || marketplace) {
        throw new Error(`--target cannot be duplicated or combined with --marketplace. ${usageMessage}`);
      }
      const value = arg === "--target" ? argv[++i] : arg.slice("--target=".length);
      if (!value || value.startsWith("--") || !validTargets.has(value)) {
        throw new Error(`Invalid --target value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      explicitTarget = value;
      continue;
    }
    if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      if (outDir !== null) throw new Error(`Duplicate --out-dir flag. ${usageMessage}`);
      const value = arg === "--out-dir" ? argv[++i] : arg.slice("--out-dir=".length);
      if (!value || !value.trim() || value.startsWith("--")) {
        throw new Error(`Invalid --out-dir value: ${value ?? "(missing)"}. ${usageMessage}`);
      }
      outDir = path.resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}. ${usageMessage}`);
  }

  const target = marketplace
    ? "awesome-copilot"
    : explicitTarget ?? (check ? "all" : "awesome-copilot");

  if (outDir !== null && check) {
    throw new Error(`--out-dir cannot be combined with --check. ${usageMessage}`);
  }
  if (outDir !== null && target === "all") {
    throw new Error(`--out-dir cannot be combined with --target all. ${usageMessage}`);
  }

  return { check, target, outDir };
}

const protectedRepoDirectories = [
  "src",
  "scripts",
  "plugins",
  "third_party",
  "node_modules",
  "test",
  "docs",
  ".git",
  ".github",
  "android-gesture-helper",
  "android-text-helper",
];

const ownedPluginOutputEntries = new Set([
  "plugin.json",
  "mcp.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES",
  "assets",
  "server",
  "skills",
]);

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSamePath(left, right) {
  return path.relative(normalizeForCompare(left), normalizeForCompare(right)) === "";
}

function isSameOrAncestor(candidate, targetPath) {
  const rel = path.relative(normalizeForCompare(candidate), normalizeForCompare(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathsOverlap(left, right) {
  return isSameOrAncestor(left, right) || isSameOrAncestor(right, left);
}

async function resolveCanonicalPath(targetPath, maxSymlinkHops = 40) {
  let current = path.resolve(targetPath);
  const tail = [];
  let hops = 0;

  while (true) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      try {
        const linkStats = await lstat(current);
        if (linkStats.isSymbolicLink()) {
          if (++hops > maxSymlinkHops) {
            throw new Error(`Too many symbolic links while resolving output directory: ${targetPath}.`);
          }
          const linkTarget = await readlink(current);
          current = path.resolve(path.dirname(current), linkTarget);
          continue;
        }
      } catch (lstatError) {
        if (lstatError.code !== "ENOENT" && lstatError.code !== "ENOTDIR") throw lstatError;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function isStrictlyInsideOwnedDist(canonicalOutDir, canonicalRoot) {
  const canonicalDistRoot = await resolveCanonicalPath(path.join(canonicalRoot, "dist"));
  return (
    isSameOrAncestor(canonicalRoot, canonicalDistRoot) &&
    !isSamePath(canonicalRoot, canonicalDistRoot) &&
    isSameOrAncestor(canonicalDistRoot, canonicalOutDir) &&
    !isSamePath(canonicalDistRoot, canonicalOutDir)
  );
}

async function isOwnedPluginOutputDirectory(canonicalDir) {
  const entries = await readdir(canonicalDir, { withFileTypes: true });
  if (entries.length === 0) return true;
  if (entries.some((entry) => entry.isSymbolicLink() || !ownedPluginOutputEntries.has(entry.name))) {
    return false;
  }
  try {
    const manifestStat = await lstat(path.join(canonicalDir, "plugin.json"));
    const mcpStat = await lstat(path.join(canonicalDir, "mcp.json"));
    if (!manifestStat.isFile() || !mcpStat.isFile()) return false;
    const emittedManifest = await readJson(path.join(canonicalDir, "plugin.json"));
    const emittedMcp = await readJson(path.join(canonicalDir, "mcp.json"));
    return emittedManifest?.name === "mobile-use" && Boolean(emittedMcp?.mcpServers?.["mobile-use"]);
  } catch {
    return false;
  }
}

async function assertSafeOutDir(outDir, target, extraProtectedPaths = []) {
  const canonicalRoot = await resolveCanonicalPath(root);
  const canonicalPluginRoot = await resolveCanonicalPath(pluginRoot);
  const canonicalOutDir = await resolveCanonicalPath(outDir);

  if (isSameOrAncestor(canonicalOutDir, canonicalRoot)) {
    throw new Error(`Refusing to write plugin output to repository root or ancestor: ${canonicalOutDir}.`);
  }
  if (pathsOverlap(canonicalOutDir, canonicalPluginRoot)) {
    if (target === "android-studio") {
      throw new Error(`Refusing to write android-studio output into tracked plugin directory: ${canonicalOutDir}.`);
    }
    throw new Error(
      `Refusing to write awesome-copilot output into tracked plugin directory: ${canonicalOutDir}. Omit --out-dir to update plugins\\mobile-use in place.`,
    );
  }

  const protectedPaths = [
    ...protectedRepoDirectories.map((entry) => path.join(canonicalRoot, entry)),
    ...extraProtectedPaths,
  ];
  for (const protectedPath of protectedPaths) {
    const canonicalProtected = await resolveCanonicalPath(protectedPath);
    if (pathsOverlap(canonicalOutDir, canonicalProtected)) {
      throw new Error(`Refusing to write ${target} output to protected build input path: ${canonicalOutDir}.`);
    }
  }

  try {
    const existingStats = await stat(canonicalOutDir);
    if (!existingStats.isDirectory()) {
      throw new Error(`Refusing to write ${target} output to non-directory path: ${canonicalOutDir}.`);
    }
    const ownedDist = await isStrictlyInsideOwnedDist(canonicalOutDir, canonicalRoot);
    if (!ownedDist && !(await isOwnedPluginOutputDirectory(canonicalOutDir))) {
      throw new Error(
        `Refusing to clean existing non-empty directory that is not an owned mobile-use build output: ${canonicalOutDir}.`,
      );
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return canonicalOutDir;
}

const normalizeLf = (text) => text.replace(/\r\n/g, "\n");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

function validateSkillContent(rawSkill, displayPath) {
  const normalized = normalizeLf(rawSkill);
  const lineCount = normalized.split("\n").length;
  if (lineCount > 500) {
    throw new Error(`Skill exceeds 500-line limit (${lineCount} lines): ${displayPath}.`);
  }
  if (!/^---\nname: mobile-use\ndescription: /.test(normalized)) {
    throw new Error(`Skill is missing required mobile-use frontmatter: ${displayPath}.`);
  }
  return normalized;
}

function assertForbiddenAbsent(content, patterns, fileLabel) {
  for (const { label, pattern } of patterns) {
    if (pattern.test(content)) {
      throw new Error(`Android-only plugin artifact ${fileLabel} contains forbidden reference: ${label}.`);
    }
  }
}

async function listFilesRecursive(dir, baseDir = dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      files.push(path.relative(baseDir, full));
    } else {
      throw new Error(`Unexpected non-file entry in plugin output: ${path.relative(baseDir, full)}.`);
    }
  }
  return files.sort();
}

async function resetDirectory(dir) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dir)) {
    await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

function validateSharedMetadata(packageInfo, manifest, mcp) {
  if (
    manifest.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" ||
    manifest.name !== "mobile-use" ||
    manifest.version !== packageInfo.version ||
    manifest.license !== "MIT" || packageInfo.license !== "MIT" ||
    mcp.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
  ) {
    throw new Error("Plugin manifest, schema, or package version is inconsistent.");
  }
}

async function bundleServer(entryPoint, outFilePath, target, packageInfo) {
  const rootPackageJsonPath = path.join(root, "package.json");
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entryPoint],
    outfile: outFilePath,
    write: false,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    legalComments: "eof",
    metafile: true,
    plugins: [
      {
        name: "minimal-root-package-json",
        setup(buildApi) {
          buildApi.onLoad({ filter: /package\.json$/ }, (args) => {
            if (path.relative(rootPackageJsonPath, args.path) !== "") return null;
            return {
              contents: JSON.stringify({ version: packageInfo.version }),
              loader: "json",
            };
          });
        },
      },
    ],
    banner: {
      js: 'import { createRequire as mobileUseCreateRequire } from "node:module"; const require = mobileUseCreateRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
  if (result.outputFiles.length !== 1) {
    throw new Error("Plugin build did not produce exactly one server bundle.");
  }

  for (const bundle of Object.values(result.metafile.outputs)) {
    for (const dependency of bundle.imports) {
      if (dependency.external && !isBuiltin(dependency.path)) {
        throw new Error(`Plugin runtime dependency was not bundled: ${dependency.path}.`);
      }
    }
  }

  if (target === "android-studio") {
    const forbiddenInputs = [];
    for (const input of Object.keys(result.metafile.inputs)) {
      const normalizedRaw = input.replace(/\\/g, "/");
      const normalizedRel = path.relative(root, path.resolve(root, input)).replace(/\\/g, "/");
      if (androidForbiddenMetafileInputs.some((forbidden) => forbidden.test(normalizedRaw) || forbidden.test(normalizedRel))) {
        forbiddenInputs.push(normalizedRel);
      }
    }
    if (forbiddenInputs.length > 0) {
      throw new Error(`Android-only server bundle must not include: ${forbiddenInputs.sort().join(", ")}.`);
    }
  }

  const dependencies = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    const parts = path.resolve(root, input).split(path.sep);
    const index = parts.lastIndexOf("node_modules");
    if (index < 0) continue;
    const count = parts[index + 1]?.startsWith("@") ? 3 : 2;
    const directory = parts.slice(0, index + count).join(path.sep);
    dependencies.set(directory, await readJson(path.join(directory, "package.json")));
  }

  if (target === "android-studio") {
    for (const dependency of dependencies.values()) {
      if (dependency.name === "plist") {
        throw new Error("Android-only server bundle must not depend on plist.");
      }
    }
  }

  // esbuild cannot see dependencies that the published SDK has already bundled.
  for (const dependency of [...dependencies.values()]) {
    if (dependency.name !== "@modelcontextprotocol/server") continue;
    const relative = path.join("npm-licenses", ...dependency.name.split("/"), dependency.version);
    const auditDirectory = path.join(root, "third_party", relative);
    const auditFile = path.join(auditDirectory, "embedded-dependencies.json");
    if (!existsSync(auditFile) || !existsSync(path.join(auditDirectory, "PROVENANCE"))) {
      throw new Error(`Embedded dependency audit/provenance missing for ${dependency.name}@${dependency.version}.`);
    }
    const embeddedDependencies = await readJson(auditFile);
    for (const embedded of embeddedDependencies) {
      const embeddedRelative = path.join("npm-licenses", ...embedded.name.split("/"), embedded.version);
      const directory = path.join(root, "third_party", embeddedRelative);
      if (!existsSync(path.join(directory, "LICENSE")) || !existsSync(path.join(directory, "PROVENANCE"))) {
        throw new Error(`License/provenance missing for embedded dependency ${embedded.name}@${embedded.version}.`);
      }
      dependencies.set(directory, embedded);
    }
  }

  let notices = await readFile(path.join(root, "THIRD_PARTY_NOTICES"), "utf8");
  if (target === "android-studio") {
    notices = notices.replace(
      /Android Platform-Tools, go-ios, Apple USB services, Node\.js, OEM drivers,\r?\nWebDriverAgent and other phone-side software are not\r?\nredistributed by this plugin\./,
      "Android Platform-Tools, Node.js, OEM drivers and other phone-side software are\nnot redistributed by this plugin.",
    );
  }
  for (const [directory, dependency] of [...dependencies].sort((a, b) =>
    a[1].name.localeCompare(b[1].name),
  )) {
    const files = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^(licen[cs]e|notice)(?:[._-].*)?$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    notices += `\n\n=== ${dependency.name}@${dependency.version} (${dependency.license}) ===\n`;
    if (!files.some((file) => /^licen[cs]e/i.test(file))) {
      const fallback = path.join(root, "third_party", "npm-licenses", ...dependency.name.split("/"), dependency.version, "LICENSE");
      if (!existsSync(fallback)) {
        throw new Error(`License text missing for bundled dependency ${dependency.name}@${dependency.version}.`);
      }
      notices += `\n--- Version-pinned upstream LICENSE; provenance retained in the source repository ---\n${await readFile(fallback, "utf8")}`;
    }
    for (const file of files) {
      notices += `\n--- ${file} ---\n${await readFile(path.join(directory, file), "utf8")}`;
    }
  }

  const inputPaths = Object.keys(result.metafile.inputs).map((input) => path.resolve(root, input));

  return {
    bundleText: normalizeLf(result.outputFiles[0].text),
    notices: normalizeLf(notices),
    dependencies,
    inputPaths,
  };
}

async function runAwesomeCopilotTarget({ packageInfo, manifest, mcp, outDir, check }) {
  validateSharedMetadata(packageInfo, manifest, mcp);

  const requiredAuthored = [
    "plugin.json",
    "mcp.json",
    path.join("assets", "mobile-use.png"),
    path.join("skills", "mobile-use", "SKILL.md"),
    path.join("skills", "mobile-use", "references", "screen-recording.md"),
    path.join("skills", "mobile-use", "references", "ios-setup.md"),
  ];
  const requiredAuthoredPaths = requiredAuthored.map((relative) => path.join(pluginRoot, relative));
  for (const relative of requiredAuthored) {
    if (!existsSync(path.join(pluginRoot, relative))) {
      throw new Error(`Plugin artifact is incomplete: ${relative}.`);
    }
  }

  const authoredSkillPath = path.join(pluginRoot, "skills", "mobile-use", "SKILL.md");
  validateSkillContent(
    await readFile(authoredSkillPath, "utf8"),
    path.join("plugins", "mobile-use", "skills", "mobile-use", "SKILL.md"),
  );

  const staticInputs = [
    ...requiredAuthoredPaths,
    path.join(root, "LICENSE"),
    path.join(root, "THIRD_PARTY_NOTICES"),
    path.join(root, "package.json"),
  ];
  const destination = outDir !== null
    ? await assertSafeOutDir(outDir, "awesome-copilot", staticInputs)
    : pluginRoot;

  const { bundleText, notices, dependencies, inputPaths } = await bundleServer(
    path.join(root, "src", "index.ts"),
    path.join(destination, "server", "index.mjs"),
    "awesome-copilot",
    packageInfo,
  );
  // The tracked plugin uses LF even when source files are checked out with CRLF.
  const generated = [
    [path.join("server", "index.mjs"), bundleText],
    ["LICENSE", normalizeLf(await readFile(path.join(root, "LICENSE"), "utf8"))],
    ["THIRD_PARTY_NOTICES", notices],
  ];

  if (check) {
    const expectedEntries = new Set(["plugin.json", "mcp.json", "assets", "skills", "server", "LICENSE", "THIRD_PARTY_NOTICES"]);
    const differences = (await readdir(pluginRoot)).filter((entry) => !expectedEntries.has(entry));
    try {
      for (const entry of await readdir(path.join(pluginRoot, "server"))) {
        if (entry !== "index.mjs") differences.push(path.join("server", entry));
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      differences.push("server");
    }
    for (const [relative, expected] of generated) {
      try {
        const actual = await readFile(path.join(pluginRoot, relative), "utf8");
        if (normalizeLf(actual) !== expected) differences.push(relative);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        differences.push(relative);
      }
    }
    if (differences.length > 0) {
      throw new Error(
        `Plugin package is out of date: ${differences.join(", ")}. Run npm run build:plugin and commit the regenerated assets in plugins\\mobile-use.`,
      );
    }
    console.log(`Verified plugins\\mobile-use (${dependencies.size} bundled dependencies).`);
    return;
  }

  if (outDir === null) {
    await rm(path.join(pluginRoot, "server"), { recursive: true, force: true });
    await rm(path.join(pluginRoot, "licenses"), { recursive: true, force: true });
    await mkdir(path.join(pluginRoot, "server"), { recursive: true });
    for (const [relative, contents] of generated) {
      await writeFile(path.join(pluginRoot, relative), contents);
    }
    console.log(`Built plugins\\mobile-use (${dependencies.size} bundled dependencies). Authored manifests, assets, and skills are unchanged.`);
    return;
  }

  const verifiedDestination = await assertSafeOutDir(destination, "awesome-copilot", [...staticInputs, ...inputPaths]);
  await resetDirectory(verifiedDestination);
  await mkdir(path.join(verifiedDestination, "assets"), { recursive: true });
  await mkdir(path.join(verifiedDestination, "server"), { recursive: true });
  await mkdir(path.join(verifiedDestination, "skills", "mobile-use", "references"), { recursive: true });
  for (const relative of requiredAuthored) {
    const sourcePath = path.join(pluginRoot, relative);
    const targetPath = path.join(verifiedDestination, relative);
    if (relative.endsWith(".png")) {
      await writeFile(targetPath, await readFile(sourcePath));
    } else {
      await writeFile(targetPath, normalizeLf(await readFile(sourcePath, "utf8")));
    }
  }
  for (const [relative, contents] of generated) {
    await writeFile(path.join(verifiedDestination, relative), contents);
  }
  console.log(`Built ${path.relative(root, verifiedDestination) || verifiedDestination} (${dependencies.size} bundled dependencies).`);
}

async function verifyAndroidStudioArtifact(outDir, packageInfo) {
  const expectedFiles = [
    "LICENSE",
    "THIRD_PARTY_NOTICES",
    path.join("assets", "mobile-use.png"),
    "mcp.json",
    "plugin.json",
    path.join("server", "index.mjs"),
    path.join("skills", "mobile-use", "SKILL.md"),
    path.join("skills", "mobile-use", "references", "screen-recording.md"),
  ].sort();

  const actualFiles = await listFilesRecursive(outDir);
  if (actualFiles.join("\n") !== expectedFiles.join("\n")) {
    throw new Error(
      `Android-only plugin artifact layout mismatch.\nExpected: ${expectedFiles.join(", ")}\nActual: ${actualFiles.join(", ")}`,
    );
  }
  if (existsSync(path.join(outDir, "skills", "mobile-use", "references", "ios-setup.md"))) {
    throw new Error("Android-only plugin artifact must not contain references/ios-setup.md.");
  }

  const emittedManifest = await readJson(path.join(outDir, "plugin.json"));
  const emittedMcp = await readJson(path.join(outDir, "mcp.json"));
  validateSharedMetadata(packageInfo, emittedManifest, emittedMcp);
  if (
    emittedMcp.mcpServers?.["mobile-use"]?.command !== "node" ||
    emittedMcp.mcpServers?.["mobile-use"]?.args?.[0] !== "${PLUGIN_ROOT}/server/index.mjs" ||
    emittedMcp.mcpServers?.["mobile-use"]?.cwd !== "${PLUGIN_ROOT}"
  ) {
    throw new Error("Android-only mcp.json launcher configuration is invalid.");
  }

  const skillPath = path.join(outDir, "skills", "mobile-use", "SKILL.md");
  const skillText = validateSkillContent(await readFile(skillPath, "utf8"), path.join("skills", "mobile-use", "SKILL.md"));
  assertForbiddenAbsent(skillText, androidForbiddenCopyPatterns, "skills/mobile-use/SKILL.md");

  for (const relative of [
    "plugin.json",
    "mcp.json",
    "THIRD_PARTY_NOTICES",
    path.join("skills", "mobile-use", "references", "screen-recording.md"),
  ]) {
    const text = await readFile(path.join(outDir, relative), "utf8");
    assertForbiddenAbsent(text, androidForbiddenCopyPatterns, relative.replace(/\\/g, "/"));
  }

  const bundleText = await readFile(path.join(outDir, "server", "index.mjs"), "utf8");
  assertForbiddenAbsent(bundleText, androidForbiddenBundlePatterns, "server/index.mjs");
}

async function runAndroidStudioTarget({ packageInfo, manifest, mcp, outDir, check }) {
  validateSharedMetadata(packageInfo, manifest, mcp);

  const requiredSources = [
    path.join(root, "src", "index-android.ts"),
    path.join(root, "src", "prompts", "android", "SKILL.md"),
    path.join(pluginRoot, "plugin.json"),
    path.join(pluginRoot, "mcp.json"),
    path.join(pluginRoot, "assets", "mobile-use.png"),
    path.join(pluginRoot, "skills", "mobile-use", "references", "screen-recording.md"),
  ];
  for (const file of requiredSources) {
    if (!existsSync(file)) {
      throw new Error(`Android-only plugin build input is missing: ${path.relative(root, file)}.`);
    }
  }

  const androidSkill = validateSkillContent(
    await readFile(path.join(root, "src", "prompts", "android", "SKILL.md"), "utf8"),
    path.join("src", "prompts", "android", "SKILL.md"),
  );
  const screenRecordingRef = normalizeLf(
    await readFile(path.join(pluginRoot, "skills", "mobile-use", "references", "screen-recording.md"), "utf8"),
  );
  const androidManifest = {
    $schema: manifest.$schema,
    name: "mobile-use",
    version: packageInfo.version,
    description: "Observe and interact with selected real Android devices over authorized USB or paired wireless ADB.",
    author: manifest.author,
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
    repository: manifest.repository,
    license: manifest.license,
    keywords: ["android", "adb", "physical-devices", "mobile-use"],
    extensions: manifest.extensions,
  };
  const mcpText = normalizeLf(await readFile(path.join(pluginRoot, "mcp.json"), "utf8"));
  const licenseText = normalizeLf(await readFile(path.join(root, "LICENSE"), "utf8"));
  const logoBytes = await readFile(path.join(pluginRoot, "assets", "mobile-use.png"));

  const staticInputs = [
    ...requiredSources,
    path.join(root, "LICENSE"),
    path.join(root, "THIRD_PARTY_NOTICES"),
    path.join(root, "package.json"),
  ];

  const buildInto = async (destination, validateDestination) => {
    const manifestText = `${JSON.stringify(androidManifest, null, 2)}\n`;
    assertForbiddenAbsent(androidSkill, androidForbiddenCopyPatterns, "skills/mobile-use/SKILL.md");
    assertForbiddenAbsent(screenRecordingRef, androidForbiddenCopyPatterns, "skills/mobile-use/references/screen-recording.md");
    assertForbiddenAbsent(manifestText, androidForbiddenCopyPatterns, "plugin.json");
    assertForbiddenAbsent(mcpText, androidForbiddenCopyPatterns, "mcp.json");

    const { bundleText, notices, dependencies, inputPaths } = await bundleServer(
      path.join(root, "src", "index-android.ts"),
      path.join(destination, "server", "index.mjs"),
      "android-studio",
      packageInfo,
    );
    assertForbiddenAbsent(notices, androidForbiddenCopyPatterns, "THIRD_PARTY_NOTICES");
    assertForbiddenAbsent(bundleText, androidForbiddenBundlePatterns, "server/index.mjs");

    const verifiedDestination = validateDestination
      ? await assertSafeOutDir(destination, "android-studio", [...staticInputs, ...inputPaths])
      : destination;

    await resetDirectory(verifiedDestination);
    await mkdir(path.join(verifiedDestination, "assets"), { recursive: true });
    await mkdir(path.join(verifiedDestination, "server"), { recursive: true });
    await mkdir(path.join(verifiedDestination, "skills", "mobile-use", "references"), { recursive: true });

    await writeFile(path.join(verifiedDestination, "plugin.json"), manifestText);
    await writeFile(path.join(verifiedDestination, "mcp.json"), mcpText);
    await writeFile(path.join(verifiedDestination, "assets", "mobile-use.png"), logoBytes);
    await writeFile(path.join(verifiedDestination, "LICENSE"), licenseText);
    await writeFile(path.join(verifiedDestination, "THIRD_PARTY_NOTICES"), notices);
    await writeFile(path.join(verifiedDestination, "server", "index.mjs"), bundleText);
    await writeFile(path.join(verifiedDestination, "skills", "mobile-use", "SKILL.md"), androidSkill);
    await writeFile(
      path.join(verifiedDestination, "skills", "mobile-use", "references", "screen-recording.md"),
      screenRecordingRef,
    );

    await verifyAndroidStudioArtifact(verifiedDestination, packageInfo);
    return dependencies;
  };

  if (check) {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mobile-use-android-check-"));
    try {
      const dependencies = await buildInto(tempDir, false);
      console.log(`Verified android-studio target (${dependencies.size} bundled dependencies).`);
    } finally {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    return;
  }

  const destination = await assertSafeOutDir(outDir ?? defaultAndroidOutDir, "android-studio", staticInputs);
  const dependencies = await buildInto(destination, true);
  console.log(`Built ${path.relative(root, destination) || destination} (${dependencies.size} bundled dependencies).`);
}

async function isDirectExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const entryPath = await resolveCanonicalPath(process.argv[1]);
  const modulePath = await resolveCanonicalPath(fileURLToPath(moduleUrl));
  return isSamePath(entryPath, modulePath);
}

export {
  androidForbiddenBundlePatterns,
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
};

if (await isDirectExecution(import.meta.url)) {
  const { check, target, outDir } = parseCliArgs(process.argv.slice(2));
  const packageInfo = await readJson(path.join(root, "package.json"));
  const manifest = await readJson(path.join(pluginRoot, "plugin.json"));
  const mcp = await readJson(path.join(pluginRoot, "mcp.json"));

  if (target === "awesome-copilot" || target === "all") {
    await runAwesomeCopilotTarget({ packageInfo, manifest, mcp, outDir, check });
  }
  if (target === "android-studio" || target === "all") {
    await runAndroidStudioTarget({ packageInfo, manifest, mcp, outDir, check });
  }
}
