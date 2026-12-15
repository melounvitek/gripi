import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const piExecutable = process.env.GRIPI_PI || execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
const piPackageRoot = await resolvePiPackageRoot(piExecutable);
// npm nests jiti inside a global Pi package but hoists it beside the package in Pi's managed install.
const jitiRoot = path.dirname(createRequire(path.join(piPackageRoot, "package.json")).resolve("jiti/package.json"));
const { createJiti } = await import(pathToFileURL(path.join(jitiRoot, "lib/jiti.mjs")));
const piIndex = path.join(piPackageRoot, "dist/index.js");
const extensionPath = path.resolve("pi_extensions/gripi-tree.ts");
const skillPath = path.resolve("pi_skills/gripi/SKILL.md");

async function resolvePiPackageRoot(executable) {
  const root = await packageRootAbove(executable) || await packageRootAbove(scriptBehindLauncher(executable));
  if (!root) throw new Error(`Cannot find Pi package root for ${executable}`);
  return root;
}

async function packageRootAbove(file) {
  let directory = path.dirname(await realpath(file));
  while (!existsSync(path.join(directory, "package.json"))) {
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return directory;
}

// Pi's installer puts a shell launcher on PATH, outside the package. A Node preload reports the
// script the launcher ends up running; --version keeps Pi from starting if the preload is ignored.
function scriptBehindLauncher(launcher) {
  return execFileSync(launcher, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "--import=data:text/javascript,console.log(process.argv[1]);process.exit(0)" },
  }).trim();
}

for (const entrypoint of ["dist/cli.js", "dist/bundle/cli.js"]) {
  test(`resolves the Pi package root for ${entrypoint}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "gripi-pi-package-"));
    try {
      const packageRoot = path.join(directory, "pi-package");
      const cli = path.join(packageRoot, entrypoint);
      await mkdir(path.dirname(cli), { recursive: true });
      await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ type: "module" }));
      await writeFile(cli, "");
      const executable = path.join(directory, "pi");
      await symlink(cli, executable);

      assert.equal(await resolvePiPackageRoot(cli), packageRoot);
      assert.equal(await resolvePiPackageRoot(executable), packageRoot);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("resolves the Pi package root behind a launcher script", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-pi-launcher-"));
  try {
    const packageRoot = path.join(directory, "release", "pi-package");
    const cli = path.join(packageRoot, "dist/cli.js");
    await mkdir(path.dirname(cli), { recursive: true });
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    const launcher = path.join(directory, "pi");
    await writeFile(launcher, `#!/bin/sh\nexec "${cli}" "$@"\n`, { mode: 0o755 });

    assert.equal(await resolvePiPackageRoot(launcher), packageRoot);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reload bridge refreshes native Pi resources in RPC mode", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-reload-extension-"));
  const project = path.join(directory, "project");
  const prompts = path.join(project, ".pi", "prompts");
  await mkdir(prompts, { recursive: true });
  const child = spawn(piExecutable, ["--mode", "rpc", "--no-session", "--extension", extensionPath, "--approve"], {
    cwd: project,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(directory, "agent"), PI_SKIP_VERSION_CHECK: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const records = rpcRecords(child);

  try {
    child.stdin.write(`${JSON.stringify({ id: "before", type: "get_commands" })}\n`);
    const before = await records.next((record) => record.id === "before");
    assert.ok(!before.data.commands.some((command) => command.name === "fresh-resource"));

    await writeFile(path.join(prompts, "fresh-resource.md"), "Fresh resource\n", "utf8");
    const reloadRequest = "abc";
    child.stdin.write(`${JSON.stringify({ id: "reload", type: "prompt", message: `/gripi_reload ${reloadRequest} e30` })}\n`);
    const [reload, status] = await Promise.all([
      records.next((record) => record.id === "reload"),
      records.next((record) => record.statusKey === `gripi_reload:${reloadRequest}`),
    ]);
    assert.equal(reload.success, true);
    assert.deepEqual(JSON.parse(status.statusText), { ok: true });

    child.stdin.write(`${JSON.stringify({ id: "after", type: "get_commands" })}\n`);
    const after = await records.next((record) => record.id === "after");
    assert.ok(after.data.commands.some((command) => command.name === "fresh-resource" && command.source === "prompt"));
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

// Pi keeps the first skill of a name, and the skills it finds come before those passed with --skill.
test("Pi loads Gripi's skill unless the user has a skill of that name", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-skill-"));
  const agent = path.join(directory, "agent");
  const gripiSkill = async () => {
    const child = spawn(piExecutable, ["--mode", "rpc", "--no-session", "--skill", skillPath], {
      cwd: directory,
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SKIP_VERSION_CHECK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const records = rpcRecords(child);
    try {
      child.stdin.write(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
      const { data } = await records.next((record) => record.id === "commands");
      return data.commands.find((command) => command.name === "skill:gripi");
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  };

  try {
    assert.match((await gripiSkill())?.description, /^Works with Gripi sessions through the gripi command\./);

    const own = path.join(agent, "skills", "gripi");
    await mkdir(own, { recursive: true });
    await writeFile(path.join(own, "SKILL.md"), "---\nname: gripi\ndescription: My own notes on Gripi.\n---\n");
    assert.equal((await gripiSkill())?.description, "My own notes on Gripi.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// A gripi command that prints its arguments, or fails as gripi does when it can't reach the gateway.
async function fakeGripi(directory) {
  const command = path.join(directory, "gripi");
  await writeFile(command, `#!/usr/bin/env node
if (process.argv.includes("unreachable")) {
  process.stderr.write("gripi search: the gateway cannot be reached\\n");
  process.exit(1);
}
console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.GRIPI_USER_TOKEN }));
`, { mode: 0o755 });
  return command;
}

test("a Pi that finds sessions for Gripi searches and reads them with gripi, within the sidebar's filters", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-find-tools-"));
  const variables = { GRIPI_FIND_SESSIONS: await fakeGripi(directory), GRIPI_FIND_CWD: "/home/me/project", GRIPI_USER_TOKEN: "piu_alice" };
  const previous = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  assert.deepEqual([...(await loadTreeExtension()).tools.keys()], []);
  Object.assign(process.env, variables);
  const { tools } = await loadTreeExtension();
  assert.deepEqual([...tools.keys()], ["search_sessions", "show_session"]);
  const text = async (name, params) => JSON.parse((await tools.get(name).execute("call", params, undefined)).content[0].text);

  assert.deepEqual(await text("search_sessions", { text: "--all backup" }), { args: ["search", "--cwd", "/home/me/project", "--", "--all backup"], token: "piu_alice" });
  assert.deepEqual(await text("show_session", { id: "01a2-b3" }), { args: ["show", "--all", "--", "01a2-b3"], token: "piu_alice" });
  await assert.rejects(tools.get("search_sessions").execute("call", { text: "unreachable" }, undefined), { message: "gripi search: the gateway cannot be reached" });
});

test("a Pi that finds sessions for Gripi has no other tools", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-find-pi-"));
  const probe = path.join(directory, "probe.ts");
  await writeFile(probe, `export default function (pi) {
  pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("active-tools", JSON.stringify(pi.getActiveTools())));
}
`);
  // The flags that Gripi starts such a Pi with (internal/agent/pi/adapter.go).
  const child = spawn(piExecutable, [
    "--tools", "search_sessions,show_session", "--exclude-tools", "mcp__*", "--no-skills", "--no-context-files", "--thinking", "low",
    "--mode", "rpc", "--extension", extensionPath, "--no-session", "--extension", probe,
  ], {
    cwd: directory,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(directory, "agent"), PI_SKIP_VERSION_CHECK: "1", GRIPI_FIND_SESSIONS: await fakeGripi(directory) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const records = rpcRecords(child);
  try {
    const status = await records.next((record) => record.statusKey === "active-tools");
    assert.deepEqual(JSON.parse(status.statusText).sort(), ["search_sessions", "show_session"]);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

function rpcRecords(child) {
  let buffer = "";
  let stderr = "";
  const queued = [];
  const waiting = [];
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    while (buffer.includes("\n")) {
      const newline = buffer.indexOf("\n");
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const record = JSON.parse(line);
      const index = waiting.findIndex(({ predicate }) => predicate(record));
      if (index < 0) queued.push(record);
      else waiting.splice(index, 1)[0].resolve(record);
    }
  });
  child.on("exit", () => {
    for (const waiter of waiting.splice(0)) waiter.reject(new Error(`Pi RPC exited before responding: ${stderr}`));
  });

  return {
    next(predicate) {
      const index = queued.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
      return new Promise((resolve, reject) => waiting.push({ predicate, resolve, reject }));
    },
  };
}

test("large native trees are compacted before crossing the extension bridge", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-tree-extension-"));
  try {
    const jiti = createJiti(import.meta.url, {
      interopDefault: true,
      alias: { "@earendil-works/pi-coding-agent": piIndex },
    });
    const loadExtension = await jiti.import(extensionPath, { default: true });
    const commands = new Map();
    const events = new Map();
    loadExtension({
      registerCommand(name, command) { commands.set(name, command); },
      on(name, handler) { events.set(name, handler); },
      setLabel() {},
    });
    await events.get("session_start")({}, { cwd: directory, isProjectTrusted: () => true });

    const nodes = Array.from({ length: 1001 }, (_, index) => {
      const role = index === 1 ? "toolResult" : "user";
      const text = index === 0
        ? "x".repeat(20_000)
        : role === "toolResult" ? `Tool preview ${"y".repeat(20_000)}` : `Prompt ${index}`;
      return {
        entry: {
          id: `entry-${index}`,
          parentId: null,
          type: "message",
          timestamp: `2026-06-13T10:00:00Z${"t".repeat(2_000)}`,
          message: {
            role,
            content: [{ type: "text", text }, ...(index === 0 ? [{ type: "image", data: "RAW_IMAGE_DATA", mimeType: "image/png" }] : [])],
          },
        },
        children: [],
        label: index === 0 ? "checkpoint" : "l".repeat(2_000),
        labelTimestamp: "2026-06-13T10:00:00Z",
      };
    });

    let statusText;
    await commands.get("gripi_tree_snapshot").handler(
      `abc ${Buffer.from(JSON.stringify({ filter: "all" })).toString("base64url")}`,
      {
        sessionManager: { getTree: () => nodes, getLeafId: () => "entry-8" },
        ui: { setStatus(_key, value) { statusText = value; } },
      },
    );

    const snapshot = JSON.parse(statusText);
    assert.equal(snapshot.ok, true, snapshot.error);
    assert.ok(snapshot.entries.length < 1000);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.totalEntries, 1001);
    assert.equal(snapshot.leafId, "entry-8");
    assert.deepEqual(snapshot.entries.filter(({ current }) => current).map(({ entryId }) => entryId), ["entry-8"]);
    assert.deepEqual(snapshot.entries.filter(({ latest }) => latest).map(({ entryId }) => entryId), ["entry-1000"]);
    const first = snapshot.entries.find(({ entryId }) => entryId === "entry-0");
    const tool = snapshot.entries.find(({ entryId }) => entryId === "entry-1");
    assert.equal(first.label, "checkpoint");
    assert.ok(Buffer.byteLength(first.text, "utf8") <= 512);
    assert.match(tool.text, /^Tool preview/);
    assert.ok(Buffer.byteLength(tool.text, "utf8") <= 512);
    assert.ok(!statusText.includes("RAW_IMAGE_DATA"));
    assert.ok(Buffer.byteLength(statusText, "utf8") < 1_000_000);

    let reloadCalls = 0;
    const reloadArgs = (requestId) => `${requestId} ${Buffer.from("{}").toString("base64url")}`;
    await commands.get("gripi_reload").handler(reloadArgs("def"), {
      isIdle: () => true,
      reload: async () => { reloadCalls += 1; },
      ui: { setStatus(_key, value) { statusText = value; } },
    });
    assert.equal(reloadCalls, 1);
    assert.deepEqual(JSON.parse(statusText), { ok: true });

    await commands.get("gripi_reload").handler(reloadArgs("fed"), {
      isIdle: () => false,
      reload: async () => { reloadCalls += 1; },
      ui: { setStatus(_key, value) { statusText = value; } },
    });
    assert.equal(reloadCalls, 1);
    assert.deepEqual(JSON.parse(statusText), { ok: false, error: "Session is busy" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const MiB = 1024 * 1024;
const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Pi in RPC mode in cwd, with the scripted model and Gripi's extension, and its agent folder in directory.
function startTestPi(directory, cwd, args, { useDefaultModel = false } = {}) {
  const child = spawn(piExecutable, [
    "--mode", "rpc", "-ne", "--approve",
    "--extension", path.resolve("test/helpers/fake_provider.ts"), "--extension", extensionPath,
    ...(useDefaultModel ? [] : ["--model", "fake/fake-1"]), ...args,
  ], {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(directory, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const records = rpcRecords(child);
  const request = (id, command) => {
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    return records.next((record) => record.id === id);
  };
  return {
    records,
    request,
    // Runs the prompt, a bash call and a reply, with an image.
    async run() {
      const script = JSON.stringify([[{ name: "bash", arguments: { command: "echo hi" } }]]);
      await request("run", { type: "prompt", message: `RUN ${script}`, images: [{ type: "image", data: pngData, mimeType: "image/png" }] });
      await records.next((record) => record.type === "agent_settled");
    },
    async bridgeRequest(name, requestId, payload) {
      const [response, status] = await Promise.all([
        request(requestId, { type: "prompt", message: `/${name} ${requestId} ${Buffer.from(JSON.stringify(payload)).toString("base64url")}` }),
        records.next((record) => record.statusKey === `${name}:${requestId}`),
      ]);
      assert.equal(response.success, true, response.error);
      return JSON.parse(status.statusText);
    },
    async stop() {
      child.kill("SIGTERM");
      if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

const fakeModel = { provider: "fake", id: "fake-1" };

test("saving an in-scope default preserves model patterns and project settings", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-model-default-"));
  const project = path.join(directory, "project");
  const globalSettings = path.join(directory, "agent", "settings.json");
  const projectSettings = path.join(project, ".pi", "settings.json");
  const initial = { defaultProvider: "incomplete", defaultThinkingLevel: "xhigh", enabledModels: ["fake/*"] };
  const projectJSON = JSON.stringify({ defaultProvider: "project", defaultModel: "project-model" });
  await mkdir(path.dirname(projectSettings), { recursive: true });
  await mkdir(path.dirname(globalSettings));
  await writeFile(projectSettings, projectJSON);
  await writeFile(globalSettings, JSON.stringify(initial));
  const pi = startTestPi(directory, project, ["--no-session", "--models", "fake/fake-1:low"]);

  try {
    const models = (id) => pi.bridgeRequest("gripi_scoped_models", id, {});
    const save = (id, model) => pi.bridgeRequest("gripi_save_default", id, model);
    const getState = async (id) => (await pi.request(id, { type: "get_state" })).data;
    assert.notEqual((await getState("initial")).thinkingLevel, "medium");
    await pi.request("level", { type: "set_thinking_level", level: "medium" });
    const state = await getState("before");
    assert.equal(state.thinkingLevel, "medium");
    const usage = (await pi.request("stats", { type: "get_session_stats" })).data.contextUsage;
    const scoped = { ok: true, models: [fakeModel], canSaveDefault: true, contextTokens: usage.tokens };
    assert.deepEqual(await models("a1"), { ...scoped, defaultModel: null });

    const external = { ...initial, defaultProvider: "global", defaultModel: "global-model", modelThinkingLevels: { "fake/other": "low" } };
    await writeFile(globalSettings, JSON.stringify(external));
    assert.deepEqual(await models("a2"), { ...scoped, defaultModel: { provider: "global", id: "global-model" } });

    assert.equal((await save("a3", { ...fakeModel, provider: "stale" })).ok, false);
    assert.equal((await save("a4", { ...fakeModel, id: "stale" })).ok, false);
    assert.equal((await save("a5", { provider: "fake" })).ok, false);
    assert.deepEqual(JSON.parse(await readFile(globalSettings, "utf8")), external);

    assert.deepEqual(await save("a6", fakeModel), { ok: true });
    assert.deepEqual(JSON.parse(await readFile(globalSettings, "utf8")), { ...external, defaultProvider: "fake", defaultModel: "fake-1", defaultThinkingLevel: "medium" });
    assert.equal(await readFile(projectSettings, "utf8"), projectJSON);
    assert.deepEqual(await models("a7"), { ...scoped, defaultModel: fakeModel });
    assert.deepEqual(await getState("after"), state);

    const fresh = startTestPi(directory, directory, ["--no-session"], { useDefaultModel: true });
    try {
      const { data } = await fresh.request("fresh", { type: "get_state" });
      assert.equal(data.model.provider, fakeModel.provider);
      assert.equal(data.model.id, fakeModel.id);
      assert.equal(data.thinkingLevel, "medium");
    } finally {
      await fresh.stop();
    }
  } finally {
    await pi.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("saving a default outside the scope makes it the startup model for new sessions", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-model-scope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const settings = path.join(directory, "agent", "settings.json");
  await mkdir(path.dirname(settings));
  await writeFile(settings, JSON.stringify({ enabledModels: ["fake/fake-1:low"] }));
  const pi = startTestPi(directory, directory, ["--no-session"]);
  const model = { provider: "fake", id: "fake-2" };
  try {
    const selected = await pi.request("select", { type: "set_model", provider: model.provider, modelId: model.id });
    assert.equal(selected.success, true, selected.error);
    assert.deepEqual(await pi.bridgeRequest("gripi_save_default", "a1", model), { ok: true });
    assert.deepEqual(await pi.bridgeRequest("gripi_save_default", "a2", model), { ok: true });
  } finally {
    await pi.stop();
  }

  const fresh = startTestPi(directory, directory, ["--no-session"], { useDefaultModel: true });
  try {
    const { data } = await fresh.request("fresh", { type: "get_state" });
    assert.equal(data.model.id, model.id);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).enabledModels, ["fake/fake-1:low", "fake/fake-2"]);
  } finally {
    await fresh.stop();
  }
});

test("saving a default does not create a scope for unrestricted sessions", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-model-unrestricted-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pi = startTestPi(directory, directory, ["--no-session"]);
  try {
    assert.deepEqual(await pi.bridgeRequest("gripi_save_default", "a1", fakeModel), { ok: true });
    const settings = JSON.parse(await readFile(path.join(directory, "agent", "settings.json"), "utf8"));
    assert.equal(settings.enabledModels, undefined);
  } finally {
    await pi.stop();
  }
});

test("saving Pi's default reports native settings load and queued write errors", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-model-default-error-"));
  const settings = path.join(directory, "agent", "settings.json");
  const pi = startTestPi(directory, directory, ["--no-session"]);

  try {
    await pi.request("ready", { type: "get_state" });
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, "{broken");
    const save = (id) => pi.bridgeRequest("gripi_save_default", id, fakeModel);
    const loadFailure = await save("b1");
    assert.equal(loadFailure.ok, false);
    assert.match(loadFailure.error, /JSON/i);
    assert.equal(await readFile(settings, "utf8"), "{broken");

    await rm(settings);
    // The target does not exist when SettingsManager reads it, but it cannot write through the link.
    await symlink(path.join(directory, "missing", "settings.json"), settings);
    const writeFailure = await save("b2");
    assert.equal(writeFailure.ok, false);
    assert.match(writeFailure.error, /ENOENT/);
  } finally {
    await pi.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the model bridge requires Pi 0.84.3 or later to save a default explicitly", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-model-default-compat-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const settings = path.join(directory, "settings.json");
  const initial = { defaultProvider: "original", defaultModel: "original-model" };
  await writeFile(settings, JSON.stringify(initial));
  for (const [version, supported] of [["0.81.1", false], ["0.84.2", false], ["0.84.3-rc.1", false], ["0.84.3", true]]) {
    const stub = path.join(directory, `pi-${version}.mjs`);
    await writeFile(stub, `import { SettingsManager as NativeSettingsManager } from ${JSON.stringify(pathToFileURL(piIndex).href)};
export const VERSION = ${JSON.stringify(version)};
export const SettingsManager = { create: (cwd, _agentDir, options) => NativeSettingsManager.create(cwd, ${JSON.stringify(directory)}, options) };`);
    const commands = await loadTreeExtension(stub);
    const scopedModels = version === "0.81.1" ? undefined : [{ model: { ...fakeModel, name: "Fake 1" }, thinkingLevel: "high" }];
    const ctx = { cwd: directory, model: fakeModel, scopedModels, getContextUsage: () => ({ tokens: null }) };
    assert.deepEqual(await bridge(commands, "gripi_scoped_models", {}, undefined, ctx), {
      ok: true,
      ...(scopedModels ? { models: [fakeModel] } : {}),
      defaultModel: { provider: "original", id: "original-model" },
      canSaveDefault: supported,
      contextTokens: null,
    });
    if (!supported) {
      const save = await bridge(commands, "gripi_save_default", fakeModel, undefined, ctx);
      assert.equal(save.ok, false);
      assert.match(save.error, /0\.84\.3/);
      assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), initial);
    }
  }
});

test("history bridge reads Pi's in-memory session in RPC mode", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-history-extension-"));
  const project = path.join(directory, "project");
  await mkdir(project);
  const pi = startTestPi(directory, project, ["--no-session"]);
  const { bridgeRequest } = pi;

  try {
    await pi.run();

    const history = await bridgeRequest("gripi_history", "a1", {});
    assert.equal(history.ok, true, history.error);
    const messages = history.entries.filter((entry) => entry.type === "message" && entry.message.role !== "system");
    assert.deepEqual(messages.map((entry) => entry.message.role), ["user", "assistant", "toolResult", "assistant"]);
    const prompt = messages[0];
    assert.deepEqual(prompt.message.content[1], { type: "image", data: "-", mimeType: "image/png" });

    assert.deepEqual(await bridgeRequest("gripi_history_image", "a2", { entryId: prompt.id, index: 0 }), { ok: true, data: pngData, mimeType: "image/png" });
  } finally {
    await pi.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("save bridge writes Pi's in-memory session to a file that Pi forks into a folder", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-save-extension-"));
  const scratch = path.join(directory, "scratch");
  const project = path.join(directory, "project");
  const sessions = path.join(directory, "sessions");
  await mkdir(scratch);
  await mkdir(project);
  const saved = path.join(directory, "saved.jsonl");
  const memory = startTestPi(directory, scratch, ["--no-session"]);
  let fork;

  try {
    await memory.run();
    assert.deepEqual(await memory.bridgeRequest("gripi_save_session", "c1", { path: saved }), { ok: true });
    assert.equal((await stat(saved)).mode & 0o777, 0o600);
    // A file already there stays as it is.
    await writeFile(saved, "other");
    assert.equal((await memory.bridgeRequest("gripi_save_session", "c2", { path: saved })).ok, false);
    assert.equal(await readFile(saved, "utf8"), "other");
    await rm(saved);
    assert.deepEqual(await memory.bridgeRequest("gripi_save_session", "c3", { path: saved }), { ok: true });

    fork = startTestPi(directory, project, ["--fork", saved, "--session-dir", sessions]);
    const { data } = await fork.request("messages", { type: "get_messages" });
    const messages = data.messages.filter((message) => message.role !== "system");
    assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
    assert.deepEqual(messages[0].content[1], { type: "image", data: pngData, mimeType: "image/png" });
    const { data: state } = await fork.request("state", { type: "get_state" });
    assert.equal(path.dirname(state.sessionFile), sessions);
    assert.equal(JSON.parse((await readFile(state.sessionFile, "utf8")).split("\n")[0]).cwd, project);
  } finally {
    await memory.stop();
    await fork?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("save bridge leaves a busy session unsaved", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gripi-save-busy-"));
  const saved = path.join(directory, "saved.jsonl");
  const commands = await loadTreeExtension();
  let reply;
  try {
    await commands.get("gripi_save_session").handler(`abc ${Buffer.from(JSON.stringify({ path: saved })).toString("base64url")}`, {
      isIdle: () => false,
      sessionManager: { getHeader: () => ({ type: "session" }), getEntries: () => [] },
      ui: { setStatus(_key, value) { reply = value; } },
    });
    assert.deepEqual(JSON.parse(reply), { ok: false, error: "Session is busy" });
    assert.equal(existsSync(saved), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("history replaces image data without changing Pi's entries, and reads one image by its number", async () => {
  const commands = await loadTreeExtension();
  const image = (data, mimeType = "image/png") => ({ type: "image", data, mimeType });
  const branch = branchOf(
    { role: "user", content: [{ type: "text", text: "Look" }, image("A"), image("B", "image/svg+xml"), image(""), image("C", "image/jpeg")] },
    { type: "custom_message", customType: "note", display: true, content: [image("D")] },
    { role: "toolResult", toolCallId: "r", toolName: "bash", content: [], details: { preview: image("E") }, isError: false },
  );
  const original = structuredClone(branch);
  const session = sessionOf(branch);

  const history = await bridge(commands, "gripi_history", {}, session);
  assert.deepEqual(history.entries[0].message.content.slice(1), [image("-"), image("-", "image/svg+xml"), image(""), image("-", "image/jpeg")]);
  assert.deepEqual(history.entries[1].content, [image("-")]);
  assert.deepEqual(history.entries[2].message.details, { preview: image("-") });
  assert.deepEqual(branch, original);

  const imageAt = (entryId, index) => bridge(commands, "gripi_history_image", { entryId, index }, session);
  assert.deepEqual(await imageAt("e0", 0), { ok: true, data: "A", mimeType: "image/png" });
  assert.deepEqual(await imageAt("e0", 1), { ok: true, data: "C", mimeType: "image/jpeg" });
  assert.deepEqual(await imageAt("e1", 0), { ok: true, data: "D", mimeType: "image/png" });
  assert.deepEqual(await imageAt("e0", 2), { ok: false, error: "Image not found" });
  assert.deepEqual(await imageAt("e2", 0), { ok: false, error: "Image not found" });
  assert.deepEqual(await imageAt("missing", 0), { ok: false, error: "Image not found" });
});

test("history image refuses images over 48 MiB", async () => {
  const commands = await loadTreeExtension();
  const branch = branchOf({ role: "user", content: [{ type: "image", data: "A".repeat(48 * MiB + 4), mimeType: "image/png" }] });

  assert.deepEqual(await bridge(commands, "gripi_history_image", { entryId: "e0", index: 0 }, sessionOf(branch)), { ok: false, error: "Image is too large" });
});

test("history keeps its reply small enough for Pi's output", async () => {
  const commands = await loadTreeExtension();
  const text = (size) => ({ role: "assistant", content: [{ type: "text", text: "x".repeat(size) }], stopReason: "stop" });
  const many = { role: "assistant", content: Array.from({ length: 6_000 }, () => ({ type: "text", text: "y".repeat(2_000) })), stopReason: "stop" };
  const branch = branchOf(text(10), ...Array.from({ length: 18 }, () => text(900 * 1024)), text(2 * MiB), many);
  const original = structuredClone(branch);

  const history = await bridge(commands, "gripi_history", {}, sessionOf(branch));
  // The newest entries that fit come back, so the oldest are left out.
  const ids = history.entries.map((entry) => Number(entry.id.slice(1)));
  assert.ok(ids[0] > 0);
  assert.deepEqual(ids, Array.from({ length: ids.length }, (_, index) => ids[0] + index));
  assert.equal(ids.at(-1), 20);
  assert.ok(JSON.stringify(history.entries).length <= 16 * MiB);
  assert.equal(history.entries.at(-2).message.content[0].text, "Message too large to show (2.0MB)");
  // An entry that is still too large keeps only its short strings.
  const cut = history.entries.at(-1).message;
  assert.equal(cut.role, "assistant");
  assert.match(cut.content[0].text, /^Message too large to show \(11\.\dMB\)$/);
  assert.deepEqual(branch, original);
});

async function loadTreeExtension(piModule = piIndex) {
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    moduleCache: piModule === piIndex,
    alias: { "@earendil-works/pi-coding-agent": piModule },
  });
  const loadExtension = await jiti.import(extensionPath, { default: true });
  const commands = new Map();
  const tools = new Map();
  loadExtension({ registerCommand(name, command) { commands.set(name, command); }, registerTool(tool) { tools.set(tool.name, tool); }, on() {}, setLabel() {} });
  return Object.assign(commands, { tools });
}

// Runs a bridge command as Gripi sends it and returns the extension's reply.
async function bridge(commands, name, payload, sessionManager, context) {
  let reply;
  await commands.get(name).handler(`abc ${Buffer.from(JSON.stringify(payload)).toString("base64url")}`, {
    sessionManager,
    ...context,
    ui: { setStatus(_key, value) { reply = value; } },
  });
  return JSON.parse(reply);
}

function sessionOf(branch) {
  return {
    getBranch: () => branch,
    getLeafId: () => branch.at(-1)?.id ?? null,
    getEntry: (id) => branch.find((entry) => entry.id === id),
  };
}

// Messages, or whole entries that have a type, become a chain of entries e0, e1, ….
function branchOf(...items) {
  return items.map((item, index) => ({
    type: "message",
    id: `e${index}`,
    parentId: index ? `e${index - 1}` : null,
    timestamp: "2026-11-23T10:00:00.000Z",
    ...(item.type ? item : { message: item }),
  }));
}
