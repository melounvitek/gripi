const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { getDesktopUpdateState, resolveDesktopInstallerPath, updateDesktop } = require("./desktop_update");

const ORIGIN = "https://gripi.example.test";
const COMMIT = "a".repeat(40);

function sameOrigin(candidateUrl, allowedOrigin) {
  try {
    return new URL(candidateUrl).origin === allowedOrigin;
  } catch (_error) {
    return false;
  }
}

function fixture(overrides = {}) {
  const sent = [];
  const dialogs = [];
  const spawns = [];
  const lifecycleCalls = [];
  const sender = {
    id: 1,
    getURL: () => `${ORIGIN}/sessions/home`,
    isDestroyed: () => false,
    send: (channel, payload) => sent.push({ channel, payload })
  };
  const event = { sender, senderFrame: { url: `${ORIGIN}/sessions/home` } };
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const context = {
    app: {
      isPackaged: true,
      relaunch: () => lifecycleCalls.push("relaunch"),
      quit: () => lifecycleCalls.push("quit")
    },
    appCommit: COMMIT,
    dialog: {
      showMessageBox: async (_window, options) => {
        dialogs.push(options);
        return { response: 1 };
      }
    },
    gatewayWebContents: new Map([[1, { allowedOrigin: ORIGIN, gatewayId: "home" }]]),
    config: { gateways: [{ id: "home", name: "Home gateway", url: `${ORIGIN}/` }] },
    mainWindow: {},
    sameOrigin,
    installerPath: "/resources/bin/install",
    desktopUpdateState: { running: false },
    platform: "linux",
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      process.nextTick(() => {
        child.stdout.emit("data", Buffer.from("Building Gripi\n"));
        child.stderr.emit("data", Buffer.from("Installer warning\n"));
        child.emit("close", 0, null);
      });
      return child;
    },
    ...overrides
  };
  return { event, context, sent, dialogs, spawns, lifecycleCalls, child };
}

test("resolves the installer outside the asar in packaged apps", () => {
  assert.equal(resolveDesktopInstallerPath({
    packaged: true,
    resourcesPath: "/opt/Gripi/resources"
  }), "/opt/Gripi/resources/bin/install");
});

test("rejects unregistered, cross-origin, and missing-frame senders without confirming or spawning", async () => {
  const cases = [
    (event) => { event.sender.id = 99; },
    (event) => { event.sender.getURL = () => "https://other.example.test/"; },
    (event) => { event.senderFrame.url = "https://other.example.test/"; },
    (event) => { delete event.senderFrame; }
  ];

  for (const change of cases) {
    const { event, context, dialogs, spawns } = fixture();
    change(event);
    const result = await updateDesktop(event, context);
    assert.equal(result.ok, false);
    assert.equal(dialogs.length, 0);
    assert.equal(spawns.length, 0);
  }
});

test("asks for native confirmation and runs only the fixed installer for macOS and Linux", async () => {
  for (const platform of ["darwin", "linux"]) {
    const { event, context, sent, dialogs, spawns, lifecycleCalls } = fixture({ platform });
    const result = await updateDesktop(event, context);

    assert.equal(result.ok, true);
    assert.equal(result.message, "Restart Gripi to finish");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /Home gateway/);
    assert.match(dialogs[0].detail, /current user/);
    assert.match(dialogs[0].detail, /without root/);
    assert.match(dialogs[0].detail, /downloads and builds/);
    assert.deepEqual(dialogs[0].buttons, ["Cancel", "Update"]);
    assert.equal(dialogs[0].defaultId, 0);
    assert.equal(dialogs[0].cancelId, 0);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].command, "bash");
    assert.deepEqual(spawns[0].args, ["/resources/bin/install", "desktop"]);
    assert.deepEqual(spawns[0].options.stdio, ["ignore", "pipe", "pipe"]);
    assert.ok(sent.some(({ payload }) => payload.output?.includes("Building Gripi")));
    assert.ok(sent.some(({ payload }) => payload.output?.includes("Installer warning")));
    assert.deepEqual(context.desktopUpdateState.latest, { ok: true, message: "Restart Gripi to finish" });
    assert.deepEqual(lifecycleCalls, []);
  }
});

test("does not run the installer when the native confirmation is cancelled", async () => {
  const { event, context, dialogs, spawns } = fixture();
  context.dialog.showMessageBox = async (_window, options) => {
    dialogs.push(options);
    return { response: 0 };
  };
  const result = await updateDesktop(event, context);
  assert.equal(result.ok, false);
  assert.equal(dialogs.length, 1);
  assert.equal(spawns.length, 0);
  assert.equal(context.desktopUpdateState.running, false);
});

test("reports installer failure and spawn errors", async () => {
  const failure = fixture();
  failure.context.spawn = (command, args, options) => {
    failure.spawns.push({ command, args, options });
    process.nextTick(() => {
      failure.child.stderr.emit("data", Buffer.from("build failed\n"));
      failure.child.emit("close", 2, null);
    });
    return failure.child;
  };
  const failed = await updateDesktop(failure.event, failure.context);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /exit 2/);
  assert.match(failed.output, /build failed/);
  assert.equal(failure.context.desktopUpdateState.running, false);

  const spawnError = fixture();
  spawnError.context.spawn = () => {
    process.nextTick(() => spawnError.child.emit("error", new Error("bash is missing")));
    return spawnError.child;
  };
  const spawned = await updateDesktop(spawnError.event, spawnError.context);
  assert.equal(spawned.ok, false);
  assert.match(spawned.message, /bash is missing/);
  assert.equal(spawnError.context.desktopUpdateState.running, false);
});

test("allows only one installer across gateway pages and releases the guard afterward", async () => {
  const first = fixture();
  const state = first.context.desktopUpdateState;
  first.context.spawn = (command, args, options) => {
    first.spawns.push({ command, args, options });
    return first.child;
  };
  const pending = updateDesktop(first.event, first.context);
  assert.equal(state.running, true);

  const second = fixture({ desktopUpdateState: state });
  const concurrent = await updateDesktop(second.event, second.context);
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.message, /already running/);
  assert.equal(second.dialogs.length, 0);
  assert.equal(second.spawns.length, 0);

  await new Promise((resolve) => setImmediate(resolve));
  first.child.emit("close", 0, null);
  assert.equal((await pending).ok, true);
  assert.equal(state.running, false);

  const third = fixture({ desktopUpdateState: state });
  assert.equal((await updateDesktop(third.event, third.context)).ok, true);
});

test("restores the latest state only for a registered same-origin sender", () => {
  const { event, context } = fixture();
  const latest = { ok: true, message: "Restart Gripi to finish" };
  context.desktopUpdateState.latest = latest;
  context.desktopUpdateState.latestGateway = JSON.stringify(["home", ORIGIN]);
  assert.deepEqual(getDesktopUpdateState(event, context), latest);

  event.sender.getURL = () => "https://other.example.test/";
  assert.equal(getDesktopUpdateState(event, context), null);
  event.sender.getURL = () => `${ORIGIN}/sessions/home`;
  context.gatewayWebContents.delete(event.sender.id);
  assert.equal(getDesktopUpdateState(event, context), null);
});

test("does not deliver progress after sender navigation or deregistration", async () => {
  for (const mode of ["origin", "registration"]) {
    const { event, context, sent, child } = fixture();
    context.spawn = () => child;
    const pending = updateDesktop(event, context);
    await new Promise((resolve) => setImmediate(resolve));
    const delivered = sent.length;

    if (mode === "origin") event.sender.getURL = () => "https://other.example.test/";
    else context.gatewayWebContents.delete(event.sender.id);
    child.stdout.emit("data", Buffer.from("after navigation"));
    child.emit("close", 0, null);

    assert.equal((await pending).ok, true);
    assert.equal(sent.length, delivered);
  }
});

test("scopes the latest state to the initiating gateway", async () => {
  const first = fixture();
  await updateDesktop(first.event, first.context);
  const second = fixture({ desktopUpdateState: first.context.desktopUpdateState });
  second.context.gatewayWebContents.set(1, { allowedOrigin: "https://other.example.test", gatewayId: "other" });
  second.event.sender.getURL = () => "https://other.example.test/";
  second.event.senderFrame.url = "https://other.example.test/";

  assert.equal(getDesktopUpdateState(second.event, second.context), null);
  assert.deepEqual(getDesktopUpdateState(first.event, first.context), { ok: true, message: "Restart Gripi to finish" });
});

test("scopes the latest state when a gateway URL changes", async () => {
  const first = fixture();
  await updateDesktop(first.event, first.context);
  const replacement = fixture({ desktopUpdateState: first.context.desktopUpdateState });
  replacement.context.gatewayWebContents.set(1, { allowedOrigin: "https://replacement.example.test", gatewayId: "home" });
  replacement.event.sender.getURL = () => "https://replacement.example.test/";
  replacement.event.senderFrame.url = "https://replacement.example.test/";

  assert.equal(getDesktopUpdateState(replacement.event, replacement.context), null);
});

test("delivers progress after reload during installation", async () => {
  const { event, context, sent, child } = fixture();
  context.spawn = () => child;
  const pending = updateDesktop(event, context);
  await new Promise((resolve) => setImmediate(resolve));
  const delivered = sent.length;

  event.senderFrame = null;
  child.stdout.emit("data", Buffer.from("after reload"));
  child.emit("close", 0, null);

  assert.equal((await pending).ok, true);
  assert.ok(sent.length > delivered);
  assert.ok(sent.some(({ payload }) => payload.output?.includes("after reload")));
});

test("rejects development, unknown-commit, and unsupported-platform updates before confirmation", async () => {
  const cases = [
    { app: { isPackaged: false } },
    { appCommit: null },
    { platform: "win32" }
  ];

  for (const overrides of cases) {
    const { event, context, dialogs, spawns } = fixture(overrides);
    const result = await updateDesktop(event, context);
    assert.equal(result.ok, false);
    assert.equal(dialogs.length, 0);
    assert.equal(spawns.length, 0);
  }
});
