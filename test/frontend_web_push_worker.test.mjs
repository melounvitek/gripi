import assert from "node:assert/strict";
import { test } from "node:test";

import "../public/assets/notification_preview.js";
import "../public/assets/web_push_worker.js";

// A page answers the worker's question with the session that it shows, or not at all, as one from before Gripi asked.
function page(shows, focused = true) {
  return {
    focused,
    postMessage(message, [port]) {
      assert.deepEqual(message, { type: "gripi-shown-session" });
      if (shows !== undefined) port.postMessage(shows);
    }
  };
}

test("completed-reply pushes are suppressed only for the focused target session", async () => {
  const shown = [];
  const worker = fakeWorker(shown, [page("/sessions/current.jsonl"), page("/sessions/background.jsonl", false)]);

  const suppressed = await globalThis.gripiDisplayPushNotification({
    type: "gripi-notification",
    title: "Current",
    body: "Done",
    url: "/?session=%2Fsessions%2Fcurrent.jsonl"
  }, worker);
  const displayed = await globalThis.gripiDisplayPushNotification({
    type: "gripi-notification",
    title: "Background",
    body: "**Finished** `work`",
    tag: "reply:background",
    url: "/?session=%2Fsessions%2Fbackground.jsonl"
  }, worker);

  assert.equal(suppressed, false);
  assert.equal(displayed, true);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0], ["Background", {
    body: "Finished work",
    tag: "reply:background",
    renotify: false,
    icon: "/app-icon.svg",
    badge: "/assets/notification-badge.png",
    data: { url: "/?session=%2Fsessions%2Fbackground.jsonl" }
  }]);
});

test("a plain push shows its body as it is, such as the command of a sudo request", async () => {
  const shown = [];
  await globalThis.gripiDisplayPushNotification({
    type: "gripi-notification",
    title: "Server setup",
    body: "sudo: find /srv -name \"*secret*\" -exec echo `id` <b> {} +",
    plain: true,
    url: "/?session=%2Fsessions%2Fsetup.jsonl"
  }, fakeWorker(shown, []));

  assert.equal(shown[0][1].body, "sudo: find /srv -name \"*secret*\" -exec echo `id` <b> {} +");
});

test("only auto-run pushes offer Deny, with tap to open when actions aren't supported", async () => {
  const shown = [];
  const worker = fakeWorker(shown, []);
  worker.Notification = { maxActions: 1 };
  const data = { type: "gripi-notification", plain: true, url: "/?session=s", body: "sudo auto-run: true", tag: `gripi-sudo-auto:${"a".repeat(32)}` };
  await globalThis.gripiDisplayPushNotification(data, worker);
  assert.deepEqual(shown[0][1].actions, [{ action: "deny", title: "Deny" }]);
  assert.deepEqual(shown[0][1].data, { url: data.url });
  await globalThis.gripiDisplayPushNotification({ ...data, tag: "gripi-sudo:manual" }, worker);
  assert.equal(shown[1][1].actions, undefined);
  worker.Notification.maxActions = 0;
  await globalThis.gripiDisplayPushNotification(data, worker);
  assert.equal(shown[2][1].actions, undefined);
  assert.deepEqual(shown[2][1].data, { url: data.url });
});

test("Deny posts only the notification tag to the gateway and reports only confirmed denials", async () => {
  const shown = [];
  const worker = fakeWorker(shown, []);
  const notification = { tag: `gripi-sudo-auto:${"a".repeat(32)}`, title: "Server", body: "sudo auto-run: true", data: { url: "/?session=s" } };
  const sent = [];
  const replies = [Response.json({ ok: true }), Response.json({}, { status: 409 }), new Response("login"), null];
  worker.fetch = async (url, options) => {
    sent.push([url, options.method, options.redirect, options.body.toString()]);
    const response = replies.shift();
    if (!response) throw new Error("offline");
    return response;
  };
  for (const result of ["Denied", "No longer pending", "Denial not confirmed", "Denial not confirmed"]) {
    await globalThis.gripiDenySudo(notification, worker);
    assert.deepEqual(sent.at(-1), ["/sudo/cancel", "POST", "error", `id=${encodeURIComponent(notification.tag)}`]);
    const outcome = shown.at(-1)[1];
    assert.ok(outcome.body.startsWith(result));
    assert.equal(outcome.actions, undefined);
    assert.deepEqual(outcome.data, notification.data);
  }
});

test("the gateway's name, which its service worker knows, leads each notification's title", async () => {
  const shown = [];
  const worker = { ...fakeWorker(shown, []), gripiInstanceName: "office" };

  await globalThis.gripiDisplayPushNotification({ type: "gripi-notification", title: "Fix tests", body: "Done", url: "/" }, worker);
  await globalThis.gripiDisplayPushNotification({ type: "gripi-notification-test" }, worker);

  assert.deepEqual(shown.map(([title]) => title), ["[office] Fix tests", "[office] Gripi"]);
});

test("test pushes remain visible while the notification page is focused", async () => {
  const shown = [];
  const worker = fakeWorker(shown, [page("")]);

  const displayed = await globalThis.gripiDisplayPushNotification({
    type: "gripi-notification-test",
    title: "Gripi test",
    body: "Notifications work.",
    url: "/notification-test"
  }, worker);

  assert.equal(displayed, true);
  assert.equal(shown.length, 1);
});

test("a push that names its session, whose URL doesn't, is suppressed for the page in front, which says what it shows", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hermes = { type: "gripi-notification", title: "Hermes", body: "Approve on laptop", plain: true, url: "/hermes", session: "hermes:abc" };
  const shown = [];

  assert.equal(await globalThis.gripiDisplayPushNotification(hermes, fakeWorker(shown, [page("hermes:abc")])), false);
  assert.equal(await globalThis.gripiDisplayPushNotification(hermes, fakeWorker(shown, [page("hermes:abc", false), page("/sessions/other.jsonl")])), true);
  const silent = globalThis.gripiDisplayPushNotification(hermes, fakeWorker(shown, [page()]));
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.equal(await silent, true);
  assert.equal(shown.length, 2);
});

function fakeWorker(shown, clientList) {
  return {
    location: { origin: "https://gripi.test" },
    clients: {
      async matchAll(options) {
        assert.deepEqual(options, { type: "window", includeUncontrolled: true });
        return clientList;
      }
    },
    registration: {
      async showNotification(...notification) {
        shown.push(notification);
      }
    }
  };
}
