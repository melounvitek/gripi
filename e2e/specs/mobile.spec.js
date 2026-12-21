import { expect, test } from "@playwright/test";
import { mobileSubagents, nativeBash, prompts, replies, sessions, tool } from "../support/contract.mjs";
import { expectRunFinished, message, openActivity, sendPrompt } from "../support/ui.mjs";
import {
  activateClearQueue, attachClearQueueDraft, expectClearedQueue, expectClearQueueDraft,
  expectClearQueueRunning, expectPendingQueue, prepareClearQueue, stopClearQueueRun
} from "../support/clear_queue.mjs";

test("read images stay visible with their activity collapsed and open on the first mobile tap", async ({ page }) => {
  await page.goto(`/?session_search=${encodeURIComponent(sessions.imageRead)}`);
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.imageRead) }).tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.imageRead })).toBeVisible();
  await sendPrompt(page, prompts.imageRead);
  await expectRunFinished(page);

  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(page.getByRole("region", { name: "Active now", exact: true })).toHaveCount(0);
    const image = page.getByRole("button", { name: "View attached image full size" }).last();
    await expect(image).toBeVisible();
    await image.tap();
    const viewer = page.getByRole("dialog", { name: "Full-size image viewer" });
    await expect(viewer).toBeVisible();
    await expect.poll(() => viewer.locator("img").evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
    await viewer.getByRole("button", { name: "Close image viewer" }).tap();
    await expect(viewer).toBeHidden();
  }
});

test("slash commands complete on the first mobile tap without submitting", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ session_search: sessions.mobile })}`);
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.mobile) }).tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.mobile })).toBeVisible();
  const composer = page.getByLabel("Message to Pi");
  const modelCommand = page.locator('.command[data-command-name="model"]');
  await composer.fill("/mod");
  await expect(modelCommand).toBeVisible();
  await modelCommand.tap();
  await expect(composer).toHaveValue("/model ");
  await expect(page.getByRole("dialog", { name: "Model & thinking" })).toBeHidden();

  await composer.fill("/mod");
  await expect(modelCommand).toBeVisible();
  await composer.press("Enter");
  await expect(composer).toHaveValue("/model ");
  await expect(page.getByRole("dialog", { name: "Model & thinking" })).toBeHidden();
});

test("the model picker previews and applies on first taps without raising the keyboard", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ session_search: sessions.mobile })}`);
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.mobile) }).tap();
  const modelButton = page.getByRole("button", { name: "Open model and thinking settings" });
  await modelButton.tap();

  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  const search = dialog.getByRole("combobox", { name: "Search models" });
  await expect(dialog.getByRole("option")).toHaveCount(2);
  // A focused search field would open the keyboard over the list.
  await expect(search).not.toBeFocused();
  await dialog.getByRole("button", { name: "all" }).tap();
  await expect(dialog.getByRole("option")).toHaveCount(3);
  await expect(search).not.toBeFocused();
  // The borderless search prompt still gives a full-height tap target.
  const prompt = dialog.locator("label", { has: page.getByRole("combobox", { name: "Search models" }) });
  expect((await prompt.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await prompt.tap({ position: { x: 4, y: 4 } });
  await expect(search).toBeFocused();
  // A phone keyboard can shrink only the visual viewport, leaving the layout viewport unchanged.
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, "height", { value: 420 });
    visualViewport.dispatchEvent(new Event("resize"));
  });
  await search.fill("contract");
  const model = dialog.getByRole("option", { name: /contract-model/ });
  expect((await model.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await model.tap();
  await expect(model).toHaveAttribute("aria-selected", "true");
  await expect(modelButton).toContainText("e2e/fixture-model (medium)");
  // Closing and thinking levels are small labels, so they need a full 44px target in both directions.
  const level = dialog.getByRole("button", { name: "off", exact: true });
  for (const control of [level, dialog.getByRole("button", { name: "Close model and thinking settings" })]) {
    const bounds = await control.boundingBox();
    expect(bounds.width).toBeGreaterThanOrEqual(44);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
  }
  await level.tap();
  await expect(level).toHaveAttribute("aria-pressed", "true");
  const apply = dialog.getByRole("button", { name: "Use for session" });
  const bounds = await apply.boundingBox();
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(420);
  await apply.tap();
  await expect(dialog).toBeHidden();
  await expect(modelButton).toContainText("e2e/contract-model (off)");
});

for (const count of [6, 7]) {
  test(`${count} thinking levels have their own row and wrap on narrow phones`, async ({ page }) => {
    await page.goto("/");
    await page.route("**/sessions/model_settings?*", async (route) => {
      const settings = await (await route.fetch()).json();
      for (const model of settings.models) {
        model.thinkingLevelMap = { off: count === 6 ? null : "off", xhigh: "xhigh", max: "max" };
      }
      await route.fulfill({ json: settings });
    });
    await page.getByRole("button", { name: "Open model and thinking settings" }).tap();
    const thinking = page.locator("[data-thinking-options]");
    const levels = thinking.getByRole("button");
    await expect(levels).toHaveCount(count);
    for (const width of [416, 375, 320]) {
      await page.setViewportSize({ width, height: 800 });
      // The bottom sheet can move between measurements as the visual viewport resizes.
      const { labelBottom, rows } = await thinking.getByText("Thinking", { exact: true }).evaluate((label) => ({
        labelBottom: label.getBoundingClientRect().bottom,
        rows: Array.from(label.parentElement.querySelectorAll("button"), (button) => button.getBoundingClientRect().top),
      }));
      expect(rows[0]).toBeGreaterThanOrEqual(labelBottom);
      const wrap = width === 320 || (count === 7 && width === 375);
      expect(rows.filter((y) => y === rows[0])).toHaveLength(wrap ? count - 3 : count);
      expect(rows.at(-3)).toBe(rows.at(-1));
    }
    const max = thinking.getByRole("button", { name: "max" });
    await max.tap();
    await expect(max).toHaveAttribute("aria-pressed", "true");
  });
}

test("a short screen scrolls the model list independently of preview and actions", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 600 });
  await page.goto("/");
  await page.route("**/sessions/model_settings?*", async (route) => {
    const response = await route.fetch();
    const settings = await response.json();
    const extra = Array.from({ length: 20 }, (_, i) => ({ ...settings.models[0], id: `extra-${i}`, name: `Extra ${i}` }));
    await route.fulfill({ json: { ...settings, models: [...settings.models, ...extra], scopedModels: [] } });
  });
  await page.getByRole("button", { name: "Open model and thinking settings" }).tap();
  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  const last = dialog.getByRole("option", { name: /extra-19/ });
  await last.tap();
  await expect(dialog.getByRole("status")).toContainText("Extra 19");
  await expect(dialog.getByRole("combobox")).toBeInViewport({ ratio: 1 });
  await expect(last).toBeInViewport({ ratio: 1 });
  for (const name of ["Use for session", "Use & set Pi default"]) {
    const action = dialog.getByRole("button", { name });
    await expect(action).toBeInViewport({ ratio: 1 });
    expect((await action.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await dialog.getByRole("button", { name: "Close model and thinking settings" }).tap();
});

test("attach images opens the picker on the first mobile tap from the right of the message field", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ session_search: sessions.mobile })}`);
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.mobile) }).tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.mobile })).toBeVisible();
  const attach = page.locator('label[aria-label="Attach images"]');
  const bounds = await attach.boundingBox();
  const field = await page.getByLabel("Message to Pi").boundingBox();
  const send = await page.locator(".send-button").boundingBox();
  expect(bounds.width).toBeGreaterThanOrEqual(44);
  expect(bounds.height).toBeGreaterThanOrEqual(44);
  expect(bounds.x).toBeGreaterThanOrEqual(field.x + field.width - 1);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(send.x + 1);

  const chooserPromise = page.waitForEvent("filechooser", { timeout: 3000 });
  await attach.tap();
  const chooser = await chooserPromise;
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles({ name: "first-tap.png", mimeType: "image/png", buffer: await page.screenshot() });
  const attachment = page.locator(".attachment-tray .attachment");
  await expect(attachment).toContainText("first-tap.png");
  await attachment.getByRole("button", { name: "Remove" }).tap();
  await expect(attachment).toHaveCount(0);
});

test("Clear queue confirms on the first mobile tap with a 44px target", async ({ page }) => {
  try {
    await prepareClearQueue(page, sessions.clearQueueMobile, true);
    await attachClearQueueDraft(page);
    const clear = page.getByRole("button", { name: "Clear queue", exact: true });
    await expect(clear).toHaveText("×");
    await expect(clear).toHaveCSS("border-top-width", "0px");
    await expect(clear).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const bounds = await clear.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds.width).toBe(44);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize().width);
    const screenshot = test.info().outputPath("clear-queue-mobile.png");
    await page.screenshot({ path: screenshot });
    await test.info().attach("clear-queue-mobile", { path: screenshot, contentType: "image/png" });
    const requests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/clear_queue") requests.push(request);
    });

    await activateClearQueue(page, { accept: false, mobile: true });
    await expectPendingQueue(page);
    await expectClearQueueDraft(page);
    await expectClearQueueRunning(page);
    expect(requests).toHaveLength(0);

    const responsePromise = page.waitForResponse("**/clear_queue");
    await activateClearQueue(page, { mobile: true });
    expect((await responsePromise).status()).toBe(200);
    expect(requests).toHaveLength(1);
    await expectClearedQueue(page);
    await expectClearQueueDraft(page);
  } finally {
    await stopClearQueueRun(page);
  }
});

test("open and zoom live and persisted images on the first mobile tap", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");
  await page.locator('label[aria-label="Open sessions"]').tap();
  const session = page.getByRole("link", { name: new RegExp(sessions.imageViewer) });
  await session.tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.imageViewer })).toBeVisible();

  let releasePrompt;
  await page.route("**/prompt", async (route) => {
    await new Promise((resolve) => { releasePrompt = resolve; });
    await route.continue();
  });
  await page.locator("#image-input").setInputFiles({
    name: "mobile-image.png",
    mimeType: "image/png",
    buffer: await page.screenshot()
  });
  const prompt = "Inspect this mobile image";
  await sendPrompt(page, prompt);
  await expect.poll(() => typeof releasePrompt).toBe("function");

  const liveImage = message(page, "user", prompt).getByRole("button", { name: "View mobile-image.png full size" });
  await expect(liveImage).toBeVisible();
  await liveImage.tap();

  const viewer = page.getByRole("dialog", { name: "Full-size image viewer" });
  await expect(viewer).toBeVisible();
  await expect(viewer).not.toHaveAttribute("data-load-error", "true");
  const controls = viewer.locator("button:visible, [data-image-viewer-download]");
  const sizes = await controls.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect()).map(({ width, height }) => ({ width, height })));
  expect(sizes.every(({ width, height }) => width >= 44 && height >= 44)).toBe(true);

  const zoomValue = viewer.locator("[data-image-viewer-zoom-value]");
  const fittedZoom = Number.parseInt(await zoomValue.textContent(), 10);
  await viewer.locator("[data-image-viewer-image]").dblclick();
  await expect(zoomValue).toHaveText("100%");
  await expect(viewer).toBeVisible();
  await viewer.getByRole("button", { name: "Fit image to screen" }).tap();
  await expect(zoomValue).toHaveText(`${fittedZoom}%`);
  const zoomIn = viewer.getByRole("button", { name: "Zoom in" });
  const restingBackground = await zoomIn.evaluate((button) => getComputedStyle(button).backgroundColor);
  await zoomIn.tap();
  await expect.poll(async () => Number.parseInt(await zoomValue.textContent(), 10)).toBeGreaterThan(fittedZoom);
  // Phones keep :hover on a tapped button, which this emulation clears.
  await zoomIn.hover();
  expect(await zoomIn.evaluate((button) => {
    button.getAnimations().forEach((transition) => transition.finish());
    return getComputedStyle(button).backgroundColor;
  })).toBe(restingBackground);
  await viewer.getByRole("button", { name: "Show actual size" }).tap();
  await expect(viewer.locator("[data-image-viewer-zoom-value]")).toHaveText("100%");

  const zoomOut = viewer.getByRole("button", { name: "Zoom out" });
  await zoomOut.focus();
  for (let step = 0; step < 20 && await zoomOut.isEnabled(); step += 1) await page.keyboard.press("Enter");
  await expect(zoomValue).toHaveText(`${fittedZoom}%`);
  await expect(zoomOut).toBeDisabled();
  await expect(zoomOut).toBeFocused();

  let downloadPromise = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "Download image" }).tap();
  let download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("mobile-image.png");
  await expect(viewer).toBeVisible();

  releasePrompt();
  await expectRunFinished(page);
  await expect(viewer).toBeVisible();
  downloadPromise = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "Download image" }).tap();
  download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("mobile-image.png");
  await viewer.getByRole("button", { name: "Close image viewer" }).tap();
  await expect(viewer).toBeHidden();
  await page.setViewportSize({ width: 300, height: 700 });
  await page.reload();

  const persistedImage = message(page, "user", prompt).getByRole("button", { name: "View attached image full size" });
  await expect(persistedImage).toBeVisible();
  await persistedImage.tap();
  await expect(viewer).toBeVisible();
  const downloadBounds = await viewer.getByRole("link", { name: "Download image" }).boundingBox();
  expect(downloadBounds).not.toBeNull();
  expect(downloadBounds.x).toBeGreaterThanOrEqual(0);
  expect(downloadBounds.x + downloadBounds.width).toBeLessThanOrEqual(300);
  expect(downloadBounds.width).toBeGreaterThanOrEqual(44);
  expect(downloadBounds.height).toBeGreaterThanOrEqual(44);
  downloadPromise = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "Download image" }).tap();
  download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("image.png");
  await expect(viewer).toBeVisible();
  await viewer.locator("[data-image-viewer-stage]").tap({ position: { x: 10, y: 10 } });
  await expect(viewer).toBeHidden();
});

test("step between conversation images on the first mobile tap and with arrow keys", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.imageViewer) }).tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.imageViewer })).toBeVisible();

  const files = [];
  for (const [index, name] of ["first-image.png", "second-image.png"].entries()) {
    files.push({ name, mimeType: "image/png", buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 100 + index * 50, height: 100 } }) });
  }
  await page.locator("#image-input").setInputFiles(files);
  await expect(page.getByAltText("Attached image preview")).toHaveCount(2);
  const prompt = "Compare these mobile images";
  await sendPrompt(page, prompt);
  await expectRunFinished(page);
  // The fake Pi echoes the prompt without its images, so step through the persisted ones.
  await page.reload();

  const thumbnails = message(page, "user", prompt).getByRole("button", { name: /full size/ });
  await expect(thumbnails).toHaveCount(2);
  const sources = await thumbnails.locator("img").evaluateAll((images) => images.map((image) => image.src));
  await thumbnails.first().tap();

  const viewer = page.getByRole("dialog", { name: "Full-size image viewer" });
  const shown = viewer.locator("[data-image-viewer-image]");
  const position = viewer.locator("[data-image-viewer-position]");
  const next = viewer.getByRole("button", { name: "Next image" });
  await expect.poll(() => shown.evaluate((image) => image.src)).toBe(sources[0]);
  await expect(next).toBeEnabled();
  const restingBackground = await next.evaluate((button) => getComputedStyle(button).backgroundColor);

  await next.tap();
  await expect.poll(() => shown.evaluate((image) => image.src)).toBe(sources[1]);
  await expect.poll(() => shown.evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();
  await expect(position).toHaveText(/^(\d+) \/ \1$/);
  await next.hover();
  expect(await next.evaluate((button) => getComputedStyle(button).backgroundColor)).toBe(restingBackground);

  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => shown.evaluate((image) => image.src)).toBe(sources[0]);
  await viewer.getByRole("button", { name: "Close image viewer" }).tap();
  await expect(viewer).toBeHidden();
  await expect(thumbnails.first()).toBeFocused();
});

test("do not highlight unopened sessions on coarse pointers", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();

  expect(await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine)").matches)).toBe(false);

  const session = page.locator('.session-row[data-current="false"] a.session').first();
  const restingStyle = await session.evaluate(sessionStyle);
  await session.hover();
  await session.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));

  expect(await session.evaluate(sessionStyle)).toEqual(restingStyle);
  await expect(session).not.toHaveAttribute("aria-current", "page");
});

test("a touch that starts on a session loads nothing until it ends as a tap", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();
  const path = await page.locator('.session-row[data-current="false"]').first().getAttribute("data-session-path");
  let loads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/session_fragment" && url.searchParams.get("session") === path) loads += 1;
  });
  const session = page.locator(`.session-row[data-session-path="${path}"] a.session`);
  // Wait for the drawer to stop moving before reading where the session is.
  await session.tap({ trial: true });
  const box = await session.boundingBox();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // The touch may be the start of a scroll, and loading a session marks it read.
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(loads).toBe(0);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();

  await expect(session).toHaveAttribute("aria-current", "page");
  expect(loads).toBe(1);
});

test("the notification bell fits a 320px drawer header and toggles on the first mobile tap", async ({ page }) => {
  await page.addInitScript(() => { window.gripiElectron = { showNotification: async () => {} }; });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();
  const sidebar = page.getByRole("complementary", { name: "Sessions" });
  await expect(sidebar).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");

  const bell = sidebar.getByRole("button", { name: /notifications/i });
  await expect(bell).toHaveAccessibleName("Notifications on — click to disable");
  const [logo, bounds, close, drawer] = await Promise.all([sidebar.getByRole("img", { name: "Gripi" }), bell, sidebar.getByLabel("Close sessions"), sidebar].map((part) => part.boundingBox()));
  expect([bounds.width, bounds.height]).toEqual([44, 44]);
  expect(bounds.x).toBeGreaterThanOrEqual(logo.x + logo.width);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(close.x);
  expect(close.x + close.width).toBeLessThanOrEqual(drawer.x + drawer.width);

  // A hover style left behind by the tap would make the bell look pressed.
  await bell.hover();
  await bell.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  await expect(bell).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await bell.tap();
  await expect(bell).toHaveAccessibleName("Notifications off — click to enable");
});

test("open selected session actions and pin from them on the first mobile tap", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();

  const currentRow = page.locator('.session-row[data-current="true"]');
  const actions = currentRow.getByRole("button", { name: /Session actions/ });
  // The Pinned heading's button needs two pinned sessions, so another one is pinned for it.
  const otherPath = await page.locator('.session-row[data-current="false"]').first().getAttribute("data-session-path");
  const pinOther = async (pinned) => expect((await page.request.post("/sessions/pin", { form: { session: otherPath, pinned: String(pinned) } })).ok()).toBe(true);
  await pinOther(true);
  // Touch rows keep Pin in the actions menu, so the row stays one line.
  for (const pinned of [true, false]) {
    await actions.tap();
    await page.getByRole("menuitem", { name: pinned ? "Pin" : "Unpin", exact: true }).tap();
    await expect(currentRow).toHaveAttribute("data-pinned", String(pinned));
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(actions).toHaveCSS("outline-style", "none");
    if (pinned) {
      // Touch devices do without new windows, so the Pinned heading's button is there but hidden.
      const openAll = page.getByRole("button", { name: "Open all", includeHidden: true });
      await expect(openAll).toHaveCount(1);
      await expect(openAll).toBeHidden();
    }
  }
  await pinOther(false);

  const indicators = currentRow.locator(".session-indicators");
  await indicators.evaluate((element) => {
    const indicator = document.createElement("span");
    indicator.className = "session-fork-indicator";
    indicator.textContent = "⑂";
    element.append(indicator);
  });
  const indicatorBounds = await indicators.locator(".session-fork-indicator").boundingBox();
  const oneLineActionBounds = await actions.boundingBox();
  expect(indicatorBounds.x + indicatorBounds.width).toBeLessThanOrEqual(oneLineActionBounds.x);
  await indicators.locator(".session-fork-indicator").evaluate((element) => element.remove());

  const title = currentRow.locator(".session-title");
  await title.evaluate((element) => { element.textContent = "Fix sidebar session deletion and native rename behavior"; });
  const titleMetrics = await title.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    truncated: element.scrollWidth > element.clientWidth,
  }));
  // Long titles stay on one line so each row keeps a compact, predictable height.
  expect(titleMetrics.height).toBeLessThanOrEqual(titleMetrics.lineHeight + 1);
  expect(titleMetrics.truncated).toBe(true);

  const bounds = await actions.boundingBox();
  const titleBounds = await title.boundingBox();
  expect(bounds).not.toBeNull();
  expect(titleBounds.x + titleBounds.width).toBeLessThanOrEqual(bounds.x);
  expect(Math.abs(titleBounds.y + titleBounds.height / 2 - bounds.y - bounds.height / 2)).toBeLessThan(1);
  expect(bounds.width).toBeGreaterThanOrEqual(44);
  expect(bounds.height).toBeGreaterThanOrEqual(44);

  await actions.tap();

  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const menuBounds = await menu.boundingBox();
  expect(menuBounds.x).toBeGreaterThanOrEqual(0);
  expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(page.viewportSize().width);
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete session…" })).toHaveAttribute("aria-disabled", "true");
  // Opening a new window misbehaves in an installed Safari web app, so touch devices do without it.
  await expect(page.getByRole("menuitem", { name: "Open in new window" })).toBeHidden();
});

test("hide the new-window header link on wide touch screens", async ({ page }) => {
  // Tablets and phones in landscape are wide enough for the link, but installed Safari web apps misbehave there too.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/");
  await expect(page.locator(".session-header-name")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open session in new window" })).toBeHidden();
});

test("keep parallel subagent order and timestamps stable on mobile", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("link", { name: new RegExp(sessions.parallelSubagentsMobile) }).tap();
  await expect(page.getByRole("heading", { level: 1, name: sessions.parallelSubagentsMobile })).toBeVisible();
  await sendPrompt(page, prompts.parallelSubagentsMobile);

  const ids = [mobileSubagents.firstCallId, mobileSubagents.secondCallId];
  const cards = page.locator(ids.map((id) => `article[data-tool-call-id="${id}"]`).join(","));
  await expect(page.locator(`article[data-tool-call-id="${mobileSubagents.firstCallId}"]`)).toContainText(mobileSubagents.firstResult);
  await expect(page.locator(`article[data-tool-call-id="${mobileSubagents.secondCallId}"]`)).toContainText(mobileSubagents.secondProgress);
  const activeState = await cards.evaluateAll((entries) => entries.map((entry) => ({
    id: entry.dataset.toolCallId,
    timestamp: entry.dataset.messageTimestamp,
    label: entry.querySelector(".message-meta")?.textContent || ""
  })));
  expect(activeState.map(({ id }) => id)).toEqual(ids);
  expect(activeState.every(({ timestamp, label }) => timestamp && label)).toBe(true);

  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: sessions.parallelSubagentsMobile })).toBeVisible();
  await expect(cards).toHaveCount(2);
  expect(await cards.evaluateAll((entries) => entries.map((entry) => ({
    id: entry.dataset.toolCallId,
    timestamp: entry.dataset.messageTimestamp,
    label: entry.querySelector(".message-meta")?.textContent || ""
  })))).toEqual(activeState);

  const stop = page.getByRole("button", { name: "Abort running Pi" });
  await expect(stop).toHaveText("stop");
  await stop.tap();
  await expectRunFinished(page);
  await expect(cards).toHaveCount(2);
});

test("keep native Tab order for coarse pointers", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ session_search: sessions.history })}`);

  await page.locator('label[aria-label="Open sessions"]').click();
  const history = page.getByRole("link", { name: new RegExp(sessions.history) });
  await history.click();
  await expect(page.getByRole("heading", { level: 1, name: sessions.history })).toBeVisible();

  await page.locator("#conversation-scroll").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Copy" })).toBeFocused();

  const composer = page.locator('textarea[name="message"]');
  await composer.focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("#image-input")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Send" })).toBeFocused();
});

test("the sidebar search field is large enough that iPhones do not zoom into it", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("button", { name: "Search sessions" }).tap();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  // iOS zooms the page when a focused field's text is smaller than 16px.
  expect(await search.evaluate((field) => Number.parseFloat(getComputedStyle(field).fontSize))).toBeGreaterThanOrEqual(16);
});

test("the sidebar filters open on the first tap just above their controls", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();
  // Taps land where the drawer ends up.
  await expect(page.locator(".session-sidebar")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  const row = page.locator(".sidebar-filter-row");
  const search = page.getByRole("button", { name: "Search sessions", exact: true });
  // Hit the extended touch target just above the visible border.
  const tapAbove = async (control) => {
    const bounds = await control.boundingBox();
    await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y - 2);
  };
  // Chromium moves taps onto a nearby button, so only a hit test shows the target beyond the small icon.
  const { x, y, width } = await search.boundingBox();
  expect(await page.evaluate(([left, top]) => !!document.elementFromPoint(left, top)?.closest("[data-sidebar-search-toggle]"), [x + width / 2, y - 6])).toBe(true);
  await expect(row).toBeHidden();
  await tapAbove(search);
  await expect(search).toHaveAttribute("aria-expanded", "true");
  await expect(row).toBeVisible();
  await tapAbove(row.locator(".project-select-trigger"));
  await expect(page.getByRole("listbox")).toBeVisible();
});

test("filter sessions while typing without closing the drawer or leaving the search field", async ({ page }) => {
  await page.goto("/");

  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("button", { name: "Search sessions" }).tap();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.evaluate((field) => { window.__searchField = field; });

  await search.pressSequentially("History");
  await expect(page.locator("[data-sidebar-filter-count]")).toBeVisible();
  await search.pressSequentially(" Desktop");

  await expect(page.locator(".sessions-list .session-row")).toHaveCount(1);
  await expect(page.getByRole("link", { name: new RegExp(sessions.history) })).toBeVisible();
  await expect(search).toHaveValue("History Desktop");
  // A re-created field would lose focus and close the phone keyboard.
  expect(await page.evaluate(() => document.activeElement === window.__searchField)).toBe(true);
  await expect(page.locator("#mobile-session-toggle")).toBeChecked();

  // Escape closes the drawer and leaves the field, which stays open while its search is on.
  await page.keyboard.press("Escape");
  await expect(page.locator("#mobile-session-toggle")).not.toBeChecked();
  await expect(search).not.toBeFocused();
  await expect(search).toHaveValue("History Desktop");
});

test("one tap asks Pi for the sessions about a search, and keeps the drawer open", async ({ page }) => {
  await page.goto("/");
  await page.locator('label[aria-label="Open sessions"]').tap();
  await page.getByRole("button", { name: "Search sessions" }).tap();
  // The fake Pi answers with the search's words, among which is the session's ID.
  await page.getByRole("searchbox", { name: "Search sessions" }).fill("e2e-mobile");
  await expect.poll(() => new URL(page.url()).searchParams.get("session_search")).toBe("e2e-mobile");

  await page.getByRole("button", { name: "ask Pi" }).tap();

  await expect(page.getByRole("link", { name: new RegExp(sessions.mobile) })).toBeVisible();
  await expect(page.getByRole("button", { name: "found by Pi" })).toBeVisible();
  await expect(page.locator("#mobile-session-toggle")).toBeChecked();
});

test("navigate and complete a conversation from the mobile session drawer", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");

  await page.locator('label[aria-label="Open sessions"]').click();
  await expect(page.getByRole("complementary", { name: "Sessions" })).toBeVisible();
  const mobileLink = page.getByRole("link", { name: new RegExp(sessions.mobile) });
  await mobileLink.click();
  await expect(page.getByRole("heading", { level: 1, name: sessions.mobile })).toBeVisible();
  await expect(page.locator("#mobile-session-toggle")).not.toBeChecked();

  const url = new URL("/notification-test", page.url()).href;
  const prompt = `Open ${url}.`;
  await sendPrompt(page, prompt);
  const userMessage = message(page, "user", prompt);
  const link = userMessage.getByRole("link", { name: url });
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "nofollow noreferrer noopener");
  const popupPromise = page.waitForEvent("popup");
  await link.tap();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(url);
  await popup.close();
  await expect(message(page, "assistant", replies.standard)).toBeVisible();
  await expectRunFinished(page);

  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: sessions.mobile })).toBeVisible();
  await expect(message(page, "user", prompt).getByRole("link", { name: url })).toBeVisible();
  await expect(message(page, "assistant", replies.standard)).toBeVisible();
});

test("keep wrapped tool output short until the first Expand tap", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");

  await page.locator('label[aria-label="Open sessions"]').click();
  await page.getByRole("link", { name: new RegExp(sessions.wrappedToolOutput) }).click();
  await expect(page.getByRole("heading", { level: 1, name: sessions.wrappedToolOutput })).toBeVisible();

  await sendPrompt(page, prompts.wrappedToolOutput);
  await expectRunFinished(page);
  const card = page.locator(".message--tool-call").filter({ hasText: `$ ${tool.wrappedCommand}` }).last();
  await openActivity(page, card, { tap: true });
  await expectWrappedOutputCollapsed(card);

  // The quiet text toggle keeps a 44px touch target, and its edge still expands on the first tap.
  const expand = card.getByRole("button", { name: "Expand" });
  const target = await expand.evaluate((button) => {
    button.scrollIntoView({ block: "center" });
    const bounds = button.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    const hits = (dx, dy) => button.contains(document.elementFromPoint(x + dx, y + dy));
    return { height: bounds.height, width: bounds.width, reach: hits(0, -21) && hits(0, 21) && hits(-(bounds.width / 2 + 7), 0) && hits(bounds.width / 2 + 7, 0), border: getComputedStyle(button).borderTopWidth, transform: getComputedStyle(button).textTransform };
  });
  expect(target.reach).toBe(true);
  expect(target.border).toBe("0px");
  expect(target.transform).toBe("none");
  await expand.tap({ position: { x: target.width / 2, y: target.height / 2 + 19 } });
  await expect(card.locator("[data-tool-output-toggle]")).toHaveAttribute("aria-expanded", "true");
  const region = card.getByRole("region", { name: "Expanded tool output" });
  await expect(region).toContainText("oldest-wrapped-output");
  await expect(region).toContainText("latest-wrapped-output");

  await page.reload();
  await openActivity(page, card, { tap: true });
  await expectWrappedOutputCollapsed(card);
});

test("cancel a native bash command on the first mobile tap", async ({ page }) => {
  await page.goto("/?show_all_sessions=1");

  await page.locator('label[aria-label="Open sessions"]').click();
  const bashMobileLink = page.getByRole("link", { name: new RegExp(sessions.bashMobile) });
  await bashMobileLink.click();
  await expect(page.getByRole("heading", { level: 1, name: sessions.bashMobile })).toBeVisible();

  await sendPrompt(page, `!${nativeBash.mobileCancel.command}`);
  const card = page.locator('article[data-role="bashExecution"]').filter({ hasText: `$ ${nativeBash.mobileCancel.command}` });
  await expect(card.getByRole("status", { name: "Shell command status" })).toContainText("running");

  await page.getByRole("button", { name: "Abort running Pi" }).tap();

  await expect(card).toHaveClass(/message--bash-cancelled/);
  await expect(card.getByRole("status", { name: "Shell command status" })).toContainText("cancelled");
  await expectRunFinished(page);
});

function sessionStyle(element) {
  const style = getComputedStyle(element);
  return { backgroundColor: style.backgroundColor, borderColor: style.borderColor };
}

async function expectWrappedOutputCollapsed(card) {
  const body = card.locator("[data-tool-output-body]");
  await expect(card.getByRole("button", { name: "Expand" })).toBeVisible();
  await expect(body).not.toContainText("oldest-wrapped-output");
  await expect(body).toContainText("latest-wrapped-output");

  const height = await body.evaluate((element) => element.getBoundingClientRect().height);
  expect(height).toBeLessThanOrEqual(300);
  expect(await textIsVisible(body, "latest-wrapped-output")).toBe(true);
}

async function textIsVisible(container, text) {
  return container.evaluate((element, expectedText) => {
    const node = [...element.querySelectorAll(".tool-output-line")]
      .map((line) => line.firstChild)
      .find((candidate) => candidate?.textContent.includes(expectedText));
    if (!node) return false;

    const start = node.textContent.indexOf(expectedText);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + expectedText.length);
    const containerRect = element.getBoundingClientRect();
    const textRect = range.getBoundingClientRect();
    return textRect.top >= containerRect.top && textRect.bottom <= containerRect.bottom;
  }, text);
}
