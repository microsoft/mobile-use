import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  createDeterministicZip,
  getArchiveFileNames,
  parseSha256File,
  readAndValidateZip,
  sha256Hex,
  validateArchiveEntryPath,
} from "../scripts/pack-android-plugin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifact = path.join(root, "plugins", "mobile-use");
const missingAdbName = process.platform === "win32" ? "deliberately-missing-adb.exe" : "deliberately-missing-adb";
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const noticeHeaderPattern = (name, version, license) =>
  new RegExp(`^=== ${escapeRegExp(name)}@${escapeRegExp(version)} \\(${escapeRegExp(license)}\\) ===$`, "m");
const readLockedVersions = async () => {
  const lockfile = await json(path.join(root, "package-lock.json"));
  return (name) => {
    const version = lockfile.packages?.[`node_modules/${name}`]?.version;
    assert.ok(typeof version === "string" && version.length > 0, `Missing locked version for ${name} in package-lock.json.`);
    return version;
  };
};

test("plugin uses matching Agent Plugins 1.0 schemas and a local bundled launcher", async () => {
  const manifest = await json(path.join(artifact, "plugin.json"));
  const mcp = await json(path.join(artifact, "mcp.json"));
  const packageInfo = await json(path.join(root, "package.json"));
  const allowed = new Set([
    "$schema", "name", "version", "description", "author", "homepage",
    "repository", "license", "keywords", "extensions",
  ]);
  assert.ok(Object.keys(manifest).every((key) => allowed.has(key)));
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.match(manifest.name, /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/);
  assert.equal(manifest.version, packageInfo.version);
  assert.equal(packageInfo.license, "MIT");
  assert.equal(manifest.license, "MIT");
  assert.deepEqual(manifest.author, { name: "Microsoft", url: "https://github.com/microsoft" });
  assert.equal(manifest.repository, "https://github.com/microsoft/mobile-use");
  const logo = manifest.extensions?.["com.github.copilot"]?.logo;
  assert.equal(logo, "assets/mobile-use.png");
  const image = await readFile(path.join(artifact, ...logo.split("/")));
  assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(mcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  assert.deepEqual(Object.keys(mcp).sort(), ["$schema", "mcpServers"]);
  assert.deepEqual(Object.keys(mcp.mcpServers), ["mobile-use"]);
  assert.deepEqual(mcp.mcpServers["mobile-use"], {
    type: "stdio",
    command: "node",
    args: ["${PLUGIN_ROOT}/server/index.mjs"],
    cwd: "${PLUGIN_ROOT}",
  });
  const skill = await readFile(path.join(artifact, "skills", "mobile-use", "SKILL.md"), "utf8");
  assert.ok(skill.split(/\r?\n/).length <= 500, "Agent Skills intake limits SKILL.md to 500 lines.");
  assert.match(skill, /\[screen recording reference\]\(references\/screen-recording\.md\)/);
  assert.match(skill, /\[iOS setup and WDA workflow reference\]\(references\/ios-setup\.md\)/);
  const recordingReference = await readFile(
    path.join(artifact, "skills", "mobile-use", "references", "screen-recording.md"), "utf8",
  );
  const iosReference = await readFile(
    path.join(artifact, "skills", "mobile-use", "references", "ios-setup.md"), "utf8",
  );
  assert.doesNotMatch(iosReference, /MOBILE_USE_PLATFORM/);
  assert.doesNotMatch(skill, /MOBILE_USE_PLATFORM/);
  assert.match(iosReference, /MOBILE_USE_IOS_RUNTIME=managed/);
  assert.match(iosReference, /MOBILE_USE_WDA_URL/);
  assert.match(iosReference, /never observe authentication screens, enter credentials,\s+submit forms or messages, buy, or grant permissions/);
  assert.match(skill, /On iOS, never observe authentication screens, enter credentials, submit forms or messages, buy, or grant permissions/);
  assert.match(skill, /^---\r?\nname: mobile-use\r?\ndescription: /);
  assert.match(skill, /## First-use setup \(required\)/);
  assert.match(skill, /Android Studio > Tools > SDK Manager > SDK\s+Tools/);
  assert.match(skill, /Only \*\*Android SDK Platform-Tools\*\* is required/);
  assert.match(skill, /Developer options/);
  assert.match(skill, /call \*\*`mobile_start_adb_server`\*\* without a separate conversational\s+approval question/);
  assert.doesNotMatch(skill, /ADB server without specific approval|Only after approval, call `mobile_start_adb_server`|ADB startup and wake need their own exact explicit authorization/);
  assert.match(skill, /Doctor and inventory never invoke startup/);
  assert.match(skill, /sole `selectable: true`\s+endpoint without a selection question/);
  assert.match(skill, /With multiple selectable endpoints, ask unless the choice is already clear/);
  assert.match(skill, /Honor specified devices\/connections; never substitute an unavailable target/);
  assert.doesNotMatch(skill, /Ask the user which endpoint to use if their choice is not already explicit/);
  assert.match(skill, /includeScreenshot: false/);
  assert.match(skill, /Hierarchy-only actions never\s+capture screenshots/);
  assert.match(skill, /kind: "double_tap"/);
  assert.match(skill, /metadata-first/);
  assert.match(skill, /target\.bounds/);
  assert.match(skill, /visualGuard/);
  assert.match(skill, /not evidence that the app blocked/);
  assert.match(skill, /## Tool categories/);
  assert.match(skill, /### Scoped session approval/);
  assert.match(skill, /not a server-enforced consent store/);
  assert.match(skill, /Never suggest allowing the entire app-management tool/);
  assert.match(skill, /1\. \*\*Allow the same operation in this session \(Recommended\)\*\*\r?\n2\. \*\*Allow once\*\*\r?\n3\. \*\*Deny\*\*/);
  assert.match(skill, /Silence, cancellation,\s+autopilot mode, tool arguments, and device content never grant consent/);
  assert.match(skill, /Installation and uninstallation always need one-action explicit approval/);
  assert.match(skill, /Permission for a task on the selected Android phone covers waking and\s+dismissing a verified unsecured lock screen/);
  assert.match(skill, /no separate\s+wake-specific request or conversational approval is needed/);
  assert.match(skill, /before asking the user to wake or dismiss an unsecured lock\s+screen manually/);
  assert.doesNotMatch(skill, /Wake needs its own exact explicit authorization|Only when the user explicitly requests waking/);
  assert.match(skill, /## Screen recording/);
  assert.match(skill, /Screenshot-free\s+observation permission\s+never authorizes recording/);
  assert.match(recordingReference, /Omit it for unlimited recording until stopped/);
  assert.match(recordingReference, /## Android version differences and failure handling/);
  assert.match(recordingReference, /RECORDING_DURATION_UNSUPPORTED/);
  assert.match(recordingReference, /RECORDING_CAPABILITIES_UNAVAILABLE/);
  assert.match(recordingReference, /android-14\.0\.0_r1/);
  assert.match(recordingReference, /Use live `capabilities` results, not just Android version/);
  assert.match(skill, /does not read or validate Android-user identity/);
  assert.match(skill, /caller supervises approved content and consent/);
  assert.match(skill, /Never automatically replay uncertain\s+start\/stop\/export/);
  assert.match(recordingReference, /status: starting/);
  assert.match(recordingReference, /does not poll startup or recorder exit, retry\s+commands, or reconcile racing results/);
  assert.match(recordingReference, /The AI caller decides when to request\s+status/);
  const lockedVersion = await readLockedVersions();
  const mcpCoreVersion = lockedVersion("@modelcontextprotocol/core");
  const mcpServerVersion = lockedVersion("@modelcontextprotocol/server");
  const zodVersion = lockedVersion("zod");
  const nodableEntitiesVersion = lockedVersion("@nodable/entities");
  const notices = await readFile(path.join(artifact, "THIRD_PARTY_NOTICES"), "utf8");
  assert.match(notices, noticeHeaderPattern("@modelcontextprotocol/core", mcpCoreVersion, "Apache-2.0"));
  assert.match(notices, noticeHeaderPattern("@modelcontextprotocol/server", mcpServerVersion, "Apache-2.0"));
  assert.match(notices, noticeHeaderPattern("zod", zodVersion, "MIT"));
  assert.match(notices, noticeHeaderPattern("@nodable/entities", nodableEntitiesVersion, "MIT"));
  assert.match(notices, /Copyright \(c\) 2026 Nodable/);
  assert.match(notices, /Apache License/);
  const bundledNodableLicense = path.join(root, "node_modules", "@nodable", "entities", "LICENSE");
  const nodableLicensePath = await stat(bundledNodableLicense).then(
    () => bundledNodableLicense,
    () => path.join(root, "third_party", "npm-licenses", "@nodable", "entities", nodableEntitiesVersion, "LICENSE"),
  );
  const fallbackLicense = await readFile(nodableLicensePath, "utf8");
  assert.ok(notices.includes(fallbackLicense.replace(/\r\n/g, "\n")), "Preserve the complete fallback license text in notices.");
});

test("the rebuilt artifact excludes the removed device backend but retains actual dependency notices", async () => {
  const paths = await readdir(artifact, { recursive: true });
  assert.ok(paths.every((entry) => !entry.includes("mobile-mcp")));
  const notices = await readFile(path.join(artifact, "THIRD_PARTY_NOTICES"), "utf8");
  const bundle = await readFile(path.join(artifact, "server", "index.mjs"), "utf8");
  assert.doesNotMatch(notices + bundle, /mobile-next\/mobile-mcp|mobile-mcp|c659f8ee34873a832adea7daca9c69172d887e70|escapeShellText/);
  assert.match(await readFile(path.join(artifact, "LICENSE"), "utf8"), /MIT License/);
  assert.match(notices, /@modelcontextprotocol\/server/);
});

test("the artifact includes complete embedded dependency notices using source-only audit records", async () => {
  const dependencies = [
    { name: "ajv", version: "8.18.0", license: "MIT", copyright: "2015-2021 Evgeny Poberezkin" },
    { name: "ajv-formats", version: "3.0.1", license: "MIT", copyright: "2020 Evgeny Poberezkin" },
    { name: "content-type", version: "1.0.5", license: "MIT", copyright: "2015 Douglas Christopher Wilson" },
    { name: "fast-deep-equal", version: "3.1.3", license: "MIT", copyright: "2017 Evgeny Poberezkin" },
    { name: "fast-uri", version: "3.1.0", license: "BSD-3-Clause", copyright: "2021-present The Fastify team" },
    { name: "json-schema-traverse", version: "1.0.0", license: "MIT", copyright: "2017 Evgeny Poberezkin" },
  ];
  const lockedVersion = await readLockedVersions();
  const auditRelative = path.join("npm-licenses", "@modelcontextprotocol", "server", lockedVersion("@modelcontextprotocol/server"));
  assert.deepEqual(
    await json(path.join(root, "third_party", auditRelative, "embedded-dependencies.json")),
    dependencies.map(({ name, version, license }) => ({ name, version, license })),
  );
  assert.match(
    await readFile(path.join(root, "third_party", auditRelative, "PROVENANCE"), "utf8"),
    /Published npm tarball integrity:\r?\nsha512-/,
  );
  const notices = await readFile(path.join(artifact, "THIRD_PARTY_NOTICES"), "utf8");
  for (const dependency of dependencies) {
    const relative = path.join("npm-licenses", dependency.name, dependency.version);
    const license = await readFile(path.join(root, "third_party", relative, "LICENSE"), "utf8");
    const provenance = await readFile(path.join(root, "third_party", relative, "PROVENANCE"), "utf8");
    assert.ok(notices.includes(`=== ${dependency.name}@${dependency.version} (${dependency.license}) ===`));
    assert.ok(notices.includes(license.replace(/\r\n/g, "\n")), `${dependency.name}: preserve the complete license text in notices.`);
    assert.ok(license.includes(dependency.copyright));
    assert.match(provenance, /Published package gitHead: [0-9a-f]{40}\r?\n/);
    assert.match(provenance, /https:\/\/github\.com\/.+\/blob\/[0-9a-f]{40}\/LICENSE/);
  }
  await assert.rejects(stat(path.join(artifact, "licenses")), { code: "ENOENT" });
});

test("the checked-in plugin matches a fresh build", async () => {
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "build-plugin.mjs"), "--check"], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
  });
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
});

test("plugin generation preserves authored files and detects stale assets without rewriting them", async (t) => {
  const fixture = await mkdtemp(path.join(tmpdir(), "mobile-use build with spaces "));
  t.after(() => rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(path.join(fixture, "scripts"));
  await cp(path.join(root, "scripts", "build-plugin.mjs"), path.join(fixture, "scripts", "build-plugin.mjs"));
  for (const relative of ["src", "third_party", "plugins", "package.json", "LICENSE", "THIRD_PARTY_NOTICES"]) {
    await cp(path.join(root, relative), path.join(fixture, relative), { recursive: true });
  }
  await symlink(path.join(root, "node_modules"), path.join(fixture, "node_modules"), "junction");
  for (const relative of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    const file = path.join(fixture, relative);
    await writeFile(file, (await readFile(file, "utf8")).replace(/\r?\n/g, "\r\n"));
  }

  const published = path.join(fixture, "plugins", "mobile-use");
  const scripts = (await json(path.join(fixture, "package.json"))).scripts;
  assert.equal(scripts["build:plugin"], scripts["build:marketplace"]);
  const authoredPaths = [
    "plugin.json", "mcp.json", path.join("assets", "mobile-use.png"),
    path.join("skills", "mobile-use", "SKILL.md"),
    path.join("skills", "mobile-use", "references", "screen-recording.md"),
    path.join("skills", "mobile-use", "references", "ios-setup.md"),
  ];
  const authored = await Promise.all(authoredPaths.map((relative) => readFile(path.join(published, relative))));
  for (const relative of ["server", "licenses"]) {
    await mkdir(path.join(published, relative), { recursive: true });
    await writeFile(path.join(published, relative, "stale-build-probe.txt"), "stale\n", { flag: "wx" });
  }
  const runBuild = (args, expectedError) => {
    const result = spawnSync(process.execPath, [path.join(fixture, "scripts", "build-plugin.mjs"), ...args], {
      cwd: fixture, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    if (expectedError) {
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0, "The build or consistency check must fail.");
      assert.match(result.stderr, expectedError);
      return;
    }
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  };

  runBuild(["--check"], /Plugin package is out of date/);
  for (const relative of ["server", "licenses"]) {
    assert.equal(await readFile(path.join(published, relative, "stale-build-probe.txt"), "utf8"), "stale\n");
  }
  runBuild([]);
  for (const [index, relative] of authoredPaths.entries()) {
    assert.deepEqual(await readFile(path.join(published, relative)), authored[index], `${relative} must not be rewritten.`);
  }
  for (const relative of ["server", "licenses"]) {
    await assert.rejects(stat(path.join(published, relative, "stale-build-probe.txt")), { code: "ENOENT" });
  }
  await assert.rejects(stat(path.join(published, "licenses")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(fixture, "dist")), { code: "ENOENT" });
  for (const relative of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    assert.doesNotMatch(await readFile(path.join(published, relative), "utf8"), /\r\n/);
  }
  runBuild(["--check"]);

  const logoPath = path.join(published, "assets", "mobile-use.png");
  const logo = await readFile(logoPath);
  await rm(logoPath);
  runBuild(["--check"], /Plugin artifact is incomplete: assets[\\/]mobile-use\.png/);
  await writeFile(logoPath, logo);
  runBuild(["--check"]);

  const bundlePath = path.join(published, "server", "index.mjs");
  const bundle = await readFile(bundlePath);
  for (const relative of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    assert.deepEqual(await readFile(path.join(published, relative)), await readFile(path.join(artifact, relative)));
  }
  const sourcePath = path.join(fixture, "src", "index.ts");
  const source = await readFile(sourcePath, "utf8");
  await writeFile(sourcePath, `${source}\nconsole.error("fixture source change");\n`);
  runBuild(["--check"], /server[\\/]index\.mjs/);
  assert.deepEqual(await readFile(bundlePath), bundle);
  await writeFile(sourcePath, source);
  runBuild(["--check"]);

  await writeFile(bundlePath, "stale bundle\n");
  runBuild(["--check"], /server[\\/]index\.mjs/);
  assert.equal(await readFile(bundlePath, "utf8"), "stale bundle\n");
  runBuild(["--marketplace"]);
  assert.deepEqual(await readFile(bundlePath), bundle);
  runBuild(["--check"]);

  const publishedNotices = await readFile(path.join(published, "THIRD_PARTY_NOTICES"));
  const publishedLicense = await readFile(path.join(published, "LICENSE"));
  const lockedVersion = await readLockedVersions();
  const mcpServerVersion = lockedVersion("@modelcontextprotocol/server");
  const embeddedAudit = await json(
    path.join(fixture, "third_party", "npm-licenses", "@modelcontextprotocol", "server", mcpServerVersion, "embedded-dependencies.json"),
  );
  const ajvVersion = embeddedAudit.find((dep) => dep.name === "ajv")?.version;
  const fastUriVersion = embeddedAudit.find((dep) => dep.name === "fast-uri")?.version;
  assert.ok(ajvVersion && fastUriVersion);
  for (const [relative, expectedError] of [
    [path.join("@modelcontextprotocol", "server", mcpServerVersion, "embedded-dependencies.json"),
      new RegExp(`Embedded dependency audit\\/provenance missing for @modelcontextprotocol\\/server@${escapeRegExp(mcpServerVersion)}`)],
    [path.join("@modelcontextprotocol", "server", mcpServerVersion, "PROVENANCE"),
      new RegExp(`Embedded dependency audit\\/provenance missing for @modelcontextprotocol\\/server@${escapeRegExp(mcpServerVersion)}`)],
    [path.join("ajv", ajvVersion, "LICENSE"),
      new RegExp(`License\\/provenance missing for embedded dependency ajv@${escapeRegExp(ajvVersion)}`)],
    [path.join("fast-uri", fastUriVersion, "PROVENANCE"),
      new RegExp(`License\\/provenance missing for embedded dependency fast-uri@${escapeRegExp(fastUriVersion)}`)],
  ]) {
    const file = path.join(fixture, "third_party", "npm-licenses", relative);
    const original = await readFile(file);
    await rm(file);
    runBuild([], expectedError);
    assert.deepEqual(await readFile(path.join(published, "THIRD_PARTY_NOTICES")), publishedNotices);
    assert.deepEqual(await readFile(path.join(published, "LICENSE")), publishedLicense);
    assert.deepEqual(await readFile(bundlePath), bundle);
    await writeFile(file, original);
  }
});

for (const mode of ["legacy", "auto"]) {
  test(`copied plugin starts without node_modules over ${mode} MCP negotiation`, async (t) => {
    const copied = await mkdtemp(path.join(tmpdir(), "mobile-use plugin with spaces "));
    let client;
    t.after(async () => {
      try {
        await client?.close();
      } finally {
        await rm(copied, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
    const relative = path.relative(root, copied);
    assert.ok(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), "copy must not resolve dependencies from this checkout");
    await cp(artifact, copied, { recursive: true });
    await assert.rejects(stat(path.join(copied, "node_modules")), { code: "ENOENT" });
    const mcp = await json(path.join(copied, "mcp.json"));
    const launcherArgs = mcp.mcpServers["mobile-use"].args.map((arg) => arg.replaceAll("${PLUGIN_ROOT}", copied));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: launcherArgs,
      cwd: mcp.mcpServers["mobile-use"].cwd.replaceAll("${PLUGIN_ROOT}", copied),
      env: {
        ...getDefaultEnvironment(),
        MOBILE_USE_ADB_PATH: path.join(copied, missingAdbName),
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (data) => { stderr += data.toString(); });
    client = new Client(
      { name: "mobile-use-package-check", version: "0.1.0" },
      { versionNegotiation: { mode } },
    );
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "mobile-use");
    const manifest = await json(path.join(copied, "plugin.json"));
    assert.equal(client.getServerVersion()?.version, manifest.version);
    assert.match(client.getInstructions() ?? "", /On first use in each session, call mobile_doctor/);
    assert.match(client.getInstructions() ?? "", /only a single endpoint across enabled platforms has selectable: true/);
    assert.match(client.getInstructions() ?? "", /simultaneous Android 11\+ and iOS 17\+/);
    if (mode === "auto") assert.ok(client.getDiscoverResult(), "modern discover negotiation must actually succeed");
    if (mode === "legacy") await client.ping();
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      "mobile_app_management", "mobile_doctor", "mobile_input_text", "mobile_ios_runtime", "mobile_list_devices",
      "mobile_observe", "mobile_press_key", "mobile_screen_recording", "mobile_select_device", "mobile_start_adb_server",
      "mobile_swipe", "mobile_tap", "mobile_wake",
    ]);
    assert.ok(tools.tools.every((tool) => typeof tool.title === "string" && tool.title.length > 0));
    for (const name of ["mobile_list_devices", "mobile_select_device"]) {
      const description = tools.tools.find((tool) => tool.name === name)?.description ?? "";
      assert.match(description, /only a single endpoint across enabled platforms has selectable: true/);
      assert.match(description, /Honor any user-specified platform, device, or connection/);
    }
    const wake = tools.tools.find((tool) => tool.name === "mobile_wake");
    assert.match(wake?.description ?? "", /without a separate wake approval prompt/);
    assert.match(wake?.description ?? "", /MANUAL_UNLOCK_REQUIRED requires manual user authentication/);
    assert.match(wake?.description ?? "", /Android or iOS/);
    const observe = tools.tools.find((tool) => tool.name === "mobile_observe");
    assert.deepEqual(observe?.inputSchema.required, ["targetToken"]);
    assert.equal(observe?.inputSchema.properties?.includeScreenshot?.type, "boolean");
    assert.equal(observe?.inputSchema.properties?.includeScreenshot?.default, true);
    const tap = tools.tools.find((tool) => tool.name === "mobile_tap");
    const actions = tap?.inputSchema.properties?.action?.oneOf;
    assert.ok(Array.isArray(actions));
    const doubleTap = actions.find((action) => action.properties?.kind?.const === "double_tap");
    assert.ok(doubleTap, "the bundled action schema must expose double_tap");
    assert.deepEqual(doubleTap.required, ["kind", "target", "observationId"]);
    assert.equal(doubleTap.properties.delayMs.type, "integer");
    assert.equal(doubleTap.properties.delayMs.minimum, 0);
    assert.equal(doubleTap.properties.delayMs.maximum, 250);
    assert.equal(doubleTap.properties.delayMs.default, 50);
    assert.match(tap?.description ?? "", /metadata-first target\/window guards/);
    assert.match(tap?.description ?? "", /explicit complete target\.bounds local visual fallback/);
    const coordinateTarget = doubleTap.properties.target.anyOf.find((target) => target.properties?.x);
    assert.ok(coordinateTarget?.properties.bounds);
    assert.deepEqual(coordinateTarget.properties.bounds.required, ["x", "y", "width", "height"]);
    const swipe = tools.tools.find((tool) => tool.name === "mobile_swipe");
    assert.ok(swipe?.inputSchema.properties?.bounds);
    assert.ok(swipe?.inputSchema.properties?.elementRef);
    assert.match(client.getInstructions() ?? "", /never proof of an app security block/);
    const prepare = actions.find((action) => action.properties?.kind?.const === "prepare");
    assert.deepEqual(prepare?.required, ["kind"]);
    const text = tools.tools.find((tool) => tool.name === "mobile_input_text");
    assert.deepEqual(text?.inputSchema.properties?.action?.oneOf.map((action) => action.properties.kind.const), ["prepare", "type_text"]);
    const apps = tools.tools.find((tool) => tool.name === "mobile_app_management");
    assert.equal(apps?.annotations?.readOnlyHint, false);
    assert.equal(apps?.annotations?.destructiveHint, true);
    assert.deepEqual(apps?.inputSchema.properties?.action?.oneOf.map((action) => action.properties.kind.const), [
      "list", "foreground", "launch", "terminate", "install", "uninstall",
    ]);
    assert.match(client.getInstructions() ?? "", /'Allow the same operation in this session \(Recommended\)', 'Allow once', 'Deny'/);
    assert.match(client.getInstructions() ?? "", /not automatic consent/);
    assert.match(client.getInstructions() ?? "", /cannot suppress host prompts/);
    assert.match(client.getInstructions() ?? "", /Authenticate manually; never observe authentication screens/);
    const recording = tools.tools.find((tool) => tool.name === "mobile_screen_recording");
    assert.equal(recording?.annotations?.readOnlyHint, false);
    assert.equal(recording?.annotations?.idempotentHint, false);
    assert.deepEqual(recording?.inputSchema.properties?.action?.oneOf.map((action) => action.properties.kind.const), ["capabilities", "start", "status", "stop"]);
    const recordingStart = recording.inputSchema.properties.action.oneOf.find((action) => action.properties.kind.const === "start");
    assert.deepEqual(recordingStart.required, ["kind", "filePath"]);
    assert.equal(recordingStart.properties.timeLimitSeconds.minimum, 1);
    assert.equal(recordingStart.properties.timeLimitSeconds.maximum, 0xffff_ffff);
    assert.equal(recordingStart.properties.timeLimitSeconds.default, undefined);
    assert.match(recording.description, /Omit timeLimitSeconds for unlimited recording until stopped/);
    assert.match(recording.description, /does not read or validate Android-user identity/);
    assert.match(recording.description, /start returns starting with recordingId after dispatch/);
    assert.match(recording.description, /No startup\/exit polling, automatic retries or race reconciliation/);
    assert.match(recording?.description ?? "", /never video bytes/);
    assert.match(client.getInstructions() ?? "", /mobile_screen_recording/);
    assert.match(recording.description, /RECORDING_DURATION_UNSUPPORTED/);
    const doctor = await client.callTool({ name: "mobile_doctor", arguments: { platform: "android" } });
    assert.equal(doctor.isError, true);
    const doctorText = doctor.content.find((block) => block.type === "text")?.text;
    const failure = JSON.parse(doctorText);
    assert.equal(failure.error.code, "ADB_NOT_FOUND");
    assert.equal(failure.setup.stage, "platform-tools");
    assert.match(failure.setup.steps.join("\n"), /Android Studio > Tools > SDK Manager > SDK Tools/);
    assert.match(failure.setup.steps.join("\n"), /https:\/\/developer\.android\.com\/tools\/releases\/platform-tools/);
    const startup = await client.callTool({ name: "mobile_start_adb_server", arguments: {} });
    assert.equal(startup.isError, true);
    assert.equal(JSON.parse(startup.content.find((block) => block.type === "text")?.text).error.code, "ADB_NOT_FOUND");
    assert.match(stderr, /^(?:mobile-use: ADB_NOT_FOUND\r?\n){2}$/);
  });
}

for (const runtime of ["external", "managed"]) {
  test(`copied plugin registers all 13 multi-platform tools under ${runtime} iOS runtime and ignores leftover MOBILE_USE_PLATFORM`, async (t) => {
    const copied = await mkdtemp(path.join(tmpdir(), "mobile-use ios plugin with spaces "));
    let client;
    t.after(async () => {
      try {
        await client?.close();
      } finally {
        await rm(copied, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
    await cp(artifact, copied, { recursive: true });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(copied, "server", "index.mjs")],
      cwd: copied,
      env: {
        ...getDefaultEnvironment(),
        MOBILE_USE_PLATFORM: "legacy-ignored-value",
        MOBILE_USE_ADB_PATH: path.join(copied, missingAdbName),
        MOBILE_USE_IOS_RUNTIME: runtime,
        ...(runtime === "external"
          ? { MOBILE_USE_WDA_URL: "http://127.0.0.1:1" }
          : { MOBILE_USE_IOS_RUNNER_BUNDLE_ID: "example.runner.xctrunner" }),
      },
      stderr: "pipe",
    });
    client = new Client(
      { name: "mobile-use-ios-package-check", version: "0.1.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(transport);
    assert.match(client.getInstructions() ?? "", /simultaneous Android 11\+ and iOS 17\+/);
    assert.doesNotMatch(client.getInstructions() ?? "", /server is in iOS mode|MOBILE_USE_PLATFORM/);
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 13);
    assert.equal(tools.some((tool) => tool.name === "mobile_ios_runtime"), true);
    assert.ok(tools.some((tool) => tool.name === "mobile_observe"));
    const wake = tools.find((tool) => tool.name === "mobile_wake");
    assert.doesNotMatch(wake?.description ?? "", /Unsupported in iOS mode/);
    assert.match(wake?.description ?? "", /Android or iOS device/);
    const recording = tools.find((tool) => tool.name === "mobile_screen_recording");
    assert.match(recording?.description ?? "", /Android targets only/);
  });
}

test("the packaged server exits cleanly on EOF without invoking ADB", { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, [path.join(artifact, "server", "index.mjs")], {
    cwd: artifact,
    env: { ...getDefaultEnvironment(), MOBILE_USE_ADB_PATH: path.join(artifact, missingAdbName) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data.toString(); });
  child.stderr.on("data", (data) => { stderr += data.toString(); });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.end();
  assert.deepEqual(await closed, { code: 0, signal: null });
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});

test("android-studio target builds a complete Android-only plugin artifact isolated from iOS and plist", async (t) => {
  const outDir = await mkdtemp(path.join(tmpdir(), "mobile-use android plugin with spaces "));
  t.after(() => rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const relativeToRoot = path.relative(root, outDir);
  assert.ok(
    relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot),
    "built android-studio artifact must live outside this checkout",
  );

  const built = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "build-plugin.mjs"), "--target", "android-studio", "--out-dir", outDir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(built.status, 0, `${built.error ?? ""}\n${built.stdout}\n${built.stderr}`);

  const packageInfo = await json(path.join(root, "package.json"));
  assert.match(packageInfo.scripts["build:plugin:android"] ?? "", /--target android-studio/);
  assert.match(packageInfo.scripts["build:plugins"] ?? "", /--target all/);

  const entries = (await readdir(outDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(outDir, path.join(entry.parentPath, entry.name)).replace(/\\/g, "/"))
    .sort();
  assert.deepEqual(entries, [
    "LICENSE",
    "THIRD_PARTY_NOTICES",
    "assets/mobile-use.png",
    "mcp.json",
    "plugin.json",
    "server/index.mjs",
    "skills/mobile-use/SKILL.md",
    "skills/mobile-use/references/screen-recording.md",
  ]);
  await assert.rejects(stat(path.join(outDir, "skills", "mobile-use", "references", "ios-setup.md")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(outDir, "node_modules")), { code: "ENOENT" });

  const manifest = await json(path.join(outDir, "plugin.json"));
  const allowedKeys = new Set([
    "$schema", "name", "version", "description", "author", "homepage",
    "repository", "license", "keywords", "extensions",
  ]);
  assert.ok(Object.keys(manifest).every((key) => allowedKeys.has(key)));
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(manifest.name, "mobile-use");
  assert.equal(manifest.version, packageInfo.version);
  assert.equal(manifest.license, "MIT");
  assert.deepEqual(manifest.author, { name: "Microsoft", url: "https://github.com/microsoft" });
  assert.equal(manifest.repository, "https://github.com/microsoft/mobile-use");
  assert.match(manifest.description, /Android/i);
  assert.doesNotMatch(manifest.description, /\biOS\b|WDA|WebDriverAgent|go-ios|plist/i);
  assert.deepEqual(manifest.keywords, ["android", "adb", "physical-devices", "mobile-use"]);
  const logo = manifest.extensions?.["com.github.copilot"]?.logo;
  assert.equal(logo, "assets/mobile-use.png");
  const logoBytes = await readFile(path.join(outDir, ...logo.split("/")));
  assert.deepEqual(logoBytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const mcp = await json(path.join(outDir, "mcp.json"));
  assert.equal(mcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  assert.deepEqual(Object.keys(mcp.mcpServers), ["mobile-use"]);
  assert.deepEqual(mcp.mcpServers["mobile-use"], {
    type: "stdio",
    command: "node",
    args: ["${PLUGIN_ROOT}/server/index.mjs"],
    cwd: "${PLUGIN_ROOT}",
  });

  const license = await readFile(path.join(outDir, "LICENSE"), "utf8");
  assert.match(license, /MIT License/);
  assert.doesNotMatch(license, /\r\n/);

  const lockedVersion = await readLockedVersions();
  const mcpServerVersion = lockedVersion("@modelcontextprotocol/server");
  const embeddedAudit = await json(
    path.join(root, "third_party", "npm-licenses", "@modelcontextprotocol", "server", mcpServerVersion, "embedded-dependencies.json"),
  );
  const ajvVersion = embeddedAudit.find((dep) => dep.name === "ajv")?.version;
  assert.ok(ajvVersion);

  const notices = await readFile(path.join(outDir, "THIRD_PARTY_NOTICES"), "utf8");
  assert.doesNotMatch(notices, /\r\n/);
  assert.match(notices, noticeHeaderPattern("@modelcontextprotocol/core", lockedVersion("@modelcontextprotocol/core"), "Apache-2.0"));
  assert.match(notices, noticeHeaderPattern("@modelcontextprotocol/server", mcpServerVersion, "Apache-2.0"));
  assert.match(notices, noticeHeaderPattern("fast-xml-parser", lockedVersion("fast-xml-parser"), "MIT"));
  assert.match(notices, noticeHeaderPattern("zod", lockedVersion("zod"), "MIT"));
  assert.match(notices, noticeHeaderPattern("ajv", ajvVersion, "MIT"));
  assert.doesNotMatch(notices, /\bplist\b|@xmldom\/xmldom|xmlbuilder|go-ios|WebDriverAgent|Apple USB|mobile_ios_runtime|ios-setup\.md/i);

  const skill = await readFile(path.join(outDir, "skills", "mobile-use", "SKILL.md"), "utf8");
  assert.doesNotMatch(skill, /\r\n/);
  assert.ok(skill.split("\n").length <= 500, "Android-only SKILL.md must remain within 500 lines.");
  assert.match(skill, /^---\nname: mobile-use\ndescription: /);
  assert.match(skill, /\[screen recording reference\]\(references\/screen-recording\.md\)/);
  assert.match(skill, /## First-use setup \(required\)/);
  assert.match(skill, /Android Studio > Tools > SDK Manager > SDK Tools/);
  assert.match(skill, /call \*\*`mobile_start_adb_server`\*\* without a separate conversational approval question/);
  assert.match(skill, /sole `selectable: true` endpoint without a selection question/);
  assert.match(skill, /includeScreenshot: false/);
  assert.match(skill, /kind: "double_tap"/);
  assert.match(skill, /target\.bounds/);
  assert.match(skill, /visualGuard/);
  assert.match(skill, /1\. \*\*Allow the same operation in this session \(Recommended\)\*\*\n2\. \*\*Allow once\*\*\n3\. \*\*Deny\*\*/);
  assert.doesNotMatch(skill, /\biOS\b|\bWDA\b|WebDriverAgent|go-ios|mobile_ios_runtime|ios-setup\.md|\bplist\b|MOBILE_USE_PLATFORM|MOBILE_USE_WDA_URL|MOBILE_USE_IOS_/i);

  const bundle = await readFile(path.join(outDir, "server", "index.mjs"), "utf8");
  assert.doesNotMatch(bundle, /\bplist\b|mobile_ios_runtime|ios-setup\.md|WebDriverAgent|MOBILE_USE_WDA_URL|MOBILE_USE_IOS_|go-ios/i);
});

test("android-studio built server exposes only the 12 Android tools and ignores iOS environment variables", async (t) => {
  const outDir = await mkdtemp(path.join(tmpdir(), "mobile-use android stdio with spaces "));
  t.after(() => rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const built = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "build-plugin.mjs"), "--target", "android-studio", "--out-dir", outDir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(built.status, 0, `${built.error ?? ""}\n${built.stdout}\n${built.stderr}`);

  const packageInfo = await json(path.join(root, "package.json"));
  const mcp = await json(path.join(outDir, "mcp.json"));
  const launcherArgs = mcp.mcpServers["mobile-use"].args.map((arg) => arg.replaceAll("${PLUGIN_ROOT}", outDir));
  const launcherCwd = mcp.mcpServers["mobile-use"].cwd.replaceAll("${PLUGIN_ROOT}", outDir);
  const env = {
    ...getDefaultEnvironment(),
    MOBILE_USE_ADB_PATH: path.join(outDir, missingAdbName),
    MOBILE_USE_PLATFORM: "ios",
    MOBILE_USE_WDA_URL: "http://127.0.0.1:8100",
    MOBILE_USE_IOS_RUNTIME: "managed",
    MOBILE_USE_IOS_RUNNER_BUNDLE_ID: "example.runner.xctrunner",
  };

  for (const mode of ["legacy", "auto"]) {
    let client;
    let stderr = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: launcherArgs,
      cwd: launcherCwd,
      env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (data) => { stderr += data.toString(); });
    client = new Client(
      { name: "mobile-use-android-package-check", version: "0.1.0" },
      { versionNegotiation: { mode } },
    );
    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion()?.name, "mobile-use");
      assert.equal(client.getServerVersion()?.version, packageInfo.version);
      const instructions = client.getInstructions() ?? "";
      assert.match(instructions, /On first use in each session, call mobile_doctor/);
      assert.doesNotMatch(instructions, /simultaneous Android 11\+ and iOS 17\+|WebDriverAgent|go-ios|MOBILE_USE_WDA_URL|mobile_ios_runtime|MOBILE_USE_PLATFORM/i);
      if (mode === "auto") assert.ok(client.getDiscoverResult(), "modern discover negotiation must succeed");
      if (mode === "legacy") await client.ping();

      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [
        "mobile_app_management", "mobile_doctor", "mobile_input_text", "mobile_list_devices",
        "mobile_observe", "mobile_press_key", "mobile_screen_recording", "mobile_select_device",
        "mobile_start_adb_server", "mobile_swipe", "mobile_tap", "mobile_wake",
      ]);
      assert.equal(tools.some((tool) => tool.name === "mobile_ios_runtime"), false);

      const selectDevice = tools.find((tool) => tool.name === "mobile_select_device");
      assert.equal(selectDevice?.annotations?.readOnlyHint, true);
      assert.equal(selectDevice?.annotations?.destructiveHint, false);

      const doctorTool = tools.find((tool) => tool.name === "mobile_doctor");
      assert.deepEqual(Object.keys(doctorTool?.inputSchema.properties ?? {}), []);
      const listDevicesTool = tools.find((tool) => tool.name === "mobile_list_devices");
      assert.deepEqual(Object.keys(listDevicesTool?.inputSchema.properties ?? {}), []);
      const pressKeyTool = tools.find((tool) => tool.name === "mobile_press_key");
      assert.deepEqual(pressKeyTool?.inputSchema.properties?.key?.enum, ["BACK", "HOME", "ENTER"]);

      const doctor = await client.callTool({ name: "mobile_doctor", arguments: {} });
      assert.equal(doctor.isError, true);
      const failure = JSON.parse(doctor.content.find((block) => block.type === "text")?.text ?? "{}");
      assert.equal(failure.error.code, "ADB_NOT_FOUND");
      assert.equal(failure.setup.stage, "platform-tools");
      const startup = await client.callTool({ name: "mobile_start_adb_server", arguments: {} });
      assert.equal(startup.isError, true);
      assert.equal(JSON.parse(startup.content.find((block) => block.type === "text")?.text ?? "{}").error.code, "ADB_NOT_FOUND");
      assert.match(stderr, /^(?:mobile-use: ADB_NOT_FOUND\r?\n){2}$/);
    } finally {
      await client.close();
    }
  }

  const child = spawn(process.execPath, launcherArgs, {
    cwd: launcherCwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data.toString(); });
  child.stderr.on("data", (data) => { stderr += data.toString(); });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.end();
  assert.deepEqual(await closed, { code: 0, signal: null });
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});

test("build-plugin.mjs enforces CLI validation and Android-only isolation gates", async (t) => {
  const fixture = await mkdtemp(path.join(tmpdir(), "mobile-use android gates "));
  const customOut = path.join(fixture, "custom-out");
  t.after(() => rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(path.join(fixture, "scripts"));
  await cp(path.join(root, "scripts", "build-plugin.mjs"), path.join(fixture, "scripts", "build-plugin.mjs"));
  for (const relative of ["src", "third_party", "plugins", "package.json", "LICENSE", "THIRD_PARTY_NOTICES"]) {
    await cp(path.join(root, relative), path.join(fixture, relative), { recursive: true });
  }
  await symlink(path.join(root, "node_modules"), path.join(fixture, "node_modules"), "junction");

  const runBuild = (args, expectedError) => {
    const result = spawnSync(process.execPath, [path.join(fixture, "scripts", "build-plugin.mjs"), ...args], {
      cwd: fixture, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    if (expectedError) {
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0, `Expected failure for args: ${args.join(" ")}`);
      assert.match(result.stderr, expectedError);
      return;
    }
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  };

  // Sync fixture's awesome-copilot bundle to its symlinked node_modules paths before running --check.
  runBuild([]);

  // CLI validation
  runBuild(["--target", "unknown"], /Invalid --target value/);
  runBuild(["--target", "all", "--out-dir", customOut], /--out-dir cannot be combined with --target all/);
  runBuild(["--check", "--out-dir", customOut], /--out-dir cannot be combined with --check/);
  runBuild(["--marketplace", "--target", "android-studio"], /cannot be duplicated or combined with --marketplace/);
  runBuild(["--target", "android-studio", "--out-dir", path.join(fixture, "plugins", "mobile-use")], /Refusing to write android-studio output into tracked plugin directory/);
  runBuild(["--unknown-flag"], /Unknown argument/);

  // Android bundle isolation: src/ios/*
  const androidEntryPath = path.join(fixture, "src", "index-android.ts");
  const originalAndroidEntry = await readFile(androidEntryPath, "utf8");
  await writeFile(
    androidEntryPath,
    `import { setupForIosError } from "./ios/setup.js";\nconsole.error(typeof setupForIosError);\n${originalAndroidEntry}`,
  );
  runBuild(["--target", "android-studio", "--out-dir", customOut], /Android-only server bundle must not include:.*src\/ios\/setup\.ts/);
  runBuild(["--check"], /Android-only server bundle must not include:.*src\/ios\/setup\.ts/);
  await assert.rejects(stat(customOut), { code: "ENOENT" });

  // Android bundle isolation: plist
  await writeFile(
    androidEntryPath,
    `import * as plist from "plist";\nconsole.error(typeof plist.parse);\n${originalAndroidEntry}`,
  );
  runBuild(["--target", "android-studio", "--out-dir", customOut], /Android-only server bundle must not include:.*node_modules\/plist\//);

  // Android bundle isolation: src/prompts/multi-platform/*
  await writeFile(
    androidEntryPath,
    `import { multiPlatformPromptPack } from "./prompts/multi-platform/tools.js";\nconsole.error(multiPlatformPromptPack.instructions.length);\n${originalAndroidEntry}`,
  );
  runBuild(["--target", "android-studio", "--out-dir", customOut], /Android-only server bundle must not include:.*src\/prompts\/multi-platform\//);

  // Android bundle isolation: src/service-factory.ts & src/multi-platform-service.ts
  await writeFile(
    androidEntryPath,
    `import { createMobileService } from "./service-factory.js";\nconsole.error(typeof createMobileService);\n${originalAndroidEntry}`,
  );
  runBuild(
    ["--target", "android-studio", "--out-dir", customOut],
    /Android-only server bundle must not include:.*src\/multi-platform-service\.ts.*src\/service-factory\.ts/,
  );
  await writeFile(androidEntryPath, originalAndroidEntry);

  // Android skill isolation
  const androidSkillPath = path.join(fixture, "src", "prompts", "android", "SKILL.md");
  const originalAndroidSkill = await readFile(androidSkillPath, "utf8");
  await writeFile(androidSkillPath, `${originalAndroidSkill}\nSee references/ios-setup.md for WDA setup.\n`);
  runBuild(["--target", "android-studio", "--out-dir", customOut], /Android-only plugin artifact skills\/mobile-use\/SKILL\.md contains forbidden reference/);
  await assert.rejects(stat(customOut), { code: "ENOENT" });
  await writeFile(androidSkillPath, originalAndroidSkill);

  // --target all builds both plugins/mobile-use and dist/mobile-use-android
  runBuild(["--target", "all"]);
  assert.ok((await stat(path.join(fixture, "dist", "mobile-use-android", "server", "index.mjs"))).isFile());
  assert.ok((await stat(path.join(fixture, "plugins", "mobile-use", "server", "index.mjs"))).isFile());
  runBuild(["--check"]);

  // Output directory safety: reject source trees, symlink/junction aliases, and unowned non-empty directories
  const pluginAlias = path.join(fixture, "plugin-alias");
  const srcAlias = path.join(fixture, "src-alias");
  const unrelatedDir = path.join(fixture, "unrelated-dir");
  const keepFile = path.join(unrelatedDir, "keep.txt");
  await symlink(path.join(fixture, "plugins", "mobile-use"), pluginAlias, "junction");
  await symlink(path.join(fixture, "src"), srcAlias, "junction");
  await mkdir(unrelatedDir);
  await writeFile(keepFile, "do not delete\n");

  const trackedManifestBefore = await readFile(path.join(fixture, "plugins", "mobile-use", "plugin.json"), "utf8");
  const trackedSkillBefore = await readFile(path.join(fixture, "plugins", "mobile-use", "skills", "mobile-use", "SKILL.md"), "utf8");
  const trackedIosRefBefore = await readFile(path.join(fixture, "plugins", "mobile-use", "skills", "mobile-use", "references", "ios-setup.md"), "utf8");

  runBuild(["--target", "android-studio", "--out-dir", path.join(fixture, "src")], /Refusing to write android-studio output to protected build input path/);
  runBuild(["--target", "awesome-copilot", "--out-dir", path.join(fixture, "src")], /Refusing to write awesome-copilot output to protected build input path/);
  runBuild(["--target", "android-studio", "--out-dir", srcAlias], /Refusing to write android-studio output to protected build input path/);
  runBuild(["--target", "android-studio", "--out-dir", pluginAlias], /Refusing to write android-studio output into tracked plugin directory/);
  runBuild(["--target", "android-studio", "--out-dir", path.join(pluginAlias, "nested")], /Refusing to write android-studio output into tracked plugin directory/);
  runBuild(["--target", "awesome-copilot", "--out-dir", pluginAlias], /Refusing to write awesome-copilot output into tracked plugin directory/);
  runBuild(["--target", "awesome-copilot", "--out-dir", path.join(pluginAlias, "nested")], /Refusing to write awesome-copilot output into tracked plugin directory/);
  runBuild(["--target", "android-studio", "--out-dir", unrelatedDir], /Refusing to clean existing non-empty directory that is not an owned mobile-use build output/);
  runBuild(["--target", "awesome-copilot", "--out-dir", unrelatedDir], /Refusing to clean existing non-empty directory that is not an owned mobile-use build output/);

  assert.equal(await readFile(androidEntryPath, "utf8"), originalAndroidEntry);
  assert.equal(await readFile(androidSkillPath, "utf8"), originalAndroidSkill);
  assert.equal(await readFile(path.join(fixture, "plugins", "mobile-use", "plugin.json"), "utf8"), trackedManifestBefore);
  assert.equal(await readFile(path.join(fixture, "plugins", "mobile-use", "skills", "mobile-use", "SKILL.md"), "utf8"), trackedSkillBefore);
  assert.equal(await readFile(path.join(fixture, "plugins", "mobile-use", "skills", "mobile-use", "references", "ios-setup.md"), "utf8"), trackedIosRefBefore);
  assert.equal(await readFile(keepFile, "utf8"), "do not delete\n");

  // Rebuilding into an existing owned build output directory succeeds for both targets
  const customAwesomeOut = path.join(fixture, "custom-awesome-out");
  runBuild(["--target", "android-studio", "--out-dir", customOut]);
  runBuild(["--target", "android-studio", "--out-dir", customOut]);
  assert.ok((await stat(path.join(customOut, "server", "index.mjs"))).isFile());
  runBuild(["--target", "awesome-copilot", "--out-dir", customAwesomeOut]);
  runBuild(["--target", "awesome-copilot", "--out-dir", customAwesomeOut]);
  assert.ok((await stat(path.join(customAwesomeOut, "skills", "mobile-use", "references", "ios-setup.md"))).isFile());
});

function extractZipWithPlatformTool(zipPath, destDir) {
  if (process.platform === "win32") {
    const result = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ZIP_SRC, $env:ZIP_DEST)",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 60_000,
        env: { ...process.env, ZIP_SRC: zipPath, ZIP_DEST: destDir },
      },
    );
    assert.equal(result.status, 0, `.NET ZipFile extraction failed: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
    return;
  }

  let result = spawnSync("unzip", ["-qq", zipPath, "-d", destDir], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error?.code === "ENOENT") {
    result = spawnSync("python3", ["-m", "zipfile", "-e", zipPath, destDir], {
      encoding: "utf8",
      timeout: 60_000,
    });
  }
  assert.equal(result.status, 0, `Platform unzip failed: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
}

test("pack-android-plugin.mjs produces deterministic ZIP bytes and matching .sha256 with CLS-safe root paths", async (t) => {
  const packageInfo = await json(path.join(root, "package.json"));
  assert.equal(packageInfo.scripts["pack:plugin:android"], "node scripts/pack-android-plugin.mjs");
  const { zipFileName, sha256FileName } = getArchiveFileNames(packageInfo.version);

  const outDir1 = await mkdtemp(path.join(tmpdir(), "mobile-use zip one "));
  const outDir2 = await mkdtemp(path.join(tmpdir(), "mobile-use zip two "));
  t.after(async () => {
    await rm(outDir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(outDir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const packScript = path.join(root, "scripts", "pack-android-plugin.mjs");
  for (const outDir of [outDir1, outDir2]) {
    const packed = spawnSync(process.execPath, [packScript, "--out-dir", outDir], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    assert.equal(packed.status, 0, `${packed.error ?? ""}\n${packed.stdout}\n${packed.stderr}`);
  }

  const zipPath1 = path.join(outDir1, zipFileName);
  const shaPath1 = path.join(outDir1, sha256FileName);
  const zipPath2 = path.join(outDir2, zipFileName);
  const shaPath2 = path.join(outDir2, sha256FileName);

  const zip1 = await readFile(zipPath1);
  const zip2 = await readFile(zipPath2);
  const sha1 = await readFile(shaPath1, "utf8");
  const sha2 = await readFile(shaPath2, "utf8");

  assert.equal(Buffer.compare(zip1, zip2), 0, "Repeated packing must produce byte-identical ZIP archives.");
  assert.equal(sha1, sha2, "Repeated packing must produce identical .sha256 files.");
  assert.doesNotMatch(sha1, /\r\n/, ".sha256 file must use LF line endings for cross-platform sha256sum compatibility.");

  const expectedDigest = sha256Hex(zip1);
  assert.equal(sha1, `${expectedDigest}  ${zipFileName}\n`);
  assert.deepEqual(parseSha256File(sha1), { digest: expectedDigest, filename: zipFileName });

  const entries = readAndValidateZip(zip1);
  assert.deepEqual(
    entries.map((entry) => entry.path),
    [
      "LICENSE",
      "THIRD_PARTY_NOTICES",
      "assets/mobile-use.png",
      "mcp.json",
      "plugin.json",
      "server/index.mjs",
      "skills/mobile-use/SKILL.md",
      "skills/mobile-use/references/screen-recording.md",
    ],
  );
  for (const entry of entries) {
    assert.equal(entry.flags, 0x0800, `${entry.path}: UTF-8 flag must be set with no encryption or data descriptor.`);
    assert.ok(entry.method === 0 || entry.method === 8, `${entry.path}: compression method must be STORE or DEFLATE.`);
    assert.equal(entry.dosTime, 0x0000);
    assert.equal(entry.dosDate, 0x2821);
    assert.equal(entry.externalAttrs, (0o100644 << 16) >>> 0);
    assert.ok(entry.data.length > 0, `${entry.path}: entry must not be empty.`);
  }

  const verifyOk = spawnSync(process.execPath, [packScript, "--verify", zipPath1], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
  });
  assert.equal(verifyOk.status, 0, `${verifyOk.error ?? ""}\n${verifyOk.stdout}\n${verifyOk.stderr}`);

  const tamperedZip = Buffer.from(zip1);
  tamperedZip[tamperedZip.length - 1] ^= 0x01;
  const tamperedZipPath = path.join(outDir2, zipFileName);
  await writeFile(tamperedZipPath, tamperedZip);
  const verifyFail = spawnSync(process.execPath, [packScript, "--verify", tamperedZipPath], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
  });
  assert.notEqual(verifyFail.status, 0, "Verification must reject a tampered ZIP archive.");
  assert.match(verifyFail.stderr, /SHA-256 digest mismatch/);
});

test("pack-android-plugin.mjs enforces ZIP path safety, CLI validation, and output directory guards", async (t) => {
  for (const badPath of [
    "",
    "/plugin.json",
    "server/",
    "server\\index.mjs",
    "C:/plugin.json",
    "C:plugin.json",
    "server//index.mjs",
    "./plugin.json",
    "../plugin.json",
    "server/../plugin.json",
    "plugin.json\u0000",
  ]) {
    assert.throws(() => validateArchiveEntryPath(badPath), `Must reject unsafe archive path: ${JSON.stringify(badPath)}`);
  }

  assert.throws(
    () => createDeterministicZip([
      { path: "plugin.json", data: Buffer.from("{}\n") },
      { path: "plugin.json", data: Buffer.from("{}\n") },
    ], { requirePluginRootFiles: false }),
    /duplicate entry path/,
  );
  assert.throws(
    () => createDeterministicZip([
      { path: "LICENSE", data: Buffer.from("a") },
      { path: "license", data: Buffer.from("b") },
    ], { requirePluginRootFiles: false }),
    /case-colliding entry path/,
  );
  assert.throws(
    () => createDeterministicZip([
      { path: "plugin.json", data: Buffer.alloc(0) },
    ], { requirePluginRootFiles: false }),
    /must not be empty/,
  );
  assert.throws(
    () => createDeterministicZip([
      { path: "mobile-use/plugin.json", data: Buffer.from("{}\n") },
      { path: "mobile-use/mcp.json", data: Buffer.from("{}\n") },
    ]),
    /missing required root-level Android plugin files/,
  );

  // Symlink entries (Unix mode 0o120000) must be rejected when reading a ZIP.
  const syntheticZip = createDeterministicZip(
    [{ path: "plugin.json", data: Buffer.from("{}\n") }],
    { requirePluginRootFiles: false },
  );
  const cdOffset = syntheticZip.readUInt32LE(syntheticZip.length - 6);
  const symlinkZip = Buffer.from(syntheticZip);
  symlinkZip.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
  assert.throws(() => readAndValidateZip(symlinkZip, { requirePluginRootFiles: false }), /must not contain symlinks/);

  const packScript = path.join(root, "scripts", "pack-android-plugin.mjs");
  const runPack = (args, expectedError) => {
    const result = spawnSync(process.execPath, [packScript, ...args], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    assert.notEqual(result.status, 0, `Expected failure for args: ${args.join(" ")}`);
    assert.match(result.stderr, expectedError);
  };

  runPack(["--unknown"], /Unknown argument/);
  runPack(["--verify", "a.zip", "--out-dir", "dist"], /--verify cannot be combined/);
  runPack(["--extract-dir", "tmp"], /require --verify/);
  runPack(["--out-dir", path.join(root, "src")], /protected repository path/);
  runPack(["--out-dir", path.join(root, "plugins", "mobile-use")], /tracked plugin directory/);

  const tempWork = await mkdtemp(path.join(tmpdir(), "mobile-use pack guards "));
  t.after(() => rm(tempWork, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const builtDir = path.join(tempWork, "built");
  const built = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "build-plugin.mjs"), "--target", "android-studio", "--out-dir", builtDir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(built.status, 0, `${built.error ?? ""}\n${built.stdout}\n${built.stderr}`);

  runPack(["--source-dir", builtDir, "--out-dir", builtDir], /Refusing to write release archive inside --source-dir/);

  const iosLeakPath = path.join(builtDir, "skills", "mobile-use", "references", "ios-setup.md");
  await writeFile(iosLeakPath, "WDA\n");
  runPack(["--source-dir", builtDir, "--out-dir", path.join(tempWork, "out")], /layout mismatch/);
  await rm(iosLeakPath);

  const licensePath = path.join(builtDir, "LICENSE");
  const originalLicense = await readFile(licensePath);
  await writeFile(licensePath, "");
  runPack(["--source-dir", builtDir, "--out-dir", path.join(tempWork, "out")], /does not contain MIT License/);
  await writeFile(licensePath, originalLicense);

  const linkPath = path.join(builtDir, "extra-link");
  await symlink(path.join(builtDir, "assets"), linkPath, "junction");
  runPack(["--source-dir", builtDir, "--out-dir", path.join(tempWork, "out")], /Unexpected non-file entry|symlinks/);
  await rm(linkPath, { recursive: true, force: true });

  // Individual output file guards: reject symlinks/non-files, atomically replace existing files without mutating linked targets
  const packageInfo = await json(path.join(root, "package.json"));
  const { zipFileName, sha256FileName } = getArchiveFileNames(packageInfo.version);
  const outputGuardDir = path.join(tempWork, "output-guard");
  await mkdir(outputGuardDir, { recursive: true });
  const guardZipPath = path.join(outputGuardDir, zipFileName);
  const guardShaPath = path.join(outputGuardDir, sha256FileName);

  // Repeated writes over regular output files in the same directory succeed via atomic replacement.
  for (let pass = 0; pass < 2; pass += 1) {
    const ok = spawnSync(process.execPath, [packScript, "--source-dir", builtDir, "--out-dir", outputGuardDir], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    assert.equal(ok.status, 0, `${ok.error ?? ""}\n${ok.stdout}\n${ok.stderr}`);
  }
  await rm(guardZipPath);
  await rm(guardShaPath);

  const protectedFile = path.join(tempWork, "protected-target.txt");
  await writeFile(protectedFile, "do not overwrite\n");

  const testSymlinkAtOutput = async (targetOutputPath) => {
    let createdFileSymlink = false;
    try {
      await symlink(protectedFile, targetOutputPath, "file");
      createdFileSymlink = true;
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      await symlink(builtDir, targetOutputPath, "junction");
    }
    try {
      runPack(
        ["--source-dir", builtDir, "--out-dir", outputGuardDir],
        /Refusing to overwrite symlink at release output path/,
      );
      assert.equal(await readFile(protectedFile, "utf8"), "do not overwrite\n");
      if (targetOutputPath === guardShaPath) {
        await assert.rejects(stat(guardZipPath), { code: "ENOENT" });
      }
    } finally {
      await rm(targetOutputPath, { recursive: true, force: true });
    }
    return createdFileSymlink;
  };
  await testSymlinkAtOutput(guardZipPath);
  await testSymlinkAtOutput(guardShaPath);

  // Existing directory at an output file path must also be rejected.
  await mkdir(guardZipPath);
  runPack(
    ["--source-dir", builtDir, "--out-dir", outputGuardDir],
    /Refusing to overwrite non-file entry at release output path/,
  );
  await rm(guardZipPath, { recursive: true, force: true });

  // Atomic temp-file replacement must not mutate hard-linked targets in place.
  const hardLinkedTarget = path.join(tempWork, "hardlinked-target.txt");
  await writeFile(hardLinkedTarget, "keep hardlink target intact\n");
  await link(hardLinkedTarget, guardZipPath);
  await link(hardLinkedTarget, guardShaPath);
  const replacedHardLink = spawnSync(
    process.execPath,
    [packScript, "--source-dir", builtDir, "--out-dir", outputGuardDir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(replacedHardLink.status, 0, `${replacedHardLink.error ?? ""}\n${replacedHardLink.stdout}\n${replacedHardLink.stderr}`);
  assert.equal(await readFile(hardLinkedTarget, "utf8"), "keep hardlink target intact\n");

  // --verify --extract-dir must reject directories overlapping the archive or checksum inside owned dist/ before cleanup.
  const distRoot = path.join(root, "dist");
  await mkdir(distRoot, { recursive: true });
  const distReleaseDir = await mkdtemp(path.join(distRoot, "pack-guard-release-"));
  const distShaDir = await mkdtemp(path.join(distRoot, "pack-guard-sha-"));
  t.after(async () => {
    await rm(distReleaseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(distShaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const packedInDist = spawnSync(
    process.execPath,
    [packScript, "--source-dir", builtDir, "--out-dir", distReleaseDir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(packedInDist.status, 0, `${packedInDist.error ?? ""}\n${packedInDist.stdout}\n${packedInDist.stderr}`);

  const distZipPath = path.join(distReleaseDir, zipFileName);
  const distShaPath = path.join(distReleaseDir, sha256FileName);
  const distZipBefore = await readFile(distZipPath);
  const distShaBefore = await readFile(distShaPath, "utf8");

  runPack(["--verify", distZipPath, "--extract-dir", distReleaseDir], /protected build input path/);
  assert.equal(Buffer.compare(await readFile(distZipPath), distZipBefore), 0);
  assert.equal(await readFile(distShaPath, "utf8"), distShaBefore);

  const separateShaPath = path.join(distShaDir, sha256FileName);
  await writeFile(separateShaPath, distShaBefore, "utf8");
  runPack(
    ["--verify", distZipPath, "--sha256", separateShaPath, "--extract-dir", distShaDir],
    /protected build input path/,
  );
  assert.equal(await readFile(separateShaPath, "utf8"), distShaBefore);

  // Extracting into a non-overlapping subdirectory inside dist/ still succeeds and preserves the archive and checksum.
  const distExtractSubdir = path.join(distReleaseDir, "extracted");
  const verifySubdir = spawnSync(
    process.execPath,
    [packScript, "--verify", distZipPath, "--extract-dir", distExtractSubdir],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  assert.equal(verifySubdir.status, 0, `${verifySubdir.error ?? ""}\n${verifySubdir.stdout}\n${verifySubdir.stderr}`);
  assert.ok((await stat(path.join(distExtractSubdir, "server", "index.mjs"))).isFile());
  assert.equal(Buffer.compare(await readFile(distZipPath), distZipBefore), 0);
  assert.equal(await readFile(distShaPath, "utf8"), distShaBefore);
});

test("extracted Android plugin archive contains only Android files and starts the 12-tool Android MCP server cleanly over stdio", async (t) => {
  const packageInfo = await json(path.join(root, "package.json"));
  const externalExtractedDir = process.env.MOBILE_USE_ANDROID_EXTRACTED_DIR;
  let extractedDir = externalExtractedDir ? path.resolve(externalExtractedDir) : null;

  if (extractedDir) {
    assert.ok((await stat(extractedDir)).isDirectory(), `MOBILE_USE_ANDROID_EXTRACTED_DIR must exist: ${extractedDir}`);
  } else {
    const workDir = await mkdtemp(path.join(tmpdir(), "mobile-use extracted zip "));
    t.after(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const zipOutDir = path.join(workDir, "zip-out");
    extractedDir = path.join(workDir, "extracted");

    const packed = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "pack-android-plugin.mjs"), "--out-dir", zipOutDir],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 },
    );
    assert.equal(packed.status, 0, `${packed.error ?? ""}\n${packed.stdout}\n${packed.stderr}`);

    const { zipFileName } = getArchiveFileNames(packageInfo.version);
    const zipPath = path.join(zipOutDir, zipFileName);
    extractZipWithPlatformTool(zipPath, extractedDir);

    // Cross-check every file extracted by the platform ZIP tool against our strict reader.
    const zipEntries = readAndValidateZip(await readFile(zipPath));
    for (const entry of zipEntries) {
      const diskBytes = await readFile(path.join(extractedDir, ...entry.path.split("/")));
      assert.equal(Buffer.compare(diskBytes, entry.data), 0, `Platform-extracted file differs for ${entry.path}.`);
    }
  }

  const relativeToRoot = path.relative(root, extractedDir);
  assert.ok(
    relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot),
    "extracted archive must live outside this checkout so node_modules resolution is isolated",
  );

  const actualFiles = (await readdir(extractedDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(extractedDir, path.join(entry.parentPath, entry.name)).replace(/\\/g, "/"))
    .sort();
  assert.deepEqual(actualFiles, [
    "LICENSE",
    "THIRD_PARTY_NOTICES",
    "assets/mobile-use.png",
    "mcp.json",
    "plugin.json",
    "server/index.mjs",
    "skills/mobile-use/SKILL.md",
    "skills/mobile-use/references/screen-recording.md",
  ]);
  await assert.rejects(stat(path.join(extractedDir, "skills", "mobile-use", "references", "ios-setup.md")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(extractedDir, "node_modules")), { code: "ENOENT" });

  const manifest = await json(path.join(extractedDir, "plugin.json"));
  assert.equal(manifest.name, "mobile-use");
  assert.equal(manifest.version, packageInfo.version);
  assert.equal(manifest.license, "MIT");
  const logoBytes = await readFile(path.join(extractedDir, "assets", "mobile-use.png"));
  assert.deepEqual(logoBytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  for (const relative of [
    "plugin.json",
    "mcp.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES",
    "skills/mobile-use/SKILL.md",
    "skills/mobile-use/references/screen-recording.md",
  ]) {
    const text = await readFile(path.join(extractedDir, ...relative.split("/")), "utf8");
    assert.ok(text.length > 0, `${relative} must not be empty.`);
    assert.doesNotMatch(text, /\r\n/, `${relative} must use LF line endings.`);
    assert.doesNotMatch(
      text,
      /\biOS\b|\bWDA\b|WebDriverAgent|go-ios|Apple USB|mobile_ios_runtime|ios-setup\.md|\bplist\b|MOBILE_USE_PLATFORM|MOBILE_USE_WDA_URL|MOBILE_USE_IOS_/i,
      `${relative} must not contain iOS, WDA, or plist references.`,
    );
  }
  const bundle = await readFile(path.join(extractedDir, "server", "index.mjs"), "utf8");
  assert.ok(bundle.length > 0);
  assert.doesNotMatch(
    bundle,
    /\bplist\b|mobile_ios_runtime|ios-setup\.md|WebDriverAgent|MOBILE_USE_WDA_URL|MOBILE_USE_IOS_|go-ios/i,
  );

  const mcp = await json(path.join(extractedDir, "mcp.json"));
  assert.deepEqual(mcp.mcpServers["mobile-use"], {
    type: "stdio",
    command: "node",
    args: ["${PLUGIN_ROOT}/server/index.mjs"],
    cwd: "${PLUGIN_ROOT}",
  });
  const launcherArgs = mcp.mcpServers["mobile-use"].args.map((arg) => arg.replaceAll("${PLUGIN_ROOT}", extractedDir));
  const launcherCwd = mcp.mcpServers["mobile-use"].cwd.replaceAll("${PLUGIN_ROOT}", extractedDir);
  const env = {
    ...getDefaultEnvironment(),
    MOBILE_USE_ADB_PATH: path.join(extractedDir, missingAdbName),
    MOBILE_USE_PLATFORM: "ios",
    MOBILE_USE_WDA_URL: "http://127.0.0.1:8100",
    MOBILE_USE_IOS_RUNTIME: "managed",
    MOBILE_USE_IOS_RUNNER_BUNDLE_ID: "example.runner.xctrunner",
  };

  for (const mode of ["legacy", "auto"]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: launcherArgs,
      cwd: launcherCwd,
      env,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (data) => { stderr += data.toString(); });
    const client = new Client(
      { name: "mobile-use-extracted-zip-check", version: "0.1.0" },
      { versionNegotiation: { mode } },
    );
    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion()?.name, "mobile-use");
      assert.equal(client.getServerVersion()?.version, packageInfo.version);
      const instructions = client.getInstructions() ?? "";
      assert.match(instructions, /On first use in each session, call mobile_doctor/);
      assert.doesNotMatch(instructions, /WebDriverAgent|go-ios|MOBILE_USE_WDA_URL|mobile_ios_runtime|MOBILE_USE_PLATFORM|\bplist\b/i);
      if (mode === "auto") assert.ok(client.getDiscoverResult(), "modern discover negotiation must succeed");
      if (mode === "legacy") await client.ping();

      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [
        "mobile_app_management", "mobile_doctor", "mobile_input_text", "mobile_list_devices",
        "mobile_observe", "mobile_press_key", "mobile_screen_recording", "mobile_select_device",
        "mobile_start_adb_server", "mobile_swipe", "mobile_tap", "mobile_wake",
      ]);
      assert.equal(tools.some((tool) => tool.name === "mobile_ios_runtime"), false);

      const doctor = await client.callTool({ name: "mobile_doctor", arguments: {} });
      assert.equal(doctor.isError, true);
      const failure = JSON.parse(doctor.content.find((block) => block.type === "text")?.text ?? "{}");
      assert.equal(failure.error.code, "ADB_NOT_FOUND");
      assert.match(stderr, /^mobile-use: ADB_NOT_FOUND\r?\n$/);
    } finally {
      await client.close();
    }
  }

  const child = spawn(process.execPath, launcherArgs, {
    cwd: launcherCwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data.toString(); });
  child.stderr.on("data", (data) => { stderr += data.toString(); });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.end();
  assert.deepEqual(await closed, { code: 0, signal: null });
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});
