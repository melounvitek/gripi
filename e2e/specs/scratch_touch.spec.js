import { expect, test } from "@playwright/test";
import { rmSync, writeFileSync } from "node:fs";
import { prompts, replies, sessions } from "../support/contract.mjs";
import { expectRunFinished, message, sendPrompt } from "../support/ui.mjs";

test.beforeEach(async ({ page }) => {
  expect((await page.request.post("/scratch/open", { form: { new: "1" }, headers: { Accept: "application/json" } })).ok()).toBe(true);
  await page.goto("/");
});

// While the hold file exists, a new scratch session's Pi doesn't start.
const piStartHold = process.env.GRIPI_E2E_PI_START_HOLD;
test.afterEach(() => piStartHold && rmSync(piStartHold, { force: true }));

function overlay(page) {
  return page.locator("[data-scratch-overlay]");
}

function scratch(page) {
  return page.frameLocator("[data-scratch-overlay] iframe");
}

async function openScratch(page) {
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("button", { name: "Quick session", exact: true }).tap();
  await expect(overlay(page)).toBeVisible();
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  await expect(scratch(page).getByRole("heading", { name: /Quick session/ })).toBeVisible();
  // The sheet covers the drawer's place, which closes.
  await expect(page.locator("#mobile-session-toggle")).not.toBeChecked();
}

test("on a phone, a scratch session opens in a sheet that one tap hides", async ({ page }) => {
  await openScratch(page);
  const sheet = await page.locator(".scratch-window").boundingBox();
  const viewport = page.viewportSize();
  expect(sheet.y).toBeGreaterThan(20);
  expect(Math.round(sheet.y + sheet.height)).toBe(viewport.height);

  // The strip of the page above the sheet hides it.
  await overlay(page).tap({ position: { x: viewport.width / 2, y: 10 } });
  await expect(overlay(page)).toBeHidden();

  await openScratch(page);
  await scratch(page).getByRole("button", { name: "Close the quick session" }).tap();
  await expect(overlay(page)).toBeHidden();

  // The keyboard leaves the composer in sight.
  await openScratch(page);
  const composer = scratch(page).getByLabel(/^Message to Pi$/);
  await composer.tap();
  await page.setViewportSize({ width: viewport.width, height: Math.round(viewport.height / 2) });
  await expect(composer).toBeInViewport();
  await page.setViewportSize(viewport);
});

test("on a phone, one tap turns incognito on and off, starts a new scratch session, and opens a saved one", async ({ page }) => {
  const question = `Scratch question on a phone ${Date.now()}`;
  await openScratch(page);
  const frame = scratch(page);
  await frame.getByRole("button", { name: "go incognito" }).tap();
  await expect(frame.getByText("incognito · not saved")).toBeVisible();
  await frame.getByRole("button", { name: "leave incognito" }).tap();
  await expect(frame.getByText("incognito · not saved")).toBeHidden();
  await expect(frame.getByRole("button", { name: "go incognito" })).toBeVisible();

  await sendPrompt(frame, question);
  await expectRunFinished(frame);
  // The outline is smaller than the button, which a tap near its edge still reaches.
  const newButton = frame.getByRole("button", { name: "+ new" });
  const { width, height } = await newButton.boundingBox();
  expect(height).toBeGreaterThanOrEqual(44);
  await newButton.tap({ position: { x: width / 2, y: 3 } });
  const latest = frame.getByRole("listbox", { name: "Recent quick sessions" }).getByRole("option").first();
  await expect(latest).toContainText(question);
  await latest.tap();
  await expect(message(frame, "user", question)).toBeVisible();
});

test("on a phone, one tap on a scratch reply's link to a session opens it in the page", async ({ page }) => {
  await openScratch(page);
  await sendPrompt(scratch(page), prompts.sessionLink);
  await scratch(page).getByRole("link", { name: "the history session" }).tap();
  await expect(overlay(page)).toBeHidden();
  await expect(page.locator(".session-header-name")).toHaveText(sessions.history);
});

test("on a phone, one tap moves a scratch session to a project", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, "Scratch question for a project");
  await expectRunFinished(frame);

  await frame.getByRole("button", { name: "move to project…" }).tap();
  const dialog = page.getByRole("dialog", { name: "Move to project" });
  await expect(dialog).toBeVisible();
  const continuation = page.waitForResponse((response) => new URL(response.url()).pathname === "/scratch/continue");
  await dialog.locator("[data-new-session-project]").first().tap();
  const { session: continued } = await (await continuation).json();
  try {
    await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe(continued);
    await expect(overlay(page)).toBeHidden();
    await expect(message(page, "assistant", replies.standard)).toBeVisible();
  } finally {
    expect((await page.request.post("/sessions/delete", { form: { session: continued } })).ok()).toBe(true);
  }
});

test("on a phone, one tap anywhere on the scratch window's stop button stops Pi", async ({ page }) => {
  await openScratch(page);
  const frame = scratch(page);
  await sendPrompt(frame, prompts.abortStart);
  await expect(frame.locator(".composer-state")).toHaveAttribute("data-state", "running");

  // Its lower edge too, which the header could cut off.
  const stop = frame.getByRole("button", { name: "Abort running Pi" });
  const { x, y, width, height } = await stop.boundingBox();
  await page.touchscreen.tap(x + width / 2, y + height - 1);
  await expectRunFinished(frame);
});

function scratchKey(page) {
  return page.locator("[data-scratch-overlay] iframe").evaluate((frame) => new URL(frame.src).searchParams.get("session"));
}

// Opens a new scratch session whose Pi doesn't start until the hold file goes, and returns its key. The one that the
// overlay shows gets a message first, so that the new one needs a Pi of its own.
async function openHeldScratch(page) {
  const frame = scratch(page);
  await sendPrompt(frame, `Scratch question on a phone ${Date.now()}`);
  await expectRunFinished(frame);
  const before = await scratchKey(page);
  writeFileSync(piStartHold, "");
  await frame.getByRole("button", { name: "+ new" }).tap();
  await expect.poll(async () => { const next = await scratchKey(page); return !!next && next !== before; }).toBe(true);
  await expect(overlay(page)).not.toHaveClass(/is-loading/);
  return scratchKey(page);
}

test("on a phone, a new scratch session takes a draft, an image and a message while its Pi starts, and one tap on stop takes the message back", async ({ page }) => {
  test.skip(!piStartHold, "Only the managed runner can hold Pi's start.");
  const question = `Held question on a phone ${Date.now()}`;
  await openScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);

  const held = await openHeldScratch(page);
  await composer.tap();
  await composer.fill("A draft");
  const status = page.waitForResponse((response) => new URL(response.url()).pathname === "/status" && new URL(response.url()).searchParams.get("session") === held);
  rmSync(piStartHold);
  await status;
  await expect(composer).toHaveValue("A draft");
  await expect(composer).toBeFocused();

  await openHeldScratch(page);
  await composer.tap();
  await composer.fill(question);
  const chooser = page.waitForEvent("filechooser");
  await frame.locator("label.attach-button").tap();
  await (await chooser).setFiles({ name: "held.png", mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } }) });
  await expect(frame.getByAltText("Attached image preview")).toHaveCount(1);
  const send = frame.getByRole("button", { name: /Send( message)?$/ });
  await send.tap();
  await expect(message(frame, "user", question)).toBeVisible();
  await frame.getByRole("button", { name: "Abort running Pi" }).tap();
  await expect(composer).toHaveValue(question);
  await expect(frame.getByAltText("Attached image preview")).toHaveCount(1);
  await expect(message(frame, "user", question)).toHaveCount(0);

  await send.tap();
  await expect(message(frame, "user", question)).toBeVisible();
  rmSync(piStartHold);
  await expect(message(frame, "assistant", replies.standard)).toBeVisible();
  await expect(message(frame, "user", question).locator("img")).toBeVisible();
});

test("on a phone, one tap on stop takes back a /new that waits for a new scratch session's Pi", async ({ page }) => {
  test.skip(!piStartHold, "Only the managed runner can hold Pi's start.");
  await openScratch(page);
  await openHeldScratch(page);
  const frame = scratch(page);
  const composer = frame.getByLabel(/^Message to Pi$/);
  const sent = [];
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/prompt") sent.push(request); });

  await composer.tap();
  await composer.fill("/new");
  await frame.getByRole("button", { name: /Send( message)?$/ }).tap();
  await expect(frame.locator(".composer-state")).toHaveText("Starting…");
  await frame.getByRole("button", { name: "Abort running Pi" }).tap();
  await expect(composer).toHaveValue("/new");
  expect(sent).toEqual([]);
});
