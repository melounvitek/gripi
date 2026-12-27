import { expect, test } from "@playwright/test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nativeBash, prompts, replies, sessions } from "../support/contract.mjs";
import { continueScenario, expectRunFinished, message, selectSession, sendPrompt } from "../support/ui.mjs";

// Each test starts with a new scratch session, which ends an incognito one.
test.beforeEach(async ({ page }) => {
  expect((await page.request.post("/scratch/open", { form: { new: "1" }, headers: { Accept: "application/json" } })).ok()).toBe(true);
  await page.goto("/");
  await selectSession(page, sessions.marker);
});

// While the hold file exists, a new scratch session's Pi doesn't start, and with exit in it, it fails to.
const piStartHold = process.env.GRIPI_E2E_PI_START_HOLD;
const holdPiStart = () => writeFileSync(piStartHold, "");
const failPiStart = () => writeFileSync(piStartHold, "exit");
const releasePiStart = () => piStartHold && rmSync(piStartHold, { force: true });
test.afterEach(releasePiStart);

function scratchButton(page) {
  return page.getByRole("button", { name: "Quick session", exact: true });
}

// The button blinks while Pi works, and shows a dot when Pi finished while the overlay was hidden.
// In one step, as a sidebar refresh replaces the button, and a removed button has no style, which reads as finished.
function scratchButtonState(page) {
  return page.evaluate(() => {
    const button = document.querySelector("[data-scratch-toggle]");
    if (getComputedStyle(button).animationName === "progress-blink") return "working";
    return getComputedStyle(button, "::after").content === "none" ? "idle" : "finished";
  });
}

function overlay(page) {
  return page.locator("[data-scratch-overlay]");
}

function scratch(page) {
  return page.frameLocator("[data-scratch-overlay] iframe");
}

async function openScratch(page) {
  await scratchButton(page).click();
  await expect(overlay(page)).toBeVisible();
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(scratch(page).getByRole("heading", { name: /Quick session/ })).toBeVisible();
}

function scratchKey(page) {
  return page.locator("[data-scratch-overlay] iframe").evaluate((frame) => new URL(frame.src).searchParams.get("session"));
}

async function expectStartedOver(page, key) {
  await expect.poll(async () => { const next = await scratchKey(page); return !!next && next !== key; }).toBe(true);
}

async function expectLoadedImage(image) {
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBeGreaterThan(0);
}

function recentRows(frame) {
  return frame.getByRole("listbox", { name: "Recent quick sessions" }).getByRole("option");
}

async function startIncognito(page) {
  const frame = scratch(page);
  await frame.getByRole("button", { name: "go incognito" }).click();
  await expect(frame.getByText("incognito · not saved")).toBeVisible();
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
}

test("quick session answers separated by a middle dot work live and after reload", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, prompts.exportChoices);
  await expectRunFinished(frame);
  const answer = frame.getByRole("button", { name: "A. Git" });
  await expect(answer).toBeVisible();
  await expect(frame.locator(".reply-choices")).toHaveText("A. Git B. ZIP");
  await page.reload();
  await openScratch(page);
  await answer.click();
  await expectRunFinished(frame);
  await expect(message(frame, "user", "A. Git")).toHaveCount(1);
});

test("a scratch session opens over the page, is saved, and only a new scratch session lists it", async ({ page }) => {
  const url = page.url();
  const question = `Scratch question ${Date.now()}`;
  await openScratch(page);
  await expect(page.locator(".app-shell")).toHaveJSProperty("inert", true);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  await expect(composer).toBeFocused();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();
  await expect(frame.getByText("outside projects · not in the sidebar")).toBeVisible();

  // A slash command, such as /model, leaves the session empty.
  await composer.fill("/model");
  await frame.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  const modelDialog = frame.getByRole("dialog", { name: "Model & thinking" });
  await expect(modelDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modelDialog).toBeHidden();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();
  await expect(frame.locator("[data-scratch-name]")).toHaveText("");
  // So does one that Gripi answers in the conversation.
  await sendPrompt(frame, "/login");
  await expect(frame.getByText("/login isn’t available in Gripi.")).toBeVisible();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();

  await frame.locator("#image-input").setInputFiles({ name: "scratch.png", mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } }) });
  await sendPrompt(frame, question);
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(frame);
  await expectLoadedImage(message(frame, "user", question).locator("img"));
  await expect(frame.locator("[data-scratch-name]")).toHaveText(question);
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeHidden();
  await expect(frame.getByText("outside projects · not in the sidebar")).toBeHidden();
  const key = await scratchKey(page);

  // Ctrl+Shift+N hides it, and the page is as it was.
  await page.keyboard.press("Control+Shift+N");
  await expect(overlay(page)).toBeHidden();
  await expect(page.locator(".app-shell")).toHaveJSProperty("inert", false);
  expect(page.url()).toBe(url);

  // After a reload, Ctrl+Shift+N shows it again, with its conversation.
  await page.reload();
  await page.keyboard.press("Control+Shift+N");
  await expect(overlay(page)).toBeVisible();
  await expect(message(scratch(page), "assistant", replies.standard)).toBeVisible();
  await expectLoadedImage(message(scratch(page), "user", question).locator("img"));
  await expect(scratch(page).locator("[data-scratch-name]")).toHaveText(question);
  await expect(scratch(page).getByText("outside projects · not in the sidebar")).toBeHidden();
  expect(await scratchKey(page)).toBe(key);
  await page.keyboard.press("Control+Shift+N");
  await expect(overlay(page)).toBeHidden();

  // The sidebar and the palette don't list it.
  await page.keyboard.press("Control+K");
  const palette = page.getByRole("dialog", { name: "Go to or run" });
  await palette.getByRole("combobox").fill("Scratch question");
  await expect(palette.locator(".command-palette-name", { hasText: question })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".session-sidebar")).not.toContainText(question);

  // A new scratch session lists it last, and from the empty composer, a single ArrowDown and Enter open it again.
  await openScratch(page);
  await scratch(page).getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(composer).toBeFocused();
  await expect(recentRows(scratch(page)).last()).toContainText(question);
  await composer.press("ArrowDown");
  await expect(recentRows(scratch(page)).last()).toHaveAttribute("aria-selected", "true");
  await composer.press("Enter");
  await expect.poll(() => scratchKey(page)).toBe(key);
  await expect(message(scratch(page), "user", question)).toBeVisible();

  // So does a click.
  await scratch(page).getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await recentRows(scratch(page)).last().click();
  await expect.poll(() => scratchKey(page)).toBe(key);
  await expect(message(scratch(page), "user", question)).toBeVisible();
});

test("recent quick sessions list the earliest first, and either arrow key from the empty composer starts at the latest", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  const earlier = `Scratch earlier ${Date.now()}`;
  await sendPrompt(frame, earlier);
  await expectRunFinished(frame);
  const earlierKey = await scratchKey(page);
  await frame.getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, earlierKey);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  const latest = `Scratch latest ${Date.now()}`;
  await sendPrompt(scratch(page), latest);
  await expectRunFinished(scratch(page));
  const latestKey = await scratchKey(page);
  await frame.getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, latestKey);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  const composer = scratch(page).getByLabel(/^Message to Pi$/);
  await expect(composer).toBeFocused();
  const rows = recentRows(scratch(page));
  await expect(rows.last()).toContainText(latest);
  const above = rows.nth((await rows.count()) - 2);
  await expect(above).toContainText(earlier);
  // The list sits at the bottom of the window, so the latest row is close above the composer.
  const rowBox = await rows.last().boundingBox();
  const formBox = await scratch(page).locator(".prompt-form").boundingBox();
  expect(formBox.y - rowBox.y - rowBox.height).toBeLessThan(150);
  await composer.press("ArrowUp");
  await expect(rows.last()).toHaveAttribute("aria-selected", "true");
  await composer.press("ArrowUp");
  await expect(above).toHaveAttribute("aria-selected", "true");
});

test("the incognito toggle keeps its size when hovered", async ({ page }) => {
  await openScratch(page);
  const toggle = scratch(page).getByRole("button", { name: "go incognito" });
  const box = await toggle.boundingBox();
  await toggle.hover();
  expect(await toggle.boundingBox()).toEqual(box);
});

test("what the composer holds stays as incognito turns on and off", async ({ page }) => {
  const draft = "Half a question\nwith a second line";
  await openScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  await composer.fill(draft);
  await startIncognito(page);
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();

  // The browser keeps nothing of it.
  const stored = await page.evaluate(() => JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage }));
  expect(stored).not.toContain("Half a question");

  await composer.press("End");
  await composer.pressSequentially(" and more");
  await frame.getByRole("button", { name: "leave incognito" }).click();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();
  await expect(composer).toHaveValue(`${draft} and more`);
});

test("the window's title stays whole beside a long name, and narrows to its bolt on a phone", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, "Running a DB query on a host far away, capturing the CPU and load averages over the last hours");
  await expectRunFinished(frame);
  const heading = frame.getByRole("heading", { name: "Quick session" });
  await expect(heading).toHaveText("Quick session");
  expect(await heading.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  await page.setViewportSize({ width: 390, height: 800 });
  await expect(heading).toBeVisible();
  await expect(heading).toHaveAttribute("title", "Quick session");
  await expect(frame.getByText("Quick session", { exact: true })).toBeHidden();

  // There, the incognito note stays clear of the corner that stop and × take.
  await frame.getByRole("button", { name: "+ new" }).click();
  await startIncognito(page);
  const note = await frame.getByText("incognito · not saved").boundingBox();
  const title = await frame.locator(".scratch-title").boundingBox();
  expect(note.x + note.width).toBeLessThanOrEqual(title.x + title.width);
});

test("a scratch session's first message counts when the page restores it from the gateway after missed events", async ({ page }) => {
  const question = `Scratch question ${Date.now()}`;
  await openScratch(page);
  const frame = scratch(page);
  await page.route(/\/events(?:\?|$)/, (route) => route.fulfill({ json: { events: [], last_seq: 0, missed: true } }));
  await sendPrompt(frame, question);
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expect(frame.locator("[data-scratch-name]")).toHaveText(question);
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeHidden();
  await expect(frame.getByRole("button", { name: "move to project…" })).toBeVisible();
  await page.unroute(/\/events(?:\?|$)/);
});

test("an incognito scratch session is never listed or stored, and a new scratch session ends it", async ({ page }) => {
  const question = `Incognito question ${Date.now()}`;
  await openScratch(page);
  await startIncognito(page);
  const frame = scratch(page);
  await expect(frame.getByRole("button", { name: "leave incognito" })).toBeVisible();
  await expect(frame.getByRole("listbox", { name: "Recent quick sessions" })).toHaveCount(0);
  await expect(frame.getByText("no folder")).toBeVisible();
  await expect(frame.getByLabel(/^Message to Pi$/)).toBeFocused();

  await frame.locator("#image-input").setInputFiles({ name: "scratch.png", mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } }) });
  await sendPrompt(frame, question);
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(frame);
  await expectLoadedImage(message(frame, "user", question).locator("img"));
  const key = await scratchKey(page);

  // After a reload, the window shows it again, with its conversation from Pi.
  await page.reload();
  await openScratch(page);
  await expect(message(scratch(page), "assistant", replies.standard)).toBeVisible();
  await expectLoadedImage(message(scratch(page), "user", question).locator("img"));
  expect(await scratchKey(page)).toBe(key);
  await scratch(page).getByRole("button", { name: "Close the quick session" }).click();
  await expect(overlay(page)).toBeHidden();

  // No list shows it, and the browser keeps nothing of it.
  await page.keyboard.press("Control+K");
  const palette = page.getByRole("dialog", { name: "Go to or run" });
  await palette.getByRole("combobox").fill("Incognito question");
  await expect(palette.locator(".command-palette-name", { hasText: question })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".session-sidebar")).not.toContainText(question);
  const stored = await page.evaluate(() => JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage }));
  expect(stored).not.toContain(key);

  // A new session ends it, and its list doesn't show it.
  await openScratch(page);
  await scratch(page).getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(scratch(page).getByText("incognito · not saved")).toBeHidden();
  await expect(scratch(page).locator(".scratch-recent")).not.toContainText(question);

  // Turning incognito off before the first message goes back to a saved session.
  await startIncognito(page);
  await scratch(page).getByRole("button", { name: "leave incognito" }).click();
  await expect(scratch(page).getByRole("button", { name: "go incognito" })).toBeVisible();
  await expect(scratch(page).getByText("incognito · not saved")).toBeHidden();
});

test("a scratch reply's link to a session opens it in the page, and the scratch session waits behind it", async ({ page }) => {
  await openScratch(page);
  await sendPrompt(scratch(page), prompts.sessionLink);
  await scratch(page).getByRole("link", { name: "the history session" }).click();
  await expect(overlay(page)).toBeHidden();
  await expect(page.locator(".session-header-name")).toHaveText(sessions.history);

  await openScratch(page);
  await expect(scratch(page).getByRole("link", { name: "the history session" })).toBeVisible();
});

test("a scratch session moves to a project, and leaves the scratch sessions", async ({ page }) => {
  const question = `Scratch question for a project ${Date.now()}`;
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, question);
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(frame);

  // The picker opens over the scratch window, and Esc goes back to it.
  const moveButton = frame.getByRole("button", { name: "move to project…" });
  await moveButton.click();
  const dialog = page.getByRole("dialog", { name: "Move to project" });
  await expect(dialog).toContainText("Pi copies this quick session into the folder you pick, and Gripi discards it. Files that Pi made in the quick session's folder stay behind.");
  await expect(dialog.locator("[data-new-session-hint]")).toHaveText("↑↓ navigate · enter move · ctrl+1…9 move directly · esc cancel");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(overlay(page)).toBeVisible();
  await expect(frame.getByLabel(/^Message to Pi$/)).toBeFocused();

  await moveButton.click();
  const project = dialog.locator("[data-new-session-project]").first();
  const cwd = await project.getAttribute("data-new-session-project");
  const continuation = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/continue");
  await project.click();
  const { session: continued } = await (await continuation).json();
  try {
    await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe(continued);
    await expect(overlay(page)).toBeHidden();
    await expect(page.locator(".app-shell")).toHaveJSProperty("inert", false);
    await expect(page.locator(".session-header-project-label")).toHaveText(path.basename(cwd));
    await expect(message(page, "user", question)).toBeVisible();
    await expect(message(page, "assistant", replies.standard)).toBeVisible();
    await expect(page.locator(`.session-row[data-session-path="${continued}"]`)).toBeVisible();

    // The next scratch session starts empty, and doesn't list it.
    await openScratch(page);
    await expect(message(scratch(page), "user", question)).toHaveCount(0);
    await expect(scratch(page).locator(".scratch-recent")).not.toContainText(question);
  } finally {
    // Leftover sessions push seeded ones off the first sidebar page for later tests.
    expect((await page.request.post("/sessions/delete", { form: { session: continued } })).ok()).toBe(true);
  }
});

test("a scratch session opens in a window of its own, which can move it to a project, and the overlay shows it again", async ({ page }) => {
  const question = `Scratch question for a window ${Date.now()}`;
  await openScratch(page);
  const frame = scratch(page);
  const popOut = frame.getByRole("link", { name: "Open in new window" });
  // An empty session has nothing to keep yet.
  await expect(popOut).toBeHidden();
  await sendPrompt(frame, question);
  await expectRunFinished(frame);

  const popup = page.waitForEvent("popup");
  await popOut.click();
  const sessionWindow = await popup;
  await expect(overlay(page)).toBeHidden();
  await expect(page.locator(".app-shell")).toHaveJSProperty("inert", false);
  await expect(sessionWindow.getByRole("heading", { name: "Quick session" })).toBeVisible();
  await expect(message(sessionWindow, "user", question)).toBeVisible();
  // The window has no overlay to hide or start over.
  await expect(sessionWindow.getByRole("button", { name: "Close the quick session" })).toBeHidden();
  await expect(sessionWindow.getByRole("button", { name: "+ new" })).toBeHidden();
  await expect(sessionWindow.getByRole("link", { name: "Open in new window" })).toBeHidden();

  // The overlay shows the same session, as it showed it last.
  await openScratch(page);
  await expect(message(scratch(page), "user", question)).toBeVisible();
  await page.keyboard.press("Control+Shift+N");
  await expect(overlay(page)).toBeHidden();

  // The window moves the session to a project, and then shows it there.
  await sessionWindow.getByRole("button", { name: "move to project…" }).click();
  const dialog = sessionWindow.getByRole("dialog", { name: "Move to project" });
  const project = dialog.locator("[data-new-session-project]").first();
  const cwd = await project.getAttribute("data-new-session-project");
  await project.click();
  await expect.poll(() => new URL(sessionWindow.url()).searchParams.get("scratch")).toBeNull();
  const continued = new URL(sessionWindow.url()).searchParams.get("session");
  try {
    expect(new URL(sessionWindow.url()).searchParams.get("session_only")).toBe("1");
    await expect(sessionWindow.locator(".session-header-project-label")).toHaveText(path.basename(cwd));
    await expect(message(sessionWindow, "user", question)).toBeVisible();
  } finally {
    expect((await page.request.post("/sessions/delete", { form: { session: continued } })).ok()).toBe(true);
  }
});

test("a scratch reply's link to a session opens it in the scratch session's own window, as in any session's", async ({ page }) => {
  await openScratch(page);
  await sendPrompt(scratch(page), prompts.sessionLink);
  await expect(scratch(page).getByRole("link", { name: "the history session" })).toBeVisible();
  const popup = page.waitForEvent("popup");
  await scratch(page).getByRole("link", { name: "Open in new window" }).click();
  const sessionWindow = await popup;
  await sessionWindow.getByRole("link", { name: "the history session" }).click();
  await expect(sessionWindow.locator(".session-header-name")).toHaveText(sessions.history);
});

test("a scratch session that works goes on while hidden, and Esc twice stops it, as in any session", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, prompts.abortStart);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");

  // The window's stop and close buttons line up with its title and actions.
  await expect(frame.getByRole("button", { name: "+ new" })).toBeVisible();
  const middle = async (locator) => { const { y, height } = await locator.boundingBox(); return y + height / 2; };
  const title = await middle(frame.getByRole("heading", { name: /Quick session/ }));
  expect(Math.abs(await middle(frame.getByRole("button", { name: "Abort running Pi" })) - title)).toBeLessThan(1);
  expect(Math.abs(await middle(frame.getByRole("button", { name: "Close the quick session" })) - title)).toBeLessThan(1);

  await frame.getByRole("button", { name: "Close the quick session" }).click();
  await expect(overlay(page)).toBeHidden();

  await openScratch(page);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(frame.getByLabel(/^Message to Pi$/)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(frame.locator(".composer-state")).toHaveText("Press ESC again to stop current task");
  await page.keyboard.press("Escape");
  await expectRunFinished(frame);
  await expect(overlay(page)).toBeVisible();
});

test("a hidden scratch session shows on its button that Pi works, and then that it finished until it shows again", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, prompts.longCommand);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await frame.getByRole("button", { name: "Close the quick session" }).click();
  await expect(overlay(page)).toBeHidden();
  await expect.poll(() => scratchButtonState(page)).toBe("working");

  await expect.poll(() => scratchButtonState(page)).toBe("finished");
  await openScratch(page);
  await expectRunFinished(frame);
  await frame.getByRole("button", { name: "Close the quick session" }).click();
  await expect(overlay(page)).toBeHidden();
  expect(await scratchButtonState(page)).toBe("idle");

  // An incognito session that ends elsewhere while Pi works there didn't finish.
  await openScratch(page);
  await frame.getByRole("button", { name: "+ new" }).click();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();
  await startIncognito(page);
  await sendPrompt(frame, prompts.abortStart);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await frame.getByRole("button", { name: "Close the quick session" }).click();
  await expect.poll(() => scratchButtonState(page)).toBe("working");
  expect((await page.request.post("/scratch/open", { form: { new: "1" }, headers: { Accept: "application/json" } })).ok()).toBe(true);
  await expect.poll(() => scratchButtonState(page)).toBe("idle");
});

test("a popped-out quick session clears the finished dot when viewed", async ({ page }) => {
  await openScratch(page);
  await sendPrompt(scratch(page), "Pop this session out");
  await expectRunFinished(scratch(page));
  const popup = page.waitForEvent("popup");
  await scratch(page).getByRole("link", { name: "Open in new window" }).click();
  const sessionWindow = await popup;
  await expect(overlay(page)).toBeHidden();

  // Hold each run until the main page has seen it working, then refresh its sidebar after the reply.
  async function run() {
    await sendPrompt(sessionWindow, prompts.extension);
    await expect(sessionWindow.getByRole("dialog", { name: "Approve release?" })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => scratchButtonState(page)).toBe("working");
    await continueScenario(sessionWindow, "Approve release?");
    await expectRunFinished(sessionWindow);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  }
  await run();
  await expect.poll(() => scratchButtonState(page)).toBe("idle");

  // A later reply in the background still gets a dot, until the window regains focus.
  await sessionWindow.evaluate(() => { document.hasFocus = () => false; });
  await run();
  await expect.poll(() => scratchButtonState(page)).toBe("finished");
  await sessionWindow.evaluate(() => {
    delete document.hasFocus;
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => scratchButtonState(page)).toBe("idle");
});

test("viewing an older quick session in a window leaves the current session's dot alone", async ({ page, context }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, "An older quick session");
  await expectRunFinished(frame);
  const older = await frame.getByRole("link", { name: "Open in new window" }).getAttribute("href");
  const key = await scratchKey(page);
  await frame.getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await sendPrompt(frame, prompts.abortStart);
  await frame.getByRole("button", { name: "Close the quick session" }).click();
  await expect.poll(() => scratchButtonState(page)).toBe("working");

  const sessionWindow = await context.newPage();
  await sessionWindow.goto(older);
  await expect(message(sessionWindow, "user", "An older quick session")).toBeVisible();
  expect((await page.request.post("/abort", { form: { session: await scratchKey(page) } })).ok()).toBe(true);
  await expect.poll(() => scratchButtonState(page)).toBe("finished");
});

test("a scratch session that works elsewhere shows on its button before its overlay ever opened", async ({ page, context }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, prompts.abortStart);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");

  const elsewhere = await context.newPage();
  await elsewhere.goto("/");
  await expect.poll(() => scratchButtonState(elsewhere)).toBe("working");

  // A session that the overlay no longer shows didn't finish.
  const key = await scratchKey(page);
  await frame.getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await expect.poll(() => scratchButtonState(elsewhere)).toBe("idle");
  expect((await page.request.post("/abort", { form: { session: key } })).ok()).toBe(true);

  await sendPrompt(frame, prompts.abortStart);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await elsewhere.reload();
  await expect.poll(() => scratchButtonState(elsewhere)).toBe("working");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expectRunFinished(frame);
  await expect.poll(() => scratchButtonState(elsewhere)).toBe("finished");
  await openScratch(elsewhere);
  await scratch(elsewhere).getByRole("button", { name: "Close the quick session" }).click();
  await expect(overlay(elsewhere)).toBeHidden();
  expect(await scratchButtonState(elsewhere)).toBe("idle");
});

test("in a scratch session, Ctrl+K does nothing and Ctrl+N starts a new one", async ({ page }) => {
  const question = `Scratch question ${Date.now()}`;
  await openScratch(page);
  await sendPrompt(scratch(page), question);
  await expectRunFinished(scratch(page));
  const key = await scratchKey(page);

  // Ctrl+K before Ctrl+N, so that a palette that opened would take Ctrl+N.
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Control+N");
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(scratch(page).getByLabel(/^Message to Pi$/)).toBeFocused();
  await expect(message(scratch(page), "user", question)).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Go to or run" })).toBeHidden();
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeHidden();
});

test("while a scratch session starts, its overlay says so, and keys around it do nothing but hide it", async ({ page }) => {
  let start;
  const started = new Promise((resolve) => { start = resolve; });
  await page.route("**/scratch/open", async (route) => {
    await started;
    await route.continue();
  });
  await page.keyboard.press("Control+f");
  const find = page.locator("[data-current-session-find]");
  await expect(find).toBeVisible();

  await scratchButton(page).click();
  await expect(overlay(page).getByText("Starting a quick session…")).toBeVisible();
  for (const key of ["Control+K", "Control+Shift+F", "Control+N", "Escape"]) await page.keyboard.press(key);
  await expect(overlay(page)).toBeVisible();
  await page.keyboard.press("Control+Shift+N");
  await expect(overlay(page)).toBeHidden();
  await expect(find).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Go to or run" })).toBeHidden();
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeHidden();
  await expect(page.locator('input[name="session_search"]')).toBeHidden();

  const opened = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/open");
  start();
  await opened;
});

test("an incognito scratch session that ends elsewhere says so in its overlay", async ({ page }) => {
  await openScratch(page);
  await startIncognito(page);
  expect((await page.request.post("/scratch/open", { form: { new: "1" }, headers: { Accept: "application/json" } })).ok()).toBe(true);
  await expect(scratch(page).getByText("This quick session has ended.")).toBeVisible();
  await expect(scratch(page).getByLabel(/^Message to Pi$/)).toBeHidden();

  await scratch(page).getByRole("button", { name: "Start a new one" }).click();
  await expect(scratch(page).getByLabel(/^Message to Pi$/)).toBeVisible();
  await expect(scratch(page).getByText("This quick session has ended.")).toBeHidden();
});

test("the desktop app's menu finds in a scratch session and starts a new one while its overlay shows, and does nothing else", async ({ page }) => {
  const question = `Scratch question ${Date.now()}`;
  await openScratch(page);
  await sendPrompt(scratch(page), question);
  await expectRunFinished(scratch(page));
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("gripi:current-session-find-requested")));
  await expect(scratch(page).locator("[data-current-session-find]")).toBeVisible();
  await expect(page.locator("[data-current-session-find]")).toBeHidden();

  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("gripi:command-palette-requested"));
    window.dispatchEvent(new CustomEvent("gripi:session-search-requested"));
  });
  await expect(overlay(page)).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Go to or run" })).toBeHidden();
  await expect(page.locator('input[name="session_search"]')).toBeHidden();

  const key = await scratchKey(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("gripi:new-session-requested")));
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(message(scratch(page), "user", question)).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeHidden();
});

// Opens a new scratch session whose Pi doesn't start until releasePiStart, and returns the question that the one
// before it got, so that the new one doesn't reuse that empty one.
async function openHeldScratch(page) {
  test.skip(!piStartHold, "Only the managed runner can hold Pi's start.");
  const earlier = `Scratch question ${Date.now()}`;
  await openScratch(page);
  await sendPrompt(scratch(page), earlier);
  await expectRunFinished(scratch(page));
  const key = await scratchKey(page);
  holdPiStart();
  await scratch(page).getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  return earlier;
}

async function attachImage(page, frame) {
  await frame.locator("#image-input").setInputFiles({ name: "held.png", mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } }) });
}

// The paths of the requests that the page makes, in order.
function requestPaths(page, paths) {
  const sent = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (paths.includes(pathname)) sent.push(pathname);
  });
  return sent;
}

test("a new scratch session opens while its Pi starts, and takes a message with an image, which goes once Pi is up", async ({ page }) => {
  const question = `Held question ${Date.now()}`;
  const earlier = await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  await expect(composer).toBeFocused();
  await expect(recentRows(frame).last()).toContainText(earlier);
  const key = await scratchKey(page);
  const textarea = await composer.elementHandle();
  const sent = requestPaths(page, ["/prompt"]);

  await attachImage(page, frame);
  await composer.fill(question);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  await expect(frame.locator(".composer-state")).toHaveText("Sending…");
  expect(sent).toEqual([]);

  releasePiStart();
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expectLoadedImage(message(frame, "user", question).locator("img"));
  expect(sent).toEqual(["/prompt"]);
  expect(await scratchKey(page)).toBe(key);
  expect(await textarea.evaluate((element) => element.isConnected)).toBe(true);
});

test("Stop or Esc twice takes back a message that waits for a new scratch session's Pi, also when Pi then fails to start", async ({ page }) => {
  const question = `Held question ${Date.now()}`;
  // As typed, with its indentation and last new line.
  const draft = `  ${question}\n`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const attached = frame.getByAltText("Attached image preview");
  const sent = requestPaths(page, ["/prompt", "/abort"]);

  await attachImage(page, frame);
  await composer.fill(draft);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  await frame.getByRole("button", { name: "Abort running Pi" }).click();
  await expect(message(frame, "user", question)).toHaveCount(0);
  await expect(composer).toHaveValue(draft);
  await expect(attached).toHaveCount(1);
  await expect(composer).toBeEnabled();
  await expect(composer).toBeFocused();

  // Pi's failure doesn't put it back a second time.
  const failed = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/ready");
  failPiStart();
  expect((await failed).status()).toBe(502);
  await expect(composer).toHaveValue(draft);
  await expect(attached).toHaveCount(1);
  await expect(frame.getByText("Prompt failed to send")).toHaveCount(0);

  // Sent again, the message waits for Pi's next start. Taken back with Esc twice and sent again, it goes once.
  holdPiStart();
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(composer).toHaveValue(draft);
  await expect(message(frame, "user", question)).toHaveCount(0);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  expect(sent).toEqual([]);

  releasePiStart();
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expect(frame.locator('article[data-role="user"]')).toHaveCount(1);
  await expect(attached).toHaveCount(0);
  expect(sent).toEqual(["/prompt"]);
});

test("a shell command waits for a new scratch session's Pi too, and the page polls for events only once what waited has gone", async ({ page }) => {
  const question = `Held question ${Date.now()}`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const key = await scratchKey(page);
  const events = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/events" && url.searchParams.get("session") === key) events.push(url.pathname);
  });

  await composer.fill("!echo hi");
  await composer.press("Enter");
  await expect(frame.locator(".composer-state")).toHaveText("Sending…");
  await frame.getByRole("button", { name: "Abort running Pi" }).click();
  await expect(composer).toHaveValue("!echo hi");
  await expect(composer).toBeEnabled();

  // A refresh from then would lack the message once it goes.
  await composer.fill(question);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  await page.waitForTimeout(500);
  expect(events).toEqual([]);
  releasePiStart();
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expect(frame.locator('article[data-role="user"]')).toHaveCount(1);
  expect(events.length).toBeGreaterThan(0);
});

test("a message that waits for a new scratch session's Pi, which can't start, comes back with its image, and an export waits too", async ({ page }) => {
  const question = `Held question ${Date.now()}`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);

  await attachImage(page, frame);
  await composer.fill(question);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  failPiStart();
  await expect(message(frame, "assistant", "Prompt failed to send")).toBeVisible();
  await expect(composer).toHaveValue(question);
  await expect(frame.getByAltText("Attached image preview")).toHaveCount(1);

  // Sent again, it starts Pi again.
  releasePiStart();
  await composer.press("Enter");
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(frame);

  const key = await scratchKey(page);
  holdPiStart();
  await frame.getByRole("button", { name: "+ new" }).click();
  await expectStartedOver(page, key);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  const sent = requestPaths(page, ["/sessions/export"]);
  await composer.fill("/export held");
  await composer.press("Enter");
  await expect(frame.locator(".composer-state")).toHaveText("Exporting…");
  expect(sent).toEqual([]);
  const exported = page.waitForRequest((request) => new URL(request.url()).pathname === "/sessions/export");
  releasePiStart();
  await exported;
});

// Records when the page asks for and gets the status of the session at key, its commands and a change of its thinking
// level, in order.
function lanePaths(page, key) {
  const steps = [];
  const record = (url, step) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/sessions/cycle_thinking" || (["/status", "/commands"].includes(pathname) && searchParams.get("session") === key)) steps.push(`${pathname} ${step}`);
  };
  page.on("request", (request) => record(request.url(), "asked"));
  page.on("response", (response) => record(response.url(), "answered"));
  return steps;
}

test("what waits for a new scratch session's Pi goes once the page has its status, also what starts meanwhile here or in another tab", async ({ page, context }) => {
  const question = `Held question ${Date.now()}`;
  const elsewhere = `Question from another tab ${Date.now()}`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const key = await scratchKey(page);
  const steps = lanePaths(page, key);
  const sent = requestPaths(page, ["/prompt"]);
  let statusAsked, releaseStatus;
  const asked = new Promise((resolve) => { statusAsked = resolve; });
  const statusHeld = new Promise((resolve) => { releaseStatus = resolve; });
  await page.route((url) => url.pathname === "/status" && url.searchParams.get("session") === key, async (route) => {
    statusAsked();
    await statusHeld;
    await route.continue();
  });

  await composer.press("Shift+Tab");
  releasePiStart();
  await asked;
  // A message sent meanwhile waits too, also while another tab sends to the session and Pi works.
  await composer.fill(question);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();
  const other = await context.newPage();
  await other.goto(`/?${new URLSearchParams({ scratch: "1", session: key, session_only: "1" })}`);
  await sendPrompt(other, elsewhere);
  await expectRunFinished(other);
  await page.waitForTimeout(500);
  await expect(frame.locator(".composer-state")).toHaveText("Sending…");
  await expect(composer).toBeDisabled();
  await expect(message(frame, "user", elsewhere)).toHaveCount(0);
  expect(steps).toEqual(["/status asked"]);
  expect(sent).toEqual([]);

  const cycled = page.waitForResponse((response) => new URL(response.url()).pathname === "/sessions/cycle_thinking");
  releaseStatus();
  const { thinking } = await (await cycled).json();
  // The page then catches up with the other tab.
  await expect(message(frame, "user", elsewhere)).toBeVisible();
  await expect(frame.locator('article[data-role="assistant"]')).toHaveCount(2);
  // The page asks for its status again once Pi saved the session.
  expect(steps.slice(0, 4)).toEqual(["/status asked", "/status answered", "/sessions/cycle_thinking asked", "/sessions/cycle_thinking answered"]);
  expect(sent).toEqual(["/prompt"]);
  await expect(frame.locator('[data-status-key="model"]')).toContainText(`(${thinking})`);
});

test("what waits for a new scratch session's Pi goes one request at a time, so that none of it is lost", async ({ page }) => {
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const steps = lanePaths(page, await scratchKey(page));

  await composer.press("Shift+Tab");
  await composer.fill("/");
  const cycled = page.waitForResponse((response) => new URL(response.url()).pathname === "/sessions/cycle_thinking");
  releasePiStart();
  const response = await cycled;
  expect(response.status()).toBe(200);
  const { thinking } = await response.json();
  await expect(frame.locator('[data-command-name="immediate-command"]')).toHaveCount(1);
  await expect(frame.locator('[data-status-key="model"]')).toContainText(`(${thinking})`);
  expect(steps.slice(0, 6)).toEqual(["/status asked", "/status answered", "/sessions/cycle_thinking asked", "/sessions/cycle_thinking answered", "/commands asked", "/commands answered"]);
});

test("a shell command that waited for a new scratch session's Pi shows its output while it runs", async ({ page }) => {
  const { command, chunks } = nativeBash.streaming;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  await composer.fill(`!${command}`);
  await composer.press("Enter");
  await expect(frame.locator(".composer-state")).toHaveText("Sending…");

  // The command runs until it is stopped, and the gateway answers its request only then.
  releasePiStart();
  const card = frame.locator('#live-output article.message--live[data-role="bashExecution"]').filter({ hasText: `$ ${command}` });
  await expect(card.locator(".tool-output-line").first()).toHaveText(chunks[0].trim());
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "bash");
  await frame.getByRole("button", { name: "Abort running Pi" }).click();
  await expectRunFinished(frame);
});

test("a page whose new scratch session's Pi couldn't start still shows what another tab does in the session", async ({ page, context }) => {
  const elsewhere = `Question from another tab ${Date.now()}`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const key = await scratchKey(page);
  const failed = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/ready");
  failPiStart();
  expect((await failed).status()).toBe(502);

  releasePiStart();
  const other = await context.newPage();
  await other.goto(`/?${new URLSearchParams({ scratch: "1", session: key, session_only: "1" })}`);
  await sendPrompt(other, elsewhere);
  await expectRunFinished(other);
  await expect(message(frame, "user", elsewhere)).toBeVisible();
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
});

const stop = (page, frame) => frame.getByRole("button", { name: "Abort running Pi" }).click();
// takeBack takes the message back, and without it, the message goes once Pi is up.
for (const { name, takeBack, otherRunEnds } of [
  { name: "Stop takes back", takeBack: stop },
  { name: "Esc twice takes back", takeBack: async (page) => { await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); } },
  { name: "Stop takes back", takeBack: stop, otherRunEnds: true },
  { name: "Pi refuses as it runs", takeBack: null }
]) {
  test(`while a new scratch session's Pi starts again, the page holds one message, which ${name}, while another tab's run ${otherRunEnds ? "ends" : "goes on"}`, async ({ page, context }) => {
    const first = `Held question ${Date.now()}`;
    const elsewhere = otherRunEnds ? `Question from another tab ${Date.now()}` : prompts.abortStart;
    await openHeldScratch(page);
    const frame = scratch(page);
    const composer = frame.getByLabel(/^Message to Pi$/);
    const key = await scratchKey(page);
    const failed = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/ready");
    failPiStart();
    expect((await failed).status()).toBe(502);
    releasePiStart();

    // The page polls again. Its next poll goes on while the next message starts Pi again, and brings another tab's run.
    let pollAsked, releasePoll, releaseReady;
    const asked = new Promise((resolve) => { pollAsked = resolve; });
    const pollHeld = new Promise((resolve) => { releasePoll = resolve; });
    const readyHeld = new Promise((resolve) => { releaseReady = resolve; });
    await page.route((url) => url.pathname === "/events" && url.searchParams.get("session") === key, async (route) => {
      pollAsked();
      await pollHeld;
      await route.continue();
    });
    await page.route("**/scratch/ready", async (route) => {
      await readyHeld;
      await route.continue();
    });
    await asked;
    const sent = requestPaths(page, ["/prompt", "/abort"]);
    await composer.fill(first);
    await composer.press("Enter");
    await expect(message(frame, "user", first)).toBeVisible();
    const other = await context.newPage();
    await other.goto(`/?${new URLSearchParams({ scratch: "1", session: key, session_only: "1" })}`);
    await sendPrompt(other, elsewhere);
    if (otherRunEnds) await expectRunFinished(other);
    else await expect(other.locator(".composer-state")).toHaveAttribute("data-state", "running");

    // The message still waits, with Stop to take it back.
    releasePoll();
    await expect(message(frame, "user", elsewhere)).toBeVisible();
    await expect(frame.locator(".composer-state")).toHaveText("Sending…");
    await expect(frame.getByRole("button", { name: "Abort running Pi" })).toBeEnabled();
    await expect(composer).toBeDisabled();

    // Taken back, or refused once Pi is up, it leaves the other tab's run as it is.
    if (takeBack) {
      await takeBack(page, frame);
      await expect(message(frame, "user", first)).toHaveCount(0);
    } else {
      releaseReady();
      await expect(message(frame, "assistant", "Prompt failed to send")).toBeVisible();
    }
    await expect(composer).toHaveValue(first);
    await expect(composer).toBeEnabled();
    if (otherRunEnds) {
      await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "idle");
    } else {
      await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");
      await expect(frame.getByRole("button", { name: "Abort running Pi" })).toBeEnabled();
    }
    releaseReady();
    await page.waitForTimeout(500);
    expect(sent).toEqual(takeBack ? [] : ["/prompt"]);

    if (!otherRunEnds) {
      await other.getByRole("button", { name: "Abort running Pi" }).click();
      await expectRunFinished(other);
    }
    // Pi saves the session only once it replies, and the next new quick session would take an empty-looking one that
    // isn't. Pi may still be finishing the stopped run.
    await expect.poll(async () => (await page.request.post("/sessions/delete", { form: { session: key } })).ok()).toBe(true);
  });
}

test("going incognito takes a message that waits for a new scratch session's Pi along, as a draft", async ({ page }) => {
  const question = `Held question ${Date.now()}`;
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const sent = requestPaths(page, ["/prompt"]);
  await composer.fill(question);
  await composer.press("Enter");
  await expect(message(frame, "user", question)).toBeVisible();

  await startIncognito(page);
  await expect(composer).toHaveValue(question);
  expect(sent).toEqual([]);
});
