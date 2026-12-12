import { expect, test } from "@playwright/test";
import { prompts, refusal, replies, sessions } from "../support/contract.mjs";
import { expectRunFinished, liveMessage, message, selectSession, sendPrompt } from "../support/ui.mjs";

test("steer an active run", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsSteer);
  await sendPrompt(page, prompts.steerStart);
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();

  await sendPrompt(page, prompts.steerMessage);
  await expect(message(page, "assistant", replies.steer)).toBeVisible();
  await expectRunFinished(page);
});

test("stop immediately and restore a queued steering message", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsSteer);
  await page.keyboard.press("Escape");
  await sendPrompt(page, prompts.steerStart);
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();

  await sendPrompt(page, prompts.queuedAbortSteer);
  await expect(page.locator(".pending-message--steering")).toHaveText(`Steering: ${prompts.queuedAbortSteer}`);
  const composer = page.getByLabel("Message to Pi");
  await composer.fill("Keep this draft");

  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await expect(composer).toHaveValue(`${prompts.queuedAbortSteer}\n\nKeep this draft`, { timeout: 3_000 });
  await expect(page.locator(".composer-state")).not.toHaveAttribute("data-state", /running|stopping/);
  await expect(composer).toBeEnabled();
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeHidden();
  await expect(page.locator("[data-session-sync-banner]")).toHaveCount(0);
});

for (const width of [1440, 700]) {
  test(`stop with double Escape in a separate session window at ${width}px`, async ({ page }) => {
    await page.goto("/");
    await selectSession(page, sessions.controlsAbort);
    await sendPrompt(page, prompts.abortStart);
    await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Open session in new window" }).click();
    const sessionWindow = await popupPromise;
    await sessionWindow.setViewportSize({ width, height: 900 });
    await expect(sessionWindow).toHaveURL(/session_only=1/);
    await sessionWindow.waitForLoadState("domcontentloaded");
    const abort = sessionWindow.getByRole("button", { name: "Abort running Pi" });
    await expect(abort).toBeVisible();
    const composerState = sessionWindow.locator(".composer-state");
    await expect(composerState).toHaveAttribute("data-state", "running");
    await expect(composerState).toHaveText(/^Working \d+s$/);
    const spinner = () => composerState.evaluate((element) => getComputedStyle(element, "::before").content);
    const spinnerFrame = await spinner();
    expect(spinnerFrame).toMatch(/^"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]"/);
    await expect.poll(spinner).not.toBe(spinnerFrame);
    await sessionWindow.getByLabel("Message to Pi").focus();

    await sessionWindow.keyboard.press("Escape");
    await expect(sessionWindow.locator(".composer-state")).toHaveText("Press ESC again to stop current task");
    await expect(abort).toBeVisible();
    await sessionWindow.keyboard.press("Escape");

    await expectRunFinished(sessionWindow);
    await sessionWindow.close();
  });
}

test("use slash commands while Pi is running", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsSteer);
  await sendPrompt(page, prompts.steerStart);

  const abort = page.getByRole("button", { name: "Abort running Pi" });
  await expect(abort).toBeVisible();
  const composer = page.getByLabel("Message to Pi");
  await composer.fill("/");
  await expect(page.locator('.command[data-command-name="name"]')).toBeVisible();
  await expect(page.locator('.command[data-command-name="steer-template"]')).toBeVisible();

  await composer.fill("/name Active commands");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(page.getByRole("heading", { level: 1, name: "Active commands" })).toBeVisible();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();

  const failActiveName = async (route) => {
    if (!route.request().postData()?.includes("Failed active name")) return route.continue();
    await route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "Name rejected" }) });
  };
  await page.route("**/prompt", failActiveName);
  await composer.fill("/name Failed active name");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(composer).toHaveValue("/name Failed active name");
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();
  await page.unroute("**/prompt", failActiveName);

  await composer.fill("/model");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  const modelDialog = page.getByRole("dialog", { name: "Model & thinking" });
  await expect(modelDialog).toBeVisible();
  // Without scoped models, like Pi CLI, the picker lists every model and offers no scope to switch.
  await expect(modelDialog.getByRole("option")).toHaveCount(3);
  await expect(modelDialog.getByRole("button", { name: "scoped" })).toBeHidden();
  await modelDialog.getByRole("option", { name: /contract-model/ }).click();
  await modelDialog.getByRole("button", { name: "Use for session" }).click();
  await expect(modelDialog).toBeHidden();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();

  await composer.fill("/immediate-command");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();

  await page.route("**/sessions/export", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  const downloadPromise = page.waitForEvent("download");
  await composer.fill("/export active-run");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(abort).toBeVisible();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("active-run.html");
  await download.delete();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();

  await composer.fill("/steer-template");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(message(page, "assistant", replies.steer)).toBeVisible();
  await expectRunFinished(page);

  await sendPrompt(page, "/name E2E Steer Desktop");
  await expect(page.getByRole("heading", { level: 1, name: sessions.controlsSteer })).toBeVisible();
});

test("queue a built-in-looking slash command as a follow-up", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsFollowUp);
  await sendPrompt(page, prompts.followUpStart);
  await page.getByRole("button", { name: "More send options" }).click();
  await page.getByRole("button", { name: "Queue follow-up" }).click();

  const composer = page.getByLabel("Message to Pi");
  await composer.fill("/logout");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(message(page, "assistant", replies.followUp)).toBeVisible();
  await expect(message(page, "gateway", "restart the Gripi gateway")).toHaveCount(0);
  await expectRunFinished(page);
});

test("queue a follow-up for an active run", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsFollowUp);
  await sendPrompt(page, prompts.followUpStart);
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();

  await page.getByRole("button", { name: "More send options" }).click();
  await page.getByRole("button", { name: "Queue follow-up" }).click();
  await sendPrompt(page, prompts.followUpMessage);
  await expect(message(page, "assistant", replies.followUp)).toBeVisible();
  await expectRunFinished(page);
});

test("runs extension commands and queues steering during compaction", async ({ page, context }) => {
  await page.goto("/");
  await selectSession(page, sessions.compactionFollowUp);
  // Open the restored page before compacting; the fake compaction lasts 4s, so only a reload fits inside it.
  const restoredPage = await context.newPage();
  await restoredPage.goto(page.url());

  await page.getByLabel("Message to Pi").fill("/compact");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(page.locator(".composer-state")).toContainText("Compacting…");
  // The sidebar marks compaction straight away, before its next refresh, in the time slot that hovering hides.
  await page.mouse.move(900, 400);
  const compactingIndicator = page.locator(".session-row", { hasText: sessions.compactionFollowUp }).locator(".session-meta .session-compacting-indicator");
  await expect(compactingIndicator).toBeVisible({ timeout: 2_000 });
  // Compaction shows Pi's turning spinner like the editor, not a dot that reads as done.
  const rowFrame = () => compactingIndicator.evaluate((element) => getComputedStyle(element, "::before").content);
  const frame = await rowFrame();
  expect(frame).toMatch(/^"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]"/);
  await expect.poll(rowFrame).not.toBe(frame);

  const composer = page.getByLabel("Message to Pi");
  const immediateResponsePromise = page.waitForResponse((response) => response.request().postData()?.includes("/immediate-command"));
  await composer.fill("/immediate-command");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  const immediateResponse = await immediateResponsePromise;
  expect(immediateResponse.status()).toBe(200);
  expect(await immediateResponse.json()).toMatchObject({ compacting: true, running: false });
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(page.locator(".composer-state")).toContainText("Compacting…");

  await sendPrompt(page, prompts.standard);
  const queuedSteer = page.locator(".pending-message--steering");
  await expect(queuedSteer).toHaveText(`Steering: ${prompts.standard}`);
  await expect(page.locator('[data-pending-compaction="true"]')).toBeVisible();

  await restoredPage.reload();
  await expect(restoredPage.locator(".pending-message--steering")).toHaveText(`Steering: ${prompts.standard}`);
  await restoredPage.close();

  await expect(message(page, "assistant", replies.standard)).toBeVisible();
  await expect(queuedSteer).toHaveCount(0);
  await expectRunFinished(page);
});

// Sends a message with an image during a compaction, which Pi refuses once the compaction is over, and types a draft
// meanwhile. The gateway serves the image back to the page only with deliverImage.
async function refuseAfterCompaction(page, title, deliverImage) {
  await page.goto("/");
  await selectSession(page, title);
  const composer = page.getByLabel("Message to Pi");
  await composer.fill("/compact");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(page.locator(".composer-state")).toContainText("Compacting…");

  await page.locator("#image-input").setInputFiles({ name: "refused.png", mimeType: "image/png", buffer: await page.screenshot() });
  await expect(page.locator(".attachment-tray")).toContainText("refused.png");
  await sendPrompt(page, prompts.refused);
  await expect(page.locator(".pending-message--steering")).toHaveText(`Steering: ${prompts.refused}`);
  await expect(page.locator(".attachment-tray img")).toHaveCount(0);
  // As with Stop, the message comes back before what was typed meanwhile.
  await composer.fill("Keep this draft");
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  await page.route("**/attachments/**", async (route) => {
    await released;
    await (deliverImage ? route.continue() : route.abort());
  });

  await expect(liveMessage(page, "error", `Failed to send queued message: ${refusal}`)).toBeVisible();
  // The text waits for its image, so that it cannot be sent without it.
  await expect(composer).toHaveValue("Keep this draft");
  release();
  await expect(composer).toHaveValue(`${prompts.refused}\n\nKeep this draft`);
  await expect(page.locator(".pending-message")).toHaveCount(0);
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "error");
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeHidden();
}

test("a message that Pi refuses after a compaction comes back to the composer with its image", async ({ page }) => {
  await refuseAfterCompaction(page, sessions.compactionRefusal, true);
  const restored = page.locator(".attachment-tray img");
  await expect(restored).toHaveCount(1);
  await expect(page.locator(".attachment-tray")).toContainText("Image 1");
  // The page's screenshot that was attached.
  await expect.poll(() => restored.evaluate((element) => [element.naturalWidth, element.naturalHeight])).toEqual([1440, 900]);
});

test("a refused message comes back to the composer though its image cannot be loaded", async ({ page }) => {
  await refuseAfterCompaction(page, sessions.compactionRefusalLostImage, false);
  await expect(page.locator(".attachment-tray img")).toHaveCount(0);
});

test("abort an active run before navigating the session tree", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsAbort);
  await sendPrompt(page, prompts.followUpStart);
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();
  await page.getByRole("button", { name: "More send options" }).click();
  await page.getByRole("button", { name: "Queue follow-up" }).click();
  await sendPrompt(page, "Restore this queued message");
  await expect(page.locator(".pending-message--follow-up")).toBeVisible();

  const composer = page.getByLabel("Message to Pi");
  await composer.fill("/tree");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  const dialog = page.getByRole("dialog", { name: "Session tree" });
  await expect(dialog).toBeVisible();
  const firstEntry = dialog.locator("[data-tree-entry-id]").first();
  await firstEntry.click();
  await dialog.locator("[data-tree-navigate]").click();
  await dialog.getByRole("option", { name: "No summary" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeHidden();
  await expect(composer).toHaveValue("Restore this queued message");
});

test("abort an active run before compacting", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsAbort);
  await sendPrompt(page, prompts.steerStart);
  await expect(page.getByRole("button", { name: "Abort running Pi" })).toBeVisible();

  const composer = page.getByLabel("Message to Pi");
  await composer.fill("/compact");
  await page.locator(".prompt-form").evaluate((form) => form.requestSubmit());
  await expect(page.locator('[data-pending-compaction="true"]')).toBeVisible();
  await expectRunFinished(page);
});

test("shows login guidance without steering an active run", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsAbort);
  await sendPrompt(page, prompts.steerStart);

  const abort = page.getByRole("button", { name: "Abort running Pi" });
  await expect(abort).toBeVisible();
  await sendPrompt(page, "/login anthropic");
  await expect(message(page, "gateway", "restart the Gripi gateway")).toBeVisible();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await expect(abort).toBeVisible();
  await abort.click();
  await expectRunFinished(page);

  await page.route("**/prompt", async (route) => {
    if (route.request().postData()?.includes("/login xai")) await new Promise((resolve) => setTimeout(resolve, 800));
    await route.continue();
  });
  await sendPrompt(page, prompts.standard);
  await expect(abort).toBeVisible();
  const delayedGuidance = page.waitForResponse((response) => response.request().postData()?.includes("/login xai"));
  await sendPrompt(page, "/login xai");
  await expect(abort).toBeHidden();
  await delayedGuidance;
  await expectRunFinished(page);
});

test("keep sidebar metadata refreshes fast while an active run is deferred", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsSteer);
  await sendPrompt(page, prompts.steerStart);
  const abort = page.getByRole("button", { name: "Abort running Pi" });
  await expect(abort).toBeVisible();

  const sidebar = page.locator(".session-sidebar");
  await expect(sidebar).toHaveAttribute("data-sidebar-metadata-deferred", "");
  await abort.click();
  await expectRunFinished(page);
  await expect(sidebar).not.toHaveAttribute("data-sidebar-metadata-deferred", "");
});

test("mark a final reply read without a sidebar refresh", async ({ page }) => {
  await page.goto("/");
  const otherSessionUrl = page.url();
  await selectSession(page, sessions.markRead);
  const sessionOnlyUrl = new URL(page.url());
  sessionOnlyUrl.searchParams.set("session_only", "1");
  await page.goto(sessionOnlyUrl.toString());

  const liveOutput = page.locator("#live-output");
  const initialCount = Number(await liveOutput.getAttribute("data-assistant-response-count"));
  const markReadResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/sessions/mark_read");
  await sendPrompt(page, prompts.standard);
  await expect(message(page, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(page);

  const response = await markReadResponse;
  expect(response.status()).toBe(204);
  const body = new URLSearchParams(response.request().postData());
  expect(body.get("assistant_response_count")).toBe(String(initialCount + 1));
  await expect(liveOutput).toHaveAttribute("data-assistant-response-count", String(initialCount + 1));

  await page.goto(otherSessionUrl);
  const sessionLink = page.locator("a.session", { hasText: sessions.markRead });
  await expect(sessionLink).not.toHaveClass(/unread/);
});

test("a window left open without focus keeps a finished reply unread until it gets focus", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await selectSession(page, sessions.history);
  const elsewhereUrl = page.url();
  const link = page.locator("a.session", { hasText: sessions.unfocusedRead });
  const expectUnreadElsewhere = async (unread) => {
    await page.goto(elsewhereUrl);
    if (unread) await expect(link).toHaveClass(/\bunread\b/);
    else await expect(link).not.toHaveClass(/\bunread\b/);
  };

  // Another computer, still showing the session on screen while its window has no focus.
  const unattended = await page.context().newPage();
  await unattended.addInitScript(() => { document.hasFocus = () => window.gripiTestFocused === true; });
  await unattended.goto(elsewhereUrl);
  await selectSession(unattended, sessions.unfocusedRead);
  const unattendedLink = unattended.locator("a.session", { hasText: sessions.unfocusedRead });
  const responseCount = Number(await unattendedLink.getAttribute("data-assistant-response-count"));
  await sendPrompt(unattended, prompts.standard);
  await expect(message(unattended, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(unattended);
  // Its sidebar refreshes have seen the reply.
  await expect(unattendedLink).toHaveAttribute("data-assistant-response-count", String(responseCount + 1), { timeout: 15_000 });
  await expectUnreadElsewhere(true);

  // So has a background refresh of its conversation.
  let missed = true;
  await unattended.route(/\/events(?:\?|$)/, (route) => {
    if (!missed) return route.continue();
    missed = false;
    return route.fulfill({ json: { events: [], last_seq: 0, missed: true } });
  });
  await unattended.waitForResponse((response) => new URL(response.url()).pathname === "/session_fragment", { timeout: 15_000 });
  await expectUnreadElsewhere(true);

  // And its reload after a gateway restart.
  let restarted = false;
  await unattended.route(/\/gateway-update\/check$/, (route) => {
    if (restarted) return route.continue();
    restarted = true;
    return route.fulfill({ json: { state: "up_to_date", instanceId: "restarted-instance" } });
  });
  const reloaded = unattended.waitForEvent("load");
  await unattended.evaluate(() => window.dispatchEvent(new Event("online")));
  await reloaded;
  await expect(unattended.getByRole("heading", { level: 1, name: sessions.unfocusedRead })).toBeVisible();
  await expect(unattended).not.toHaveURL(/mark_read/);
  await expectUnreadElsewhere(true);

  const markedRead = unattended.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/sidebar" && !url.searchParams.has("mark_read");
  });
  await unattended.evaluate(() => {
    window.gripiTestFocused = true;
    window.dispatchEvent(new Event("focus"));
  });
  await markedRead;
  await expectUnreadElsewhere(false);
  await unattended.close();
});

test("show an active run in the sidebar and abort it", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.controlsAbort);
  await sendPrompt(page, prompts.abortStart);

  const activeSession = page.locator(".session-row", { hasText: sessions.controlsAbort });
  // Hovering a row hides its running indicator.
  await page.mouse.move(900, 400);
  await expect(activeSession.locator(".session-running-indicator")).toBeVisible();
  await selectSession(page, sessions.marker);
  await expect(activeSession.locator(".session-running-indicator")).toBeVisible();
  await selectSession(page, sessions.controlsAbort);

  const abort = page.getByRole("button", { name: "Abort running Pi" });
  await expect(abort).toBeVisible();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  // The row shows Pi's spinner, which turns in step with the editor's.
  const spinners = () => page.evaluate(() => [".composer-state", ".session-row .session-running-indicator"].map((selector) => getComputedStyle(document.querySelector(selector), "::before").content));
  const [frame, rowFrame] = await spinners();
  expect(frame).toMatch(/^"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]"/);
  expect(rowFrame).toBe(frame);
  await expect.poll(async () => (await spinners())[1]).not.toBe(frame);
  await abort.click();
  await expectRunFinished(page);
  await expect(activeSession.locator(".session-running-indicator")).toHaveCount(0);
  await expect(message(page, "assistant", replies.aborted)).toHaveCount(0);
});
