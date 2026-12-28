import assert from "node:assert/strict";
import { test } from "node:test";

import { SudoPromptController } from "../public/assets/sudo_prompt_controller.js";
import { FakeElement, FakeEventTarget } from "./helpers/fake_dom.mjs";

const NOW = Date.parse("2026-10-28T12:00:00Z");

function request(id, secondsLeft = 120) {
  return { id, session: "/sessions/a.jsonl", display: `apt install ${id}`, cwd: "/srv/app", expires_at: new Date(NOW + secondsLeft * 1000).toISOString() };
}

function reply(status, body = {}) {
  return { ok: status === 200, status, json: async () => body };
}

function promptFixture({ replies = [], storage = new Map() } = {}) {
  const form = new FakeElement("form");
  const prompt = new FakeElement("section");
  prompt.hidden = true;
  const parts = Object.fromEntries(["expiry", "command", "cwd", "worker-term", "worker", "password-field", "password", "remember-field", "remember", "remembered", "error", "run", "cancel", "hint"].map((name) => [name, new FakeElement("span", [`[data-sudo-${name}]`])]));
  prompt.append(...Object.values(parts));
  const window = new FakeEventTarget();
  window.localStorage = {
    getItem: (name) => storage.get(name) ?? null,
    setItem: (name, value) => storage.set(name, value),
    removeItem: (name) => storage.delete(name)
  };
  const sent = [];
  window.fetch = async (url, options) => {
    sent.push({ url, body: options.body.toString() });
    return replies.shift() || reply(200, { ok: true });
  };
  const controller = new SudoPromptController(window, { canFocus: () => true });
  controller.bind(prompt, form);
  const fire = (element, type, event = {}) => element.listeners.get(type).forEach((listener) => listener(event));
  const key = (name, target = parts.password) => {
    const event = { key: name, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    fire(prompt, "keydown", event);
    return event;
  };
  return { controller, form, prompt, window, sent, fire, key, ...parts };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("the oldest pending request takes the editor's place and keeps what is typed while it stays pending", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: NOW });
  const { controller, window, form, prompt, command, cwd, expiry, password, fire } = promptFixture();

  controller.update([request("first"), request("second", 150)]);
  assert.equal(prompt.hidden, false);
  assert.equal(form.hasAttribute("data-sudo"), true);
  assert.equal(command.textContent, "apt install first");
  assert.equal(cwd.textContent, "/srv/app");
  assert.equal(expiry.textContent, "expires in 2:00");
  assert.equal(password.focused, true);
  t.mock.timers.tick(61_000);
  assert.equal(expiry.textContent, "expires in 0:59");

  password.value = "typed";
  controller.update([request("first"), request("second", 150)]);
  assert.equal(password.value, "typed");

  // Answered in another tab.
  controller.update([request("second", 150)]);
  assert.equal(command.textContent, "apt install second");
  assert.equal(password.value, "");

  password.value = "typed";
  controller.update([]);
  assert.equal(prompt.hidden, true);
  assert.equal(form.hasAttribute("data-sudo"), false);
  assert.equal(password.value, "");
  // The rest of the password could follow, which the editor must not take.
  assert.equal(controller.dismissed, true);
  fire(window, "pointerdown");
  assert.equal(controller.dismissed, false);
});

test("a request of a session on a worker says that the command runs there, with the password of the worker's user", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const { controller, worker, "worker-term": workerTerm } = promptFixture();

  controller.update([{ ...request("first"), worker: "beelink", user: "gripi" }]);
  assert.equal(workerTerm.hidden, false);
  assert.equal(worker.hidden, false);
  assert.equal(worker.textContent, "worker beelink, as root with gripi's password");

  controller.update([request("second")]);
  assert.equal(workerTerm.hidden, true);
  assert.equal(worker.hidden, true);
});

test("Enter sends the password as a form and clears the field at once, and a refused password keeps the request", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const { controller, prompt, error, password, sent, key } = promptFixture({ replies: [reply(400, { error: "Enter the password on one line." })] });
  controller.update([request("first")]);

  assert.equal(key("Enter").defaultPrevented, true);
  await flush();
  assert.deepEqual(sent, [{ url: "/sudo/answer", body: "id=first&password=" }]);
  assert.equal(error.textContent, "Enter the password on one line.");
  assert.equal(error.hidden, false);
  assert.equal(prompt.hidden, false);

  password.value = "s3cret &=";
  key("Enter");
  assert.equal(password.value, "");
  await flush();
  assert.equal(sent[1].body, "id=first&password=s3cret+%26%3D");
  assert.equal(prompt.hidden, true);
  assert.equal(controller.dismissed, false);

  // A poll from before the answer still lists it.
  controller.update([request("first")]);
  assert.equal(prompt.hidden, true);
});

test("a request that sudo asks again after a wrong password says so and takes the focus", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const { controller, error, password } = promptFixture();

  controller.update([request("first")]);
  assert.equal(error.hidden, true);
  controller.update([]);
  password.focused = false;

  controller.update([{ ...request("again"), again: true }]);
  assert.equal(error.textContent, "Wrong password. Try again.");
  assert.equal(error.hidden, false);
  assert.equal(password.focused, true);

  controller.update([{ ...request("again"), again: true }, request("next")]);
  assert.equal(error.hidden, false);
  controller.update([request("next")]);
  assert.equal(error.hidden, true);
});

test("the user may ask Gripi to remember the password, which a remembered password needs no field for", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const parts = promptFixture({ replies: [reply(200, { ok: true }), reply(200, { ok: true }), reply(400, { error: "Enter the password on one line." })] });
  const { controller, password, remember, run, sent, key, fire } = parts;
  const field = parts["password-field"];
  const rememberField = parts["remember-field"];
  controller.update([request("first")]);
  assert.equal(rememberField.hidden, false);
  assert.equal(parts.remembered.hidden, true);

  password.value = "secret";
  remember.checked = true;
  key("Enter", remember);
  await flush();
  assert.equal(sent[0].body, "id=first&password=secret&auto_run=1");

  controller.update([{ ...request("second"), remembered: true }]);
  assert.equal(field.hidden, true);
  assert.equal(rememberField.hidden, true);
  assert.equal(parts.remembered.hidden, false);
  assert.equal(remember.checked, false);
  // Enter on the focused button runs it.
  assert.equal(run.focused, true);
  fire(run, "click");
  await flush();
  assert.equal(sent[1].body, "id=second&password=");

  // Gripi forgot the password while the prompt showed.
  controller.update([{ ...request("third"), remembered: true }]);
  controller.update([request("third")]);
  assert.equal(field.hidden, false);
  assert.equal(parts.remembered.hidden, true);
  controller.update([{ ...request("third"), remembered: true }]);
  fire(run, "click");
  await flush();
  assert.equal(field.hidden, false);
  assert.equal(parts.error.textContent, "Enter the password on one line.");
});

test("the browser keeps the user's last choice to remember the password", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const storage = new Map([["gripi:sudo-remember-password", "true"]]);
  const { controller, remember, fire } = promptFixture({ storage });
  controller.update([request("first")]);
  assert.equal(remember.checked, false);
  remember.checked = true;
  fire(remember, "change");

  const next = promptFixture({ storage });
  next.controller.update([request("second")]);
  next.password.value = "secret";
  next.key("Enter");
  await flush();
  assert.equal(next.sent[0].body, "id=second&password=secret&auto_run=1");

  next.controller.update([request("third")]);
  next.remember.checked = false;
  next.fire(next.remember, "change");

  const last = promptFixture({ storage });
  last.remember.checked = true;
  last.controller.update([request("fourth")]);
  assert.equal(last.remember.checked, false);
});

test("the countdown follows the gateway deadline and never submits a command", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const { controller, expiry, cancel, run, key, sent } = promptFixture();
  const pending = { ...request("first"), remembered: true, run_at: new Date(NOW + 7500).toISOString() };
  controller.update([pending]);
  assert.equal(expiry.textContent, "runs as root in 8s");
  assert.equal(cancel.textContent, "deny");
  assert.equal(cancel.focused, true);
  assert.equal(run.textContent, "run now");
  t.mock.timers.tick(5000);
  controller.update([{ ...pending }]);
  assert.equal(expiry.textContent, "runs as root in 3s");
  t.mock.timers.tick(3000);
  assert.equal(expiry.textContent, "deadline reached");
  assert.deepEqual(sent, []);
  controller.update([request("first")]);
  assert.equal(expiry.textContent, "expires in 1:52");
  assert.equal(run.textContent, "run as root");
  controller.update([{ ...pending, id: "second" }]);
  assert.equal(key("Escape", cancel).defaultPrevented, true);
  await flush();
  assert.deepEqual(sent, [{ url: "/sudo/cancel", body: "id=second" }]);
});

test("a slow device clock or stale poll cannot add time to a countdown", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: NOW });
  const { controller, expiry, key } = promptFixture({ replies: [reply(409)] });
  const pending = { ...request("first"), remembered: true, server_now: new Date(NOW + 8000).toISOString(), run_at: new Date(NOW + 18000).toISOString() };
  controller.update([pending]);
  assert.equal(expiry.textContent, "runs as root in 10s");
  t.mock.timers.tick(5000);
  controller.update([pending]);
  assert.equal(expiry.textContent, "runs as root in 5s");
  key("Escape");
  await flush();
  assert.equal(key("Escape").defaultPrevented, false);
});

test("Escape cancels, and a request that is gone says so before the next one shows", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: NOW });
  const gone = "The sudo request is no longer waiting for an answer.";
  const { controller, prompt, command, error, password, sent, key, cancel } = promptFixture({ replies: [reply(409, { error: gone })] });
  controller.update([request("first"), request("second", 150)]);

  password.value = "half";
  assert.equal(key("Escape", cancel).defaultPrevented, true);
  assert.equal(password.value, "");
  await flush();
  assert.deepEqual(sent, [{ url: "/sudo/cancel", body: "id=first" }]);
  assert.equal(error.textContent, gone);
  controller.update([request("second", 150)]);
  assert.equal(command.textContent, "apt install first");

  t.mock.timers.tick(3000);
  assert.equal(command.textContent, "apt install second");
  assert.equal(error.hidden, true);
  assert.equal(prompt.hidden, false);
});

test("expiry, leaving the page and switching sessions clear the password", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: NOW });
  const { controller, window, prompt, password, fire } = promptFixture();
  controller.update([request("first", 5)]);

  password.value = "typed";
  fire(window, "pagehide");
  assert.equal(password.value, "");
  password.value = "typed";
  fire(window, "pageshow");
  assert.equal(password.value, "");

  password.value = "typed";
  t.mock.timers.tick(5000);
  assert.equal(prompt.hidden, true);
  assert.equal(password.value, "");
  controller.update([request("first", 5)]);
  assert.equal(prompt.hidden, true);

  controller.update([request("second")]);
  password.value = "typed";
  controller.reset();
  assert.equal(password.value, "");
  assert.equal(controller.shown, false);
});
