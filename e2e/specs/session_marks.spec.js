import { expect, test } from "@playwright/test";
import { prompts, sessions } from "../support/contract.mjs";
import { expectRunFinished, selectSession, sendPrompt, setSessionsPinned, startSession } from "../support/ui.mjs";

const markedPaths = (page) => page.locator(".session-sidebar .session-row.is-marked").evaluateAll((rows) => rows.map((row) => row.dataset.sessionPath));
const markRow = (row, modifier = "ControlOrMeta") => row.locator("a.session").click({ modifiers: [modifier] });

test("mark sessions with Ctrl+click and a range with Shift+click, without opening them", async ({ page, context }) => {
  await page.goto("/");
  const url = page.url();
  const otherRows = page.locator('.session-sidebar .session-row[data-current="false"]');
  const pinnedPath = await otherRows.first().getAttribute("data-session-path");
  await setSessionsPinned(page, [pinnedPath], true);
  const pinnedRow = page.locator(".pinned-sessions-list .session-row").first();
  const listRow = page.locator('.sessions-list .session-row[data-current="false"]').nth(2);

  await markRow(listRow);
  await expect(listRow).toHaveClass(/\bis-marked\b/);
  await markRow(listRow);
  await expect(listRow).not.toHaveClass(/\bis-marked\b/);

  // A range runs in sidebar order, from the pinned section into the session list.
  await markRow(pinnedRow);
  await markRow(listRow, "Shift");
  const rows = await page.locator(".session-sidebar .session-row").evaluateAll((rows) => rows.map((row) => row.dataset.sessionPath));
  const listPath = await listRow.getAttribute("data-session-path");
  const range = rows.slice(rows.indexOf(pinnedPath), rows.indexOf(listPath) + 1);
  expect(range.length).toBeGreaterThan(3);
  await expect.poll(() => markedPaths(page)).toEqual(range);
  expect(context.pages()).toHaveLength(1);
  await expect(page).toHaveURL(url);

  // Marks outlive the sidebar redrawing itself.
  const unmarkedRow = page.locator('.sessions-list .session-row:not(.is-marked)').last();
  const unmarkedPath = await unmarkedRow.getAttribute("data-session-path");
  await setSessionsPinned(page, [unmarkedPath], true);
  await expect.poll(() => markedPaths(page)).toEqual(range);

  // Escape while typing leaves the marks alone.
  await page.getByLabel("Message to Pi").focus();
  await page.keyboard.press("Escape");
  await expect.poll(() => markedPaths(page)).toEqual(range);
  // Escape on a session clears them, also once the sidebar redraws after the Ctrl+click.
  await markRow(listRow);
  await page.locator(".session-sidebar").evaluate((sidebar) => { sidebar.dataset.beforeRedraw = ""; });
  await expect(page.locator(".session-sidebar[data-before-redraw]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect.poll(() => markedPaths(page)).toEqual([]);

  for (const session of [pinnedPath, unmarkedPath]) {
    expect((await page.request.post("/sessions/pin", { form: { session, pinned: "false" } })).ok()).toBe(true);
  }
});

test("a plain click opens a session and clears the marks", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator('.sessions-list .session-row[data-current="false"]');
  await markRow(rows.nth(0));
  await markRow(rows.nth(1));
  await expect.poll(() => markedPaths(page)).toHaveLength(2);

  const name = await rows.nth(2).getAttribute("data-session-name");
  await rows.nth(2).locator("a.session").click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect.poll(() => markedPaths(page)).toEqual([]);
});

test("pin and unpin all marked sessions from the menu of one of them", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator('.sessions-list .session-row[data-current="false"]');
  const paths = [await rows.nth(0).getAttribute("data-session-path"), await rows.nth(1).getAttribute("data-session-path")];
  const row = (path) => page.locator(`.session-sidebar .session-row[data-session-path="${path}"]`);
  await markRow(row(paths[0]));
  await markRow(row(paths[1]));

  await row(paths[1]).locator("a.session").click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu).toContainText("2 sessions");
  await expect(menu.getByRole("menuitem")).toHaveText(["Pin", "Open in new windows", "Delete sessions…"]);
  await menu.getByRole("menuitem", { name: "Pin" }).click();
  for (const path of paths) await expect(row(path)).toHaveAttribute("data-pinned", "true");
  await expect.poll(() => markedPaths(page)).toEqual([]);

  await markRow(row(paths[0]));
  await markRow(row(paths[1]));
  await row(paths[0]).locator("a.session").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Unpin" }).click();
  for (const path of paths) await expect(row(path)).toHaveAttribute("data-pinned", "false");

  // With one marked session, its menu is the usual one.
  await markRow(row(paths[0]));
  await row(paths[0]).locator("a.session").click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename…", "Pin", "Open in new window", "Delete session…"]);
});

test("open marked sessions in new windows, moving this window off the current one", async ({ page, context }) => {
  await page.goto("/");
  const currentRow = page.locator('.session-sidebar .session-row[data-current="true"]');
  const otherRow = page.locator('.sessions-list .session-row[data-current="false"]').first();
  const paths = [await currentRow.getAttribute("data-session-path"), await otherRow.getAttribute("data-session-path")];
  await markRow(currentRow);
  await markRow(otherRow);

  await otherRow.locator("a.session").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in new windows" }).click();
  await expect.poll(() => context.pages().length).toBe(3);
  const sessionWindows = context.pages().slice(1);
  for (const sessionWindow of sessionWindows) await expect(sessionWindow).toHaveURL(/session_only=1/);
  expect(sessionWindows.map((sessionWindow) => new URL(sessionWindow.url()).searchParams.get("session")).sort()).toEqual([...paths].sort());
  await expect(currentRow).toHaveCount(1);
  expect(paths).not.toContain(await currentRow.getAttribute("data-session-path"));
  await expect.poll(() => markedPaths(page)).toEqual([]);
});

test("delete marked sessions at once, keeping the current one", async ({ page }) => {
  await page.goto("/");
  const created = [];
  for (let index = 0; index < 3; index += 1) {
    const previousURL = page.url();
    await startSession(page, "new-session-desktop");
    await expect(page).not.toHaveURL(previousURL);
    await expect(page.getByRole("heading", { level: 1, name: "New session (pending first assistant response)" })).toBeVisible();
    await sendPrompt(page, prompts.newSession);
    await expectRunFinished(page);
    created.push(await page.locator('.session-row[data-current="true"]').getAttribute("data-session-path"));
  }
  await selectSession(page, sessions.history);
  const row = (path) => page.locator(`.session-sidebar .session-row[data-session-path="${path}"]`);
  const currentRow = page.locator('.session-sidebar .session-row[data-current="true"]');
  const currentPath = await currentRow.getAttribute("data-session-path");
  for (const markedRow of [...created.map(row), currentRow]) await markRow(markedRow);

  await row(created[0]).locator("a.session").click({ button: "right" });
  await expect(page.getByRole("menu")).toContainText("4 sessions");
  await page.getByRole("menuitem", { name: "Delete sessions…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete sessions" });
  await expect(dialog).toContainText("Delete 3 sessions?");
  await expect(dialog.getByRole("listitem")).toHaveText(created.map(() => prompts.newSession));
  await expect(dialog).toContainText("Keeps the current session.");

  // A failure stops there, and trying again deletes only the sessions that are left.
  let deletes = 0;
  await page.route("**/sessions/delete", (route) => (deletes += 1) === 2 ? route.fulfill({ status: 409, json: { error: "Cannot delete a running session" } }) : route.continue());
  await dialog.getByRole("button", { name: "Delete sessions" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Cannot delete a running session");
  await expect(dialog).toContainText("Delete 2 sessions?");
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  expect(deletes).toBe(2);
  await page.unrouteAll({ behavior: "wait" });

  await dialog.getByRole("button", { name: "Delete sessions" }).click();
  await expect(dialog).toBeHidden();
  for (const path of created) await expect(row(path)).toHaveCount(0);
  await expect(currentRow).toHaveAttribute("data-session-path", currentPath);
  await expect.poll(() => markedPaths(page)).toEqual([]);
});

test("right-clicking an unmarked session opens its own menu and keeps the marks", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator('.sessions-list .session-row[data-current="false"]');
  await markRow(rows.nth(0));
  await markRow(rows.nth(1));
  const marked = await markedPaths(page);
  expect(marked).toHaveLength(2);

  await rows.nth(2).locator("a.session").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect.poll(() => markedPaths(page)).toEqual(marked);
});
