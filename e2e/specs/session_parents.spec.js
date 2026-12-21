import { expect, test as base } from "@playwright/test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { prompts, replies, sessions } from "../support/contract.mjs";
import { expectRunFinished, sendPrompt } from "../support/ui.mjs";

const run = promisify(execFile);
const gripi = (...args) => run(process.env.GRIPI_E2E_GRIPI, args, { env: { ...process.env, GRIPI_SOCKET_PATH: process.env.GRIPI_E2E_SOCKET_PATH } });

const test = base.extend({
  subSessionCount: [3, { option: true }],
  // A conversation and the sub-sessions that gripi link put under it, all copies of the seed session. They are
  // recent, so that the sidebar lists them.
  linked: async ({ page, subSessionCount }, use) => {
    await page.goto("/?show_all_sessions=1");
    const seedLink = page.getByRole("link", { name: new RegExp(sessions.marker) });
    const seedPath = new URL(await seedLink.getAttribute("href"), page.url()).searchParams.get("session");
    const entries = (await readFile(seedPath, "utf8")).trim().split("\n").map(JSON.parse);
    for (const entry of entries) {
      if (entry.timestamp) entry.timestamp = new Date().toISOString();
      if (typeof entry.message?.timestamp === "number") entry.message.timestamp = Date.now();
    }
    const copies = [];
    for (const role of ["Parent", ...Array.from({ length: subSessionCount }, (_, index) => `Sub${index + 1}`)]) {
      const id = randomUUID();
      const file = path.join(path.dirname(seedPath), `${role.toLowerCase()}-${id}.jsonl`);
      const title = `E2E ${role} ${id.slice(0, 8)}`;
      entries[0].id = id;
      entries.find((entry) => entry.type === "session_info").name = title;
      await writeFile(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
      copies.push({ file, title });
    }
    const [parent, ...workers] = copies;
    try {
      // gripi link finds the sessions once the gateway has listed the new files.
      for (const worker of workers) await expect(async () => { await gripi("link", worker.file, parent.file); }).toPass();
      await use({ parent, workers });
    } finally {
      await Promise.all(copies.map(({ file }) => unlink(file)));
    }
  },
});

const row = (page, session) => page.locator(`.session-row[data-session-path="${session.file}"]`);
const toggle = (page, session) => row(page, session).locator("[data-worker-fold-toggle]");
const workerFold = (page, session) => page.locator(`[data-worker-fold="${session.file}"]`);

for (const touch of [false, true]) {
  test.describe(touch ? "mobile touch" : "desktop", () => {
    test.use(touch ? { viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true } : {});

    const press = (locator) => (touch ? locator.tap() : locator.click());
    async function openSidebar(page, session) {
      await page.goto(`/?session=${encodeURIComponent(session.file)}`);
      if (touch) {
        await page.locator('label[aria-label="Open sessions"]').tap();
        // Row hit tests need the drawer to have finished sliding in.
        await expect(page.locator(".session-sidebar")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
      }
    }

    test("sub-sessions fit in the parent row, open on the first tap, stay open and fold again from after them", async ({ page, linked }, testInfo) => {
      await page.clock.install();
      await openSidebar(page, linked.parent);
      const parentRow = row(page, linked.parent);
      const summary = toggle(page, linked.parent);
      const fold = workerFold(page, linked.parent);
      const hide = fold.getByRole("button", { name: "Hide sub-sessions" });
      const tally = parentRow.locator(".worker-tally");
      await expect(summary).toHaveAccessibleName(/Sub-sessions: 3 done/);
      const dots = tally.locator("i.done:visible");
      await expect(dots).toHaveCount(3);
      await expect(dots.first()).toHaveCSS("border-radius", "50%");
      await expect(tally).toHaveText("");
      await expect(fold).toBeHidden();
      for (const worker of linked.workers) await expect(row(page, worker)).toBeHidden();
      // A folded family takes exactly as much space as a normal session.
      const ordinary = page.locator(".sessions-list > .session-row:not(.is-worker, :has([data-worker-fold-toggle], .session-fork-indicator))").first();
      const layout = (row) => row.evaluate((element) => {
        const title = element.querySelector(".session-content").getBoundingClientRect();
        const time = element.querySelector(".session-meta").getBoundingClientRect();
        return [element.offsetHeight, title.left, title.width + time.width];
      });
      expect(await layout(parentRow)).toEqual(await layout(ordinary));
      const initials = await parentRow.locator(".project-monogram").boundingBox();
      const title = await parentRow.locator(".session-title").boundingBox();
      const dot = await dots.first().boundingBox();
      expect(dot.x).toBeLessThan(initials.x + initials.width);
      expect(dot.y).toBeGreaterThanOrEqual(initials.y + initials.height);
      expect((await dots.last().boundingBox()).x + dot.width).toBeLessThan(title.x);

      await press(summary);
      await expect(tally).toBeHidden();
      for (const worker of linked.workers) await expect(row(page, worker)).toBeVisible();
      await expect(hide).toHaveText("hide");
      await expect(hide).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      expect(await hide.evaluate((element) => [element.previousElementSibling.classList.contains("is-worker"), element.nextElementSibling])).toEqual([true, null]);
      const workerRow = row(page, linked.workers[0]);
      await expect(workerRow).toHaveClass(/\bis-worker\b/);
      await expect(workerRow.locator(".session-project")).toBeHidden();
      // Lower than a normal row, yet still easy to tap on a phone.
      const [workerBox, hideBox, parentBox] = await Promise.all([workerRow.boundingBox(), hide.boundingBox(), parentRow.boundingBox()]);
      expect(workerBox.height).toBeCloseTo(touch ? 40 : 28.8, 0);
      expect(hideBox.height).toBeCloseTo(workerBox.height, 0);
      expect(hideBox.width).toBeCloseTo(workerBox.width, 0);
      expect(workerBox.height).toBeLessThan(parentBox.height);
      expect(workerBox.x).toBeGreaterThan(parentBox.x);

      // The sidebar redraws itself every ten seconds.
      await fold.evaluate((element) => { element.dataset.drawnBefore = ""; });
      await page.clock.runFor(11_000);
      await expect(page.locator("[data-drawn-before]")).toHaveCount(0);
      await expect(fold).toBeVisible();
      await workerRow.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath("sub-sessions.png") });

      await press(hide);
      await expect(tally).toBeVisible();
      for (const worker of linked.workers) await expect(row(page, worker)).toBeHidden();
      await press(summary);

      // Opening one redraws the sidebar too.
      await press(workerRow.locator("a.session"));
      await expect(page.getByRole("heading", { level: 1, name: linked.workers[0].title })).toBeVisible();
      await expect(summary).toHaveAttribute("aria-expanded", "true");
    });

    test.describe("past ten sub-sessions", () => {
      test.use({ subSessionCount: 12 });

      test("only the first ten unfold, with a more line under them that shows the rest on the first tap until they fold again", async ({ page, linked }) => {
        await page.clock.install();
        await openSidebar(page, linked.parent);
        const parentFold = workerFold(page, linked.parent);
        const tally = row(page, linked.parent).locator(".worker-tally");
        await expect(tally.locator("i:visible")).toHaveCount(0);
        await expect(tally.locator("span")).toHaveText("12");
        await expect(tally.locator("span")).toBeVisible();
        await expect(tally).toHaveAttribute("title", "Sub-sessions: 12 done");
        const visibleRows = parentFold.locator(".session-row").filter({ visible: true });
        const more = parentFold.getByRole("button", { name: "Show 2 more sub-sessions" });
        const hide = parentFold.getByRole("button", { name: "Hide sub-sessions" });
        await press(toggle(page, linked.parent));
        await expect(visibleRows).toHaveCount(10);
        await expect(more).toHaveText("2 more");
        expect(await more.evaluate((element) => [element.previousElementSibling.checkVisibility(), element.nextElementSibling.checkVisibility()])).toEqual([true, false]);
        const [moreBox, rowBox] = await Promise.all([more.boundingBox(), visibleRows.last().boundingBox()]);
        expect(moreBox.height).toBeCloseTo(rowBox.height, 0);
        await more.scrollIntoViewIfNeeded();
        await page.screenshot({ path: test.info().outputPath("more-sub-sessions.png") });

        await press(more);
        await expect(visibleRows).toHaveCount(12);
        await expect(more).toBeHidden();
        // The sidebar redraws itself every ten seconds.
        await parentFold.evaluate((element) => { element.dataset.drawnBefore = ""; });
        await page.clock.runFor(11_000);
        await expect(page.locator("[data-drawn-before]")).toHaveCount(0);
        await expect(visibleRows).toHaveCount(12);

        await press(hide);
        await press(toggle(page, linked.parent));
        await expect(visibleRows).toHaveCount(10);
        await expect(more).toBeVisible();
      });
    });

    test("pressing the current parent title opens and closes its sub-sessions", async ({ page, linked }) => {
      await openSidebar(page, linked.parent);
      const title = row(page, linked.parent).locator(".session-title");
      const control = toggle(page, linked.parent);
      await press(title);
      await expect(control).toHaveAttribute("aria-expanded", "true");
      await expect(row(page, linked.workers[0])).toBeInViewport();
      await press(title);
      await expect(workerFold(page, linked.parent)).toBeHidden();
      await expect(title).toBeInViewport();
    });

    test("the open sub-session stays listed though it is done", async ({ page, linked }) => {
      const [open] = linked.workers;
      await openSidebar(page, open);
      await expect(row(page, open).locator("a.session.selected")).toBeVisible();
      expect(await row(page, linked.parent).evaluate((element) => element.nextElementSibling?.dataset.sessionPath)).toBe(open.file);
      const control = toggle(page, linked.parent);
      const marker = row(page, open).locator(".worker-marker");
      await expect(marker).toBeHidden();
      await expect(control).toHaveAccessibleName(/Sub-sessions: 2 done/);
      const parent = row(page, linked.parent);
      const initials = await parent.locator(".project-monogram").boundingBox();
      const button = await control.boundingBox();
      expect(button.width).toBeGreaterThanOrEqual(40);
      const point = { x: initials.x + initials.width / 2 - button.x, y: button.height / 2 };
      if (touch) await control.tap({ position: point });
      else await control.click({ position: point });
      await expect(control).toHaveAttribute("aria-expanded", "true");
      await expect(workerFold(page, linked.parent).locator(".session-row:visible")).toHaveCount(2);
      await expect(marker).toBeVisible();
      await press(control.locator("svg"));
      await expect(marker).toBeHidden();
      await expect(control).toHaveAttribute("aria-expanded", "false");
      await expect(row(page, open).locator("a.session.selected")).toBeVisible();
      await press(parent.locator(".session-title"));
      await expect(page.getByRole("heading", { level: 1, name: linked.parent.title })).toBeVisible();
      await expect(control).toHaveAccessibleName(/Sub-sessions: 3 done/);
      await expect(control).toHaveAttribute("aria-expanded", "false");
    });

    test("running sub-sessions show green dashes without expanding the parent row", async ({ page, linked }) => {
      await openSidebar(page, linked.parent);
      const parent = row(page, linked.parent);
      const summary = toggle(page, linked.parent);
      const chevron = summary.locator("svg");
      const initialHeight = (await parent.boundingBox()).height;
      const running = linked.workers.slice(0, 2);
      try {
        for (const worker of running) await gripi("send", worker.file, prompts.abortStart);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(summary).toHaveAccessibleName(/Sub-sessions: 2 running · 1 done/);
        await expect(chevron).toHaveCSS("color", "rgb(181, 189, 104)");
        await expect(workerFold(page, linked.parent)).toBeHidden();
        expect((await parent.boundingBox()).height).toBe(initialHeight);
        const title = await parent.locator(".session-title").boundingBox();
        const dash = await parent.locator(".worker-tally .running").last().boundingBox();
        expect(dash.width).toBeGreaterThan(dash.height);
        expect(dash.y).toBeGreaterThanOrEqual(title.y + title.height);

        await press(summary);
        if (!touch) await page.mouse.move(0, 0);
        await expect(chevron).toHaveCSS("color", "rgb(181, 189, 104)");
        for (const worker of running) {
          const marker = row(page, worker).locator(".worker-marker");
          await expect(marker).toHaveCSS("background-color", "rgb(181, 189, 104)");
          const box = await marker.boundingBox();
          expect(box.width).toBe(dash.width);
          const workerTitle = await row(page, worker).locator(".session-title").boundingBox();
          expect(box.x + box.width).toBeLessThan(workerTitle.x);
        }
        await expect(row(page, linked.workers[2]).locator(".worker-marker")).toHaveCSS("background-color", "rgb(128, 128, 138)");
      } finally {
        for (const worker of running) await gripi("stop", worker.file);
      }
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(chevron).toHaveCSS("color", "rgb(144, 144, 153)");
      await expect(workerFold(page, linked.parent).locator(".worker-marker.running")).toHaveCount(0);
    });

    test("a sub-session waiting for input is counted and folds first", async ({ page, linked }) => {
      const running = linked.workers[2];
      // It runs until someone answers its dialog.
      await gripi("send", running.file, prompts.extension);
      try {
        await gripi("send", linked.workers[0].file, prompts.abortStart);
        await openSidebar(page, linked.parent);
        const summary = toggle(page, linked.parent);
        await expect(summary).toHaveAccessibleName(/Sub-sessions: 1 waiting · 1 running · 1 done/);
        await expect(row(page, linked.parent).locator(".worker-tally i").first()).toHaveCSS("background-color", "rgb(240, 198, 116)");
        await expect(row(page, running)).toBeHidden();
        await page.screenshot({ path: test.info().outputPath("waiting-folded.png") });

        await press(summary);
        // Hover would swap the label for the row's controls.
        if (!touch) await page.mouse.move(0, 0);
        await expect(row(page, running).locator(".worker-marker")).toHaveCSS("background-color", "rgb(240, 198, 116)");
        const guide = await row(page, running).locator("a.session").evaluate((link) => getComputedStyle(link, "::before").borderLeftColor);
        expect(guide).toBe("rgb(181, 189, 104)");
        await expect(row(page, running).getByText("input", { exact: true })).toBeVisible();
        await expect(row(page, running).getByRole("link")).toHaveAccessibleName(/Waiting for input/);
        await page.screenshot({ path: test.info().outputPath("waiting-sub-session.png") });
        await expect(workerFold(page, linked.parent).locator(".session-row").first()).toHaveAttribute("data-session-path", running.file);
      } finally {
        await gripi("stop", running.file);
        await gripi("stop", linked.workers[0].file);
      }
      await expect(row(page, running).locator(".session-meta")).not.toHaveText("input");
    });

    test("an unread sub-session has an orange dot and a bold title until it is opened", async ({ page, linked }) => {
      const [unread] = linked.workers;
      // Unlike its parent's, a message of the user's own leaves a reply to read.
      await gripi("send", unread.file, prompts.standard);
      await expect(async () => {
        const { stdout } = await gripi("list", "--json");
        expect(JSON.parse(stdout).find((session) => session.path === unread.file)).toMatchObject({ state: "idle", unread: true });
      }).toPass();
      await openSidebar(page, linked.parent);
      const summary = toggle(page, linked.parent);
      await expect(summary).toHaveAccessibleName(/Sub-sessions: 1 unread · 2 done/);
      await expect(row(page, linked.parent).locator(".worker-tally i.unread")).toHaveCSS("background-color", "rgb(255, 90, 31)");

      await press(summary);
      await expect(row(page, unread).locator(".worker-marker")).toHaveCSS("background-color", "rgb(255, 90, 31)");
      const link = row(page, unread).locator("a.session");
      await expect(link).toHaveClass(/\bunread\b/);
      await expect(link.locator(".session-title")).toHaveCSS("font-weight", "700");
      await press(link);
      await expect(page.getByRole("heading", { level: 1, name: unread.title })).toBeVisible();
      await openSidebar(page, linked.parent);
      await expect(summary).toHaveAccessibleName(/Sub-sessions: 3 done/);
    });

    test("a pinned parent folds its sub-sessions too", async ({ page, linked }) => {
      await gripi("pin", linked.parent.file);
      try {
        await openSidebar(page, linked.parent);
        const summary = toggle(page.locator(".pinned-sessions-list"), linked.parent);
        await expect(summary).toHaveAccessibleName(/Sub-sessions: 3 done/);
        await press(summary);
        for (const worker of linked.workers) await expect(row(page, worker)).toBeVisible();
      } finally {
        await gripi("unpin", linked.parent.file);
      }
    });
  });
}

test("keyboard focus stays on the disclosure and returns there from the hide line", async ({ page, linked }) => {
  await page.goto(`/?session=${encodeURIComponent(linked.parent.file)}`);
  const fold = workerFold(page, linked.parent);
  const control = toggle(page, linked.parent);
  await control.press("Enter");
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(control).toBeFocused();
  await expect(fold).toBeHidden();

  await page.keyboard.press("Space");
  await expect(fold).toBeVisible();
  await fold.getByRole("button", { name: "Hide sub-sessions" }).press("Enter");
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute("aria-expanded", "false");
});

test.describe("past ten sub-sessions", () => {
  test.use({ subSessionCount: 12 });

  test("a running sub-session moves into the tally on refresh without losing focus or scroll", async ({ page, linked }) => {
    await page.goto(`/?session=${encodeURIComponent(linked.parent.file)}`);
    const control = toggle(page, linked.parent);
    const tally = row(page, linked.parent).locator(".worker-tally");
    const sidebar = page.locator(".session-sidebar-content");
    await expect(control).toHaveAccessibleName(/Sub-sessions: 12 done/);
    await control.focus();
    await sidebar.evaluate((list) => { list.scrollTop = 36; });
    const last = await workerFold(page, linked.parent).locator(".session-row").last().getAttribute("data-session-path");
    await gripi("send", last, prompts.abortStart);
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(control).toHaveAccessibleName(/Sub-sessions: 1 running · 11 done/);
      await expect(control).toHaveAttribute("title", /Sub-sessions: 1 running · 11 done/);
      await expect(control).toBeFocused();
      await expect(sidebar).toHaveJSProperty("scrollTop", 36);
      const total = tally.locator("span");
      await expect(total).toHaveText("12");
      const running = tally.locator("i:visible");
      await expect(running).toHaveCount(1);
      const count = await total.boundingBox();
      const title = await row(page, linked.parent).locator(".session-title").boundingBox();
      const parent = await row(page, linked.parent).boundingBox();
      expect((await running.boundingBox()).x).toBeLessThan(count.x);
      expect(count.y).toBeGreaterThanOrEqual(title.y + title.height);
      expect(count.y + count.height).toBeLessThanOrEqual(parent.y + parent.height);
      await expect(running).toHaveCSS("background-color", "rgb(181, 189, 104)");
      await expect(running).not.toHaveCSS("animation-name", "none");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(running).toHaveCSS("animation-name", "none");
    } finally {
      await gripi("stop", last);
    }
  });

  test("the keyboard focus stays on the more line as the sidebar redraws, and moves to the first sub-session that it shows", async ({ page, linked }) => {
    await page.goto(`/?session=${encodeURIComponent(linked.parent.file)}`);
    const fold = workerFold(page, linked.parent);
    await toggle(page, linked.parent).focus();
    await page.keyboard.press("Enter");
    const more = fold.getByRole("button", { name: "Show 2 more sub-sessions" });
    await more.focus();

    // Focus redraws the sidebar at once.
    await fold.evaluate((element) => { element.dataset.drawnBefore = ""; });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[data-drawn-before]")).toHaveCount(0);
    await expect(more).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(fold.locator(".session-row").nth(10).locator("a.session")).toBeFocused();
  });

  test("as the sidebar redraws, the focus moves to the more line from a sub-session that went behind it, and to the hide line once the more line goes", async ({ page, linked }) => {
    await page.goto(`/?session=${encodeURIComponent(linked.parent.file)}`);
    const fold = workerFold(page, linked.parent);
    const rows = fold.locator(".session-row");
    const more = fold.getByRole("button", { name: "Show 2 more sub-sessions" });
    // Focus redraws the sidebar at once.
    const redraw = async () => {
      await fold.evaluate((element) => { element.dataset.drawnBefore = ""; });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.locator("[data-drawn-before]")).toHaveCount(0);
    };
    await toggle(page, linked.parent).focus();
    await page.keyboard.press("Enter");
    await rows.nth(9).locator("a.session").focus();

    // A sub-session behind the more line that starts running moves first, and pushes the tenth behind the line.
    const running = await rows.nth(10).getAttribute("data-session-path");
    await gripi("send", running, prompts.extension);
    try {
      await expect(async () => {
        await redraw();
        await expect(rows.first()).toHaveAttribute("data-session-path", running, { timeout: 0 });
      }).toPass();
      await expect(more).toBeFocused();
    } finally {
      await gripi("stop", running);
    }

    // Pinned sub-sessions leave the fold, so the rest fit in ten.
    const pinned = await rows.evaluateAll((elements) => elements.slice(0, 2).map((element) => element.dataset.sessionPath));
    for (const path of pinned) await gripi("pin", path);
    try {
      await expect(async () => {
        await redraw();
        await expect(fold.locator("[data-worker-fold-more]")).toHaveCount(0, { timeout: 0 });
      }).toPass();
      await expect(fold.getByRole("button", { name: "Hide sub-sessions" })).toBeFocused();
    } finally {
      for (const path of pinned) await gripi("unpin", path);
    }
  });

  test("a Shift+click range leaves out the sub-sessions behind the more line", async ({ page, linked }) => {
    await page.goto(`/?session=${encodeURIComponent(linked.parent.file)}`);
    const fold = workerFold(page, linked.parent);
    await toggle(page, linked.parent).click();
    const tenth = fold.locator(".session-row").nth(9);
    const nextPath = await page.evaluate((parentPath) => {
      const rows = [...document.querySelectorAll(".sessions-list .session-row:not(.is-worker)")];
      return rows[rows.findIndex((row) => row.dataset.sessionPath === parentPath) + 1].dataset.sessionPath;
    }, linked.parent.file);

    await tenth.locator("a.session").click({ modifiers: ["ControlOrMeta"] });
    await page.locator(`.session-row[data-session-path="${nextPath}"] a.session`).click({ modifiers: ["Shift"] });
    const marked = () => page.locator(".session-sidebar .session-row.is-marked").evaluateAll((elements) => elements.map((element) => element.dataset.sessionPath));
    await expect.poll(marked).toEqual([await tenth.getAttribute("data-session-path"), nextPath]);
  });
});

test("an open sub-session notifies of the user's own turns, not of those that its parent started or joined", async ({ page, linked }) => {
  await page.addInitScript(() => {
    window.replyNotifications = [];
    document.hasFocus = () => false;
    localStorage.removeItem("gripi:notifications-disabled");
    window.gripiElectron = { showNotification: async (notification) => window.replyNotifications.push(notification) };
  });
  const [open] = linked.workers;
  // As the parent's bash tool runs it, gripi sends as the parent, which gets a report of the turn instead.
  const fromParent = (...args) => run(process.env.GRIPI_E2E_GRIPI, args, { env: { ...process.env, GRIPI_SOCKET_PATH: process.env.GRIPI_E2E_SOCKET_PATH, PI_SESSION_FILE: linked.parent.file } });
  // The sidebar notifies of the turns that the gateway finished since it last drew, and focus redraws it at once.
  const notified = (session) => page.evaluate((tag) => {
    window.dispatchEvent(new Event("focus"));
    return window.replyNotifications.filter((notification) => notification.tag === tag).map((notification) => notification.body);
  }, `gripi-final-reply:${session.file}`);
  await page.goto(`/?session=${encodeURIComponent(open.file)}`);
  await expect(page.locator("#live-output")).toBeAttached();

  // The parent's reply to the report notifies, so the turn has ended by then.
  await fromParent("send", open.file, prompts.standard);
  await expect.poll(() => notified(linked.parent)).toHaveLength(1);
  await expectRunFinished(page);

  // A turn that the page started is the parent's too once the parent joins it.
  await sendPrompt(page, prompts.followUpStart);
  await expect(async () => {
    const { stdout } = await gripi("list", "--json");
    expect(JSON.parse(stdout).find((session) => session.path === open.file)).toMatchObject({ state: "working" });
  }).toPass();
  await fromParent("send", open.file, prompts.followUpMessage);
  await expect.poll(() => notified(linked.parent)).toHaveLength(2);
  await expectRunFinished(page);

  // Only the user's own turn notifies.
  await sendPrompt(page, prompts.standard);
  await expect.poll(() => notified(open)).toEqual([replies.standard]);
});
