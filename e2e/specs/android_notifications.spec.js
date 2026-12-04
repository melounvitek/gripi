import { expect, test } from "@playwright/test";

const subscription = { endpoint: "https://ntfy.test/upFirst", keys: { p256dh: "p256dh-first", auth: "auth-first" } };

// Android's WebView has neither Notification nor PushManager. The Android app subscribes through UnifiedPush instead and
// answers the page through window.gripiAndroid. Here the fake app answers with `answers`, by request type, which a test
// may change, and `steps` records the app's requests and the page's subscription requests to the gateway in order.
async function fakeAndroidApp(page, answers) {
  const steps = [];
  await page.exposeFunction("fakeAndroidAppAnswer", (request) => {
    steps.push(request.vapidKey ? `${request.type} ${request.vapidKey}` : request.type);
    return answers[request.type];
  });
  await page.route("**/web-push/subscription", async (route) => {
    steps.push(`${route.request().method()} ${route.request().postDataJSON().endpoint}`);
    await route.fulfill({ status: 204 });
  });
  await page.addInitScript(() => {
    delete window.Notification;
    delete window.PushManager;
    const listeners = [];
    window.fakeAndroidAppSend = (message) => listeners.forEach((listener) => listener({ data: JSON.stringify(message) }));
    window.gripiAndroid = {
      async postMessage(data) {
        const request = JSON.parse(data);
        const answer = await window.fakeAndroidAppAnswer(request);
        if (answer) window.fakeAndroidAppSend({ id: request.id, ...answer });
      },
      addEventListener(type, listener) {
        if (type === "message") listeners.push(listener);
      }
    };
  });
  return steps;
}

const bell = (page) => page.getByRole("complementary", { name: "Sessions" }).getByRole("button", { name: /notifications/i });
const vapidKey = (page) => page.evaluate(() => fetch("/web-push/config").then((response) => response.json()).then((config) => config.public_key));
const changed = (page, subscription, previous) => page.evaluate((message) => window.fakeAndroidAppSend(message), {
  type: "push-subscription-changed", subscription, previous: previous && { endpoint: previous.endpoint }
});
const next = { endpoint: "https://ntfy.test/upNext", keys: { p256dh: "p256dh-next", auth: "auth-next" } };

test("the bell turns on through the Android app once the gateway stores its subscription", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription: null }, "push-enable": { subscription } });
  await page.goto("/");
  await expect(bell(page)).toHaveAccessibleName("Enable notifications");
  let storeSubscription;
  await page.route("**/web-push/subscription", async (route) => {
    await new Promise((resolve) => { storeSubscription = resolve; });
    await route.fallback();
  });
  const stored = page.waitForRequest((request) => request.url().endsWith("/web-push/subscription") && request.method() === "PUT");

  await bell(page).click();

  expect((await stored).postDataJSON()).toEqual(subscription);
  await expect.poll(() => storeSubscription).toBeDefined();
  await expect(bell(page)).toHaveAccessibleName("Enable notifications");
  storeSubscription();
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  expect(steps).toEqual(["push-subscription", `push-enable ${await vapidKey(page)}`, `PUT ${subscription.endpoint}`]);
});

test("each page load stores the Android app's subscription, unless the bell was turned off", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription } });
  await page.goto("/");
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  expect(steps).toEqual(["push-subscription", `PUT ${subscription.endpoint}`]);

  steps.length = 0;
  await page.evaluate(() => localStorage.setItem("gripi:notifications-disabled", "true"));
  await page.reload();
  await expect.poll(() => steps).toEqual(["push-subscription"]);
  await expect(bell(page)).toHaveAccessibleName("Notifications off — click to enable");
});

for (const [error, name, color] of [
  ["blocked", "Notifications blocked — click for setup help", "rgb(204, 102, 102)"],
  ["no-distributor", "Enable notifications", "rgb(128, 128, 128)"],
]) {
  test(`the bell shows the Android app's ${error} answer and asks the app again on the next click`, async ({ page }) => {
    const answers = { "push-subscription": { error }, "push-enable": { error } };
    const steps = await fakeAndroidApp(page, answers);
    await page.goto("/");
    await expect(bell(page)).toHaveAccessibleName(name);
    await expect(bell(page)).toHaveCSS("color", color);
    const key = await vapidKey(page);

    await bell(page).click();
    await expect.poll(() => steps).toEqual(["push-subscription", `push-enable ${key}`]);
    await expect(bell(page)).toHaveAccessibleName(name);

    answers["push-enable"] = { subscription };
    await bell(page).click();
    await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
    expect(steps).toEqual(["push-subscription", `push-enable ${key}`, `push-enable ${key}`, `PUT ${subscription.endpoint}`]);
  });
}

for (const [failure, { answer, refused = false, silent = false }] of Object.entries({
  "the Android app fails": { answer: { error: "failed" } },
  "the gateway refuses the subscription": { answer: { subscription }, refused: true },
  "the Android app doesn't answer in a minute": { silent: true },
})) {
  test(`the bell opens the notification test when ${failure}`, async ({ page }) => {
    const steps = await fakeAndroidApp(page, { "push-subscription": { subscription: null }, "push-enable": answer });
    if (refused) await page.route("**/web-push/subscription", (route) => route.fulfill({ status: 500 }));
    if (silent) await page.clock.install();
    await page.goto("/");
    await expect(bell(page)).toHaveAccessibleName("Enable notifications");

    await bell(page).click();
    if (silent) {
      await expect.poll(() => steps).toEqual(["push-subscription", `push-enable ${await vapidKey(page)}`]);
      await page.clock.fastForward("01:00");
    }

    await expect(page).toHaveURL(/\/notification-test$/);
  });
}

test("the page stores the Android app's new subscriptions and deletes those it replaced or dropped", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription: null } });
  await page.goto("/");
  await expect.poll(() => steps).toEqual(["push-subscription"]);

  await changed(page, subscription, null);
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  await changed(page, next, subscription);
  await expect.poll(() => steps).toEqual(["push-subscription", `PUT ${subscription.endpoint}`, `PUT ${next.endpoint}`, `DELETE ${subscription.endpoint}`]);
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");

  await changed(page, null, next);
  await expect(bell(page)).toHaveAccessibleName("Enable notifications");
  await expect.poll(() => steps.slice(4)).toEqual([`DELETE ${next.endpoint}`]);
});

test("the bell turns off when the gateway refuses the Android app's new subscription", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription } });
  await page.goto("/");
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  await page.route("**/web-push/subscription", (route) => route.request().method() === "PUT" ? route.fulfill({ status: 500 }) : route.fallback());

  await changed(page, next, subscription);

  await expect(bell(page)).toHaveAccessibleName("Enable notifications");
  await expect.poll(() => steps).toEqual(["push-subscription", `PUT ${subscription.endpoint}`, `DELETE ${subscription.endpoint}`]);
});

test("clicking the bell while the gateway stores the Android app's new subscription turns notifications off", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription }, "push-disable": { ok: true } });
  await page.goto("/");
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  let storeNext;
  await page.route("**/web-push/subscription", async (route) => {
    if (route.request().method() === "PUT") await new Promise((resolve) => { storeNext = resolve; });
    await route.fallback();
  });

  await changed(page, next, subscription);
  await expect.poll(() => storeNext).toBeDefined();
  await bell(page).click();
  storeNext();

  await expect(bell(page)).toHaveAccessibleName("Notifications off — click to enable");
  await expect.poll(() => steps).toEqual([
    "push-subscription", `PUT ${subscription.endpoint}`, `PUT ${next.endpoint}`, `DELETE ${subscription.endpoint}`, `DELETE ${next.endpoint}`, "push-disable"
  ]);
});

test("the notification test enables Web Push through the Android app and sends a test", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription: null }, "push-enable": { subscription } });
  await page.route("**/web-push/test", (route) => route.fulfill({ status: 204 }));
  await page.goto("/notification-test");
  const status = page.locator("[data-status]");
  await expect(status).toHaveText("Web Push could not be enabled.");
  await expect(page.getByRole("button", { name: "Send test notification" })).toBeDisabled();

  await page.getByRole("button", { name: "Enable notifications" }).click();
  await expect(status).toHaveText("Web Push is enabled. You can close Gripi and send a test notification.");
  expect(steps).toEqual(["push-subscription", `push-enable ${await vapidKey(page)}`, `PUT ${subscription.endpoint}`]);

  const sent = page.waitForRequest((request) => request.url().endsWith("/web-push/test") && request.method() === "POST");
  await page.getByRole("button", { name: "Send test notification" }).click();
  await sent;
  await expect(status).toContainText("Test notification sent.");

  await changed(page, null, subscription);
  await expect(status).toHaveText("Web Push could not be enabled.");
  await expect(page.getByRole("button", { name: "Send test notification" })).toBeDisabled();
});

test("enabling again on the notification test replaces the Android app's earlier subscription on the gateway", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription }, "push-enable": { subscription: next } });
  await page.goto("/notification-test");
  const status = page.locator("[data-status]");
  await expect(status).toHaveText("Web Push is enabled. You can close Gripi and send a test notification.");
  const key = await vapidKey(page);

  await page.getByRole("button", { name: "Enable notifications" }).click();

  await expect.poll(() => steps).toEqual(["push-subscription", `PUT ${subscription.endpoint}`, `push-enable ${key}`, `PUT ${next.endpoint}`, `DELETE ${subscription.endpoint}`]);
  await expect(status).toHaveText("Web Push is enabled. You can close Gripi and send a test notification.");
});

test("the notification test explains notifications blocked for the Android app", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription: null }, "push-enable": { error: "blocked" } });
  await page.goto("/notification-test");
  const status = page.locator("[data-status]");
  await expect(status).toHaveText("Web Push could not be enabled.");

  await page.getByRole("button", { name: "Enable notifications" }).click();
  await expect.poll(() => steps).toEqual(["push-subscription", `push-enable ${await vapidKey(page)}`]);
  await expect(status).toHaveText("Notification permission is denied for this app/site. Re-enable it in system notification settings, then try again.");

  await changed(page, subscription, null);
  await expect(status).toHaveText("Web Push is enabled. You can close Gripi and send a test notification.");
  await expect(page.getByRole("button", { name: "Send test notification" })).toBeEnabled();
});

test("turning the bell off deletes the subscription on the gateway, then in the Android app", async ({ page }) => {
  const steps = await fakeAndroidApp(page, { "push-subscription": { subscription }, "push-disable": { ok: true } });
  await page.goto("/");
  await expect(bell(page)).toHaveAccessibleName("Notifications on — click to disable");
  steps.length = 0;

  await bell(page).click();

  await expect(bell(page)).toHaveAccessibleName("Notifications off — click to enable");
  await expect.poll(() => steps).toEqual([`DELETE ${subscription.endpoint}`, "push-disable"]);
  expect(await page.evaluate(() => localStorage.getItem("gripi:notifications-disabled"))).toBe("true");
});
