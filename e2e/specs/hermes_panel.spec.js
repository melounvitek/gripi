import { expect, test } from "@playwright/test";
import { hermes, prompts, replies, sessions } from "../support/contract.mjs";
import { message, selectSession } from "../support/ui.mjs";

// Each test talks in a new conversation, which every Hermes panel shows.
test.beforeEach(async ({ page }) => {
  expect((await page.request.post("/hermes/new")).ok()).toBe(true);
  await page.goto("/");
  await selectSession(page, sessions.marker);
});

function hermesButton(page) {
  return page.getByRole("button", { name: "Hermes", exact: true });
}

function right(box) {
  return Math.round(box.x + box.width);
}

function scrollbarStart(page) {
  return page.locator("#conversation-scroll").evaluate((scroll) => Math.round(scroll.getBoundingClientRect().right - (scroll.offsetWidth - scroll.clientWidth)));
}

function panel(page) {
  return page.frameLocator("#hermes-panel iframe");
}

// Pi replies in the session open on the page.
async function replyFromPi(page) {
  const reply = message(page, "assistant", replies.standard);
  const count = await reply.count();
  const session = await page.locator('.prompt-form input[name="session"]').inputValue();
  expect((await page.request.post("/prompt", { form: { session, message: prompts.standard } })).ok()).toBe(true);
  await expect(reply).toHaveCount(count + 1);
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "done");
}

async function askInPanel(page, prompt) {
  // Playwright sees the composer before the panel's page has loaded, while Enter would still only add a new line.
  await expect(page.locator("#hermes-panel")).not.toHaveClass(/is-loading/);
  const composer = panel(page).getByLabel("Message to Hermes");
  await composer.fill(prompt);
  await composer.press("Enter");
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}${prompt}`)).toBeVisible();
}

test("Hermes talks in a panel next to the session, which switching sessions and reloading leave alone", async ({ page }) => {
  // Hermes's conversations, saved or new, are not sessions in the sidebar.
  await expect(page.locator(".session-row").filter({ hasText: hermes.saved.title })).toHaveCount(0);
  await expect(page.locator("#hermes-panel")).toBeHidden();
  // The Hermes tab sits on the window's edge, and then on the panel's, beside the conversation's scrollbar.
  expect(right(await hermesButton(page).boundingBox())).toBe(await scrollbarStart(page));

  await hermesButton(page).click();
  await expect(hermesButton(page)).toHaveAttribute("aria-expanded", "true");
  await askInPanel(page, "Will it rain tomorrow?");
  expect(right(await hermesButton(page).boundingBox())).toBe(await scrollbarStart(page));
  expect(await scrollbarStart(page)).toBeGreaterThan((await page.locator("#hermes-panel").boundingBox()).x - 20);
  await panel(page).getByLabel("Message to Hermes").fill("A half-typed question");
  // On a wide screen, the session stays in full view next to the panel.
  const conversation = await page.locator("#conversation-scroll").boundingBox();
  const shown = await page.locator("#hermes-panel").boundingBox();
  expect(conversation.x + conversation.width).toBeLessThanOrEqual(shown.x);

  await selectSession(page, sessions.history);
  await expect(panel(page).getByLabel("Message to Hermes")).toHaveValue("A half-typed question");
  await expect(hermesButton(page)).toHaveAttribute("aria-expanded", "true");

  await page.reload();
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Will it rain tomorrow?`)).toBeVisible();

  await panel(page).getByRole("button", { name: "Close Hermes" }).click();
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await expect(hermesButton(page)).toHaveAttribute("aria-expanded", "false");
  // The focus goes back to the session, or the hidden panel would keep it, and with it count as looked at.
  await expect(page.getByLabel("Message to Pi")).toBeFocused();
});

// Drags the Hermes tab sideways by the given pixels, with the mouse.
async function dragHermesTab(page, by) {
  const { x, y, width, height } = await hermesButton(page).boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + by / 2, y + height / 2);
  await page.mouse.move(x + width / 2 + by, y + height / 2);
  await page.mouse.up();
}

test("dragging the Hermes tab resizes the open panel, which keeps its width after a reload", async ({ page }) => {
  const shown = page.locator("#hermes-panel");
  // Closed, the tab only opens the panel.
  await dragHermesTab(page, -150);
  await expect(shown).toBeHidden();

  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  const before = (await shown.boundingBox()).width;
  await dragHermesTab(page, -100);
  await expect.poll(async () => Math.round((await shown.boundingBox()).width)).toBe(Math.round(before + 100));
  // The drag leaves the panel open, with the tab on its edge and the session in full view next to it.
  await expect(shown).toBeVisible();
  expect(right(await hermesButton(page).boundingBox())).toBe(await scrollbarStart(page));
  const conversation = await page.locator("#conversation-scroll").boundingBox();
  expect(conversation.x + conversation.width).toBeLessThanOrEqual((await shown.boundingBox()).x);
  // The keyboard still closes and opens it after a drag.
  await hermesButton(page).press("Enter");
  await expect(shown).toBeHidden();
  await hermesButton(page).press("Enter");
  await expect(shown).toBeVisible();

  await page.reload();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  expect(Math.round((await shown.boundingBox()).width)).toBe(Math.round(before + 100));

  // A click still closes the panel.
  await hermesButton(page).click();
  await expect(shown).toBeHidden();
});

test("the panel grows as wide as leaves room for the sessions and the conversation, and wider with the sessions hidden", async ({ page }) => {
  const shown = page.locator("#hermes-panel");
  const conversationWidth = async () => (await page.locator("#conversation-scroll").boundingBox()).width;
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();

  await dragHermesTab(page, -1000);
  await expect.poll(async () => Math.round((await shown.boundingBox()).width)).toBe(1440 - 42 * 16);
  expect(Math.round(await conversationWidth())).toBe(20 * 16);

  await page.getByRole("button", { name: "Hide sessions" }).click();
  await dragHermesTab(page, -1000);
  await expect.poll(async () => Math.round((await shown.boundingBox()).width)).toBe(1440 - 20 * 16);
  expect(Math.round(await conversationWidth())).toBe(20 * 16);
});

test("the panel says Hermes is starting until its conversation shows", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await expect(page.locator("#hermes-panel").getByRole("status")).toHaveText("Starting Hermes…");

  release();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  await expect(page.locator("#hermes-panel").getByRole("status")).toBeHidden();
});

test("Ctrl+N in the panel says Hermes is starting there, while the session next to it stays usable", async ({ page }) => {
  await hermesButton(page).click();
  await askInPanel(page, "Plan my week");
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes/new", async (route) => {
    await held;
    await route.continue();
  });

  await panel(page).getByLabel("Message to Hermes").press("Control+n");
  await expect(panel(page).getByText("Starting Hermes…")).toBeVisible();
  await selectSession(page, sessions.history);

  release();
  await expect(message(panel(page), "user", "Plan my week")).toHaveCount(0);
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
});

test("a reply while the panel is closed marks the Hermes tab", async ({ page }) => {
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  await hermesButton(page).click();
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await expect(hermesButton(page)).toHaveAttribute("title", "Hermes · ctrl+h");

  // Another device asks the same conversation.
  const { session } = await (await page.request.get("/hermes/current")).json();
  expect((await page.request.post("/prompt", { form: { session, message: "Ping from the phone" } })).ok()).toBe(true);
  await expect(hermesButton(page)).toHaveAttribute("title", "Hermes replied · ctrl+h");

  await hermesButton(page).click();
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Ping from the phone`)).toBeVisible();
  await expect(hermesButton(page)).toHaveAttribute("title", "Hermes · ctrl+h");
});

test("Hermes starting leaves the cursor where you've put it meanwhile", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Go to or run" }).getByRole("combobox");
  await expect(search).toBeFocused();

  release();
  await expect(page.locator("#hermes-panel")).not.toHaveClass(/is-loading/);
  await page.waitForTimeout(500);
  await expect(search).toBeFocused();
});

test("Hermes starting takes the cursor though Pi replies meanwhile", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await replyFromPi(page);

  release();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
});

test("shown again, Hermes gives the cursor to the dialog it asks in", async ({ page }) => {
  await hermesButton(page).click();
  // Until the panel's page has loaded, Enter would only add a new line.
  await expect(page.locator("#hermes-panel")).not.toHaveClass(/is-loading/);
  const composer = panel(page).getByLabel("Message to Hermes");
  await composer.fill(hermes.permission.prompt);
  await composer.press("Enter");
  const allow = panel(page).getByRole("dialog", { name: hermes.permission.title }).getByRole("option", { name: hermes.permission.allow });
  await expect(allow).toBeFocused();

  await hermesButton(page).click();
  await expect(page.getByLabel("Message to Pi")).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(hermesButton(page)).toHaveText("approve");
  await page.screenshot({ path: test.info().outputPath("waiting-hermes.png") });
  await hermesButton(page).click();
  await expect(allow).toBeFocused();
  await allow.press("Enter");
  await expect(hermesButton(page)).toHaveText("");
});

test("typing hermes in Ctrl+K shows the panel, and hides it again from inside it", async ({ page }) => {
  // A session named after Hermes doesn't come first.
  await page.route("**/sessions/palette", async (route) => {
    const list = (await (await route.fetch()).json()).sessions;
    await route.fulfill({ json: { sessions: [{ ...list[0], path: "/elsewhere/notes.jsonl", name: "Notes on Hermes" }, ...list] } });
  });
  const palette = page.getByRole("dialog", { name: "Go to or run" });
  const run = async (name) => {
    await page.keyboard.press("Control+k");
    await palette.getByRole("combobox").fill("hermes");
    await expect(palette.getByRole("option").first()).toHaveAccessibleName(name);
    await page.keyboard.press("Enter");
  };
  // Hermes takes the cursor, also while it starts, and Tab goes on to its conversation, as it does in Gripi.
  await run("Show Hermes");
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel(page).locator("#conversation-scroll")).toBeFocused();

  await run("Hide Hermes");
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await expect(page.getByLabel("Message to Pi")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#conversation-scroll")).toBeFocused();

  await run("Show Hermes");
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
});

test("Ctrl+H shows Hermes, and hides it again from inside it", async ({ page }) => {
  await page.getByLabel("Message to Pi").click();
  await page.keyboard.press("Control+h");
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();

  await page.keyboard.press("Control+h");
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await expect(page.getByLabel("Message to Pi")).toBeFocused();
});

test("Tab goes on from each conversation to the other's composer, or to Hermes's call", async ({ page }) => {
  const stops = {
    hermes: panel(page).getByLabel("Message to Hermes"),
    hermesConversation: panel(page).locator("#conversation-scroll"),
    pi: page.getByLabel("Message to Pi"),
    piConversation: page.locator("#conversation-scroll")
  };
  const tabThrough = async (...names) => {
    for (const name of names) {
      await page.keyboard.press("Tab");
      await expect(stops[name]).toBeFocused();
    }
  };
  await hermesButton(page).click();
  await expect(stops.hermes).toBeFocused();
  await tabThrough("hermesConversation", "pi", "piConversation", "hermes");

  // In a call, its controls take the place of Hermes's composer and covered conversation.
  const call = panel(page).getByRole("group", { name: "Voice conversation with Hermes" });
  stops.mute = call.getByRole("button", { name: "mute", exact: true });
  stops.end = call.getByRole("button", { name: "end", exact: true });
  await panel(page).getByRole("button", { name: "Start a voice conversation" }).click();
  await expect(stops.end).toBeFocused();
  await tabThrough("pi", "piConversation", "mute", "end", "pi");
});

test("Ctrl+Shift+H starts and ends Hermes's voice call while the panel shows, and Ctrl+Shift+M mutes it", async ({ page }) => {
  const pi = page.getByLabel("Message to Pi");
  const call = panel(page).getByRole("group", { name: "Voice conversation with Hermes" });
  const state = panel(page).locator("[data-voice-call-view] [data-voice-call-state]");
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
  await page.keyboard.press("Control+h");
  // From the panel's page, the keys ask the page around it to hide the panel, which takes a moment.
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await page.keyboard.press("Control+Shift+h");
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
  await expect(call).toBeHidden();

  // Started from Pi's composer, the call leaves the cursor there, and Hermes's reply plays.
  await pi.click();
  await page.keyboard.press("Control+Shift+h");
  await expect(state).toHaveText("speaking");
  await expect(state).toHaveText("listening");
  await expect(pi).toBeFocused();
  await page.keyboard.press("Control+Shift+m");
  await expect(call.getByRole("button", { name: "unmute", exact: true })).toBeVisible();

  // Inside the panel, the keys work too.
  await call.getByRole("button", { name: "unmute", exact: true }).focus();
  await page.keyboard.press("Control+Shift+m");
  await expect(call.getByRole("button", { name: "mute", exact: true })).toBeVisible();
  await page.keyboard.press("Control+Shift+h");
  await expect(call).toBeHidden();
});

test("Tab while Hermes starts puts the cursor in it once it has", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await page.locator("#conversation-scroll").focus();
  await page.keyboard.press("Tab");

  release();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
});

test("Ctrl+Shift+H while Hermes starts starts the call once it has", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await page.getByLabel("Message to Pi").focus();
  await page.keyboard.press("Control+Shift+h");
  // There's no call to mute yet.
  await page.keyboard.press("Control+Shift+m");

  release();
  const call = panel(page).getByRole("group", { name: "Voice conversation with Hermes" });
  await expect(call.getByRole("button", { name: "mute", exact: true })).toBeVisible();
  await expect(page.getByLabel("Message to Pi")).toBeFocused();
});

test("Ctrl+Shift+H twice while Hermes starts leaves it without a call", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/hermes", async (route) => {
    await held;
    await route.continue();
  });
  await hermesButton(page).click();
  await page.getByLabel("Message to Pi").focus();
  await page.keyboard.press("Control+Shift+h");
  await page.keyboard.press("Control+Shift+h");

  release();
  await expect(page.locator("#hermes-panel")).not.toHaveClass(/is-loading/);
  await page.waitForTimeout(500);
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
});

test("Ctrl+H is left to the browser where there's no panel", async ({ page }) => {
  await page.goto("/hermes");
  const prevented = await page.evaluate(() => [false, true].map((repeat) => {
    const event = new KeyboardEvent("keydown", { key: "h", ctrlKey: true, repeat, bubbles: true, cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  }));
  expect(prevented).toEqual([false, false]);
});

test("a reply in the panel leaves what you type to Pi in Pi's composer", async ({ page }) => {
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  const composer = page.getByLabel("Message to Pi");
  await composer.click();

  const { session } = await (await page.request.get("/hermes/current")).json();
  expect((await page.request.post("/prompt", { form: { session, message: "Ping from the phone" } })).ok()).toBe(true);
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Ping from the phone`)).toBeVisible();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeEnabled();
  await page.keyboard.type("Still typing");
  await expect(composer).toHaveValue("Still typing");
});

// Records what the panel's page tells the gateway about reading and looking at its conversation, and the reply
// notifications that it shows itself.
async function watchPanel(page) {
  await page.addInitScript(() => {
    window.replyNotifications = [];
    localStorage.removeItem("gripi:notifications-disabled");
    window.gripiElectron = { showNotification: async (notification) => window.replyNotifications.push(notification) };
  });
  const watched = { reads: [], presence: [] };
  page.on("request", (request) => {
    if (request.url().endsWith("/sessions/mark_read")) {
      const form = new URLSearchParams(request.postData());
      watched.reads.push({ session: form.get("session"), count: Number(form.get("assistant_response_count")) });
    }
    if (request.url().endsWith("/web-push/presence") && request.frame() !== page.mainFrame()) watched.presence.push(request.postDataJSON());
  });
  watched.notified = () => page.frames().find((frame) => frame !== page.mainFrame()).evaluate(() => window.replyNotifications.map(({ url }) => url));
  watched.replyCount = async () => Number(await panel(page).locator("#live-output").getAttribute("data-assistant-response-count"));
  watched.readPast = (session, count) => watched.reads.some((read) => read.session === session && read.count > count);
  await page.reload();
  return watched;
}

test("the panel counts as looked at while the window has focus, also with the cursor in the session next to it", async ({ page }) => {
  const { readPast, presence: panelPresence, notified, replyCount } = await watchPanel(page);
  const { session } = await (await page.request.get("/hermes/current")).json();
  await hermesButton(page).click();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeFocused();
  await page.getByLabel("Message to Pi").click();
  const count = await replyCount();

  expect((await page.request.post("/prompt", { form: { session, message: "Ping from the phone" } })).ok()).toBe(true);
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Ping from the phone`)).toBeVisible();
  await expect(panel(page).getByLabel("Message to Hermes")).toBeEnabled();
  await expect.poll(() => readPast(session, count)).toBe(true);
  expect(panelPresence.at(-1)).toMatchObject({ session, focused: true });
  expect(await notified()).toEqual([]);

  // The window losing focus takes the panel out of view with it, and so does closing it.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
  });
  await expect.poll(() => panelPresence.at(-1)).toMatchObject({ session: "", focused: false });
  await page.evaluate(() => {
    delete document.hasFocus;
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => panelPresence.at(-1)).toMatchObject({ session, focused: true });
  await hermesButton(page).click();
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await expect.poll(() => panelPresence.at(-1)).toMatchObject({ session: "", focused: false });
  expect((await page.request.post("/prompt", { form: { session, message: "Ping again" } })).ok()).toBe(true);
  await expect.poll(notified).toEqual(["/hermes"]);
});

test("the panel counts as looked at only once Hermes has started in it", async ({ page }) => {
  const { readPast, presence: panelPresence, notified, replyCount } = await watchPanel(page);
  const { session } = await (await page.request.get("/hermes/current")).json();
  // An image that doesn't load keeps the panel starting, while its page already runs.
  let image;
  await page.route("**/held-image", (route) => { image = route; });
  await page.route("**/hermes", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("</body>", '<img src="/held-image" alt=""></body>') });
  });
  await hermesButton(page).click();
  await expect.poll(() => image).toBeTruthy();
  await expect.poll(() => panelPresence.at(-1)).toMatchObject({ session: "", focused: false });
  await expect(page.locator("#hermes-panel").getByRole("status")).toHaveText("Starting Hermes…");
  const count = await replyCount();

  expect((await page.request.post("/prompt", { form: { session, message: "Ping from the phone" } })).ok()).toBe(true);
  await expect.poll(notified).toEqual(["/hermes"]);
  expect(readPast(session, count)).toBe(false);

  // Hermes started leaves the cursor in Pi's composer, where you've put it meanwhile.
  await page.getByLabel("Message to Pi").click();
  await image.fulfill({ status: 404 });
  await expect(page.locator("#hermes-panel").getByRole("status")).toBeHidden();
  await expect.poll(() => panelPresence.at(-1)).toMatchObject({ session, focused: true });
  await expect.poll(() => readPast(session, count)).toBe(true);
});

test("a reply from Pi leaves what you type to Hermes in Hermes's composer", async ({ page }) => {
  await hermesButton(page).click();
  const composer = panel(page).getByLabel("Message to Hermes");
  await expect(composer).toBeFocused();

  await replyFromPi(page);
  await page.keyboard.type("Still typing");
  await expect(composer).toHaveValue("Still typing");
});

test("a new conversation in one window replaces it in every other", async ({ page, context }) => {
  await hermesButton(page).click();
  await askInPanel(page, "Plan my week");
  const other = await context.newPage();
  await other.goto("/hermes");
  await expect(message(other, "assistant", `${hermes.run.replyPrefix}Plan my week`)).toBeVisible();

  await other.getByRole("button", { name: "new", exact: true }).click();
  await expect(message(other, "user", "Plan my week")).toHaveCount(0);
  await expect(message(panel(page), "user", "Plan my week")).toHaveCount(0, { timeout: 10_000 });
  await expect(panel(page).getByLabel("Message to Hermes")).toBeVisible();
  await other.close();
});

test("a window the browser blocks leaves the panel as it was", async ({ page }) => {
  await hermesButton(page).click();
  await askInPanel(page, "Draft a reply to the landlord");
  await page.evaluate(() => { window.open = () => null; });

  await panel(page).getByRole("button", { name: "Open Hermes in a new window" }).click();
  await expect(page.locator("#hermes-panel")).toBeVisible();
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Draft a reply to the landlord`)).toBeVisible();
});

test("the panel opens in its own window, which the Hermes button then brings forward", async ({ page }) => {
  await hermesButton(page).click();
  await askInPanel(page, "Draft a reply to the landlord");

  const popup = page.waitForEvent("popup");
  await panel(page).getByRole("button", { name: "Open Hermes in a new window" }).click();
  const window = await popup;
  await expect(message(window, "assistant", `${hermes.run.replyPrefix}Draft a reply to the landlord`)).toBeVisible();
  await expect(page.locator("#hermes-panel")).toBeHidden();
  // Only the panel itself can be closed or popped out.
  await expect(window.getByRole("button", { name: "Close Hermes" })).toBeHidden();

  await hermesButton(page).click();
  await expect(page.locator("#hermes-panel")).toBeHidden();
  await window.close();
  await hermesButton(page).click();
  await expect(message(panel(page), "assistant", `${hermes.run.replyPrefix}Draft a reply to the landlord`)).toBeVisible();
});
