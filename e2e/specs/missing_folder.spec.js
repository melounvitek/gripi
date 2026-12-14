import { expect, test as base } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { sessions } from "../support/contract.mjs";
import { message } from "../support/ui.mjs";

const test = base.extend({
  // A copy of a seeded session whose folder has since been deleted.
  orphan: async ({ page }, use) => {
    await page.goto("/?show_all_sessions=1");
    const seedURL = new URL(await page.getByRole("link", { name: new RegExp(sessions.marker) }).getAttribute("href"), page.url());
    const seedPath = seedURL.searchParams.get("session");
    const entries = (await readFile(seedPath, "utf8")).trim().split("\n").map(JSON.parse);
    const id = randomUUID();
    const file = path.join(path.dirname(seedPath), `missing-folder-${id}.jsonl`);
    const title = `E2E Missing Folder ${id.slice(0, 8)}`;
    const folder = path.join(path.dirname(entries[0].cwd), `deleted-${id.slice(0, 8)}`);
    entries[0] = { ...entries[0], id, cwd: folder };
    entries.find((entry) => entry.type === "session_info").name = title;
    await writeFile(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    seedURL.searchParams.set("show_all_sessions", "1");
    try {
      await use({ file, title, folder, seedURL: seedURL.href });
    } finally {
      await rm(file, { force: true });
    }
  },
  // The orphan's folder as a worktree of a project, which Gripi lists before the worktree is deleted.
  worktreeOrphan: async ({ page, orphan }, use) => {
    // A name without hyphens, which has nowhere to wrap in the banner's button but anywhere.
    const project = path.join(path.dirname(orphan.folder), `${path.basename(orphan.folder).replaceAll("-", "_")}_project`);
    // Run from a Git hook or git rebase --exec, Git's variables would point these commands at that repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const git = (...args) => execFileSync("git", args, { env, stdio: "ignore" });
    git("init", "-q", project);
    git("-C", project, "-c", "user.name=E2E", "-c", "user.email=e2e@example.com", "commit", "-q", "--allow-empty", "-m", "Start");
    git("-C", project, "worktree", "add", "-q", orphan.folder);
    try {
      await page.goto(orphan.seedURL);
      await expect(page.locator(`.session-row[data-session-path="${orphan.file}"] .session-meta`)).not.toHaveText("no folder");
      git("-C", project, "worktree", "remove", orphan.folder);
      await use({ ...orphan, project });
    } finally {
      await rm(project, { recursive: true, force: true });
      await rm(orphan.folder, { recursive: true, force: true });
    }
  },
});

test("the sidebar warns about a deleted worktree only when its project is gone too", async ({ page, worktreeOrphan: orphan }) => {
  // Refresh the sidebar while a different session is open.
  await page.goto(`/sidebar${new URL(orphan.seedURL).search}`);
  const meta = page.locator(`.session-row[data-session-path="${orphan.file}"] .session-meta`);
  await expect(meta).toHaveText(/^(now|\d+[mhd])$/);

  await rm(orphan.project, { recursive: true });
  await page.reload();
  await expect(meta).toHaveText("no folder");
});

for (const touch of [false, true]) {
  test.describe(touch ? "mobile touch" : "desktop", () => {
    // Keep the touch case beside the desktop one despite the mobile project's restricted testMatch.
    test.use(touch ? { viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true } : {});

    test("a session whose folder is gone stays readable with sending paused", async ({ page, orphan }) => {
      await page.goto(orphan.seedURL);
      await openSidebar(page, touch);
      const row = page.locator(`.session-row[data-session-path="${orphan.file}"]`);
      await expect(row.locator(".session-meta")).toHaveText("no folder");
      await expect(row.locator(".session-folder-missing")).toHaveAttribute("title", `Folder ${orphan.folder} no longer exists`);

      // The first tap opens it, and the in-page switch must leave the composer disabled.
      await activate(row.locator("a.session"), touch);
      await expect(page.getByRole("heading", { level: 1, name: orphan.title })).toBeVisible();
      await expect(message(page, "assistant", "The external E2E target is disposable.")).toBeVisible();
      const banner = page.locator("[data-session-sync-banner]");
      await expect(banner).toContainText("This session’s folder no longer exists.");
      await expect(banner).toContainText(`${orphan.folder} was moved or deleted. You can read the history here, or move the session to another folder.`);
      await expectPaused(page);

      // Polling keeps reporting the missing folder, which must not lift the pause.
      await page.waitForResponse(async (response) => new URL(response.url()).pathname === "/events" && (await response.json()).session_sync?.mode === "folder_missing");
      await expect(banner).toBeVisible();
      await expectPaused(page);
    });

    test("moving to another folder leaves only Pi's copy there, as it was", async ({ page, orphan }) => {
      await page.goto(`/?${new URLSearchParams({ session: orphan.file, show_all_sessions: "1" })}`);
      // The seeded session has the same messages, so the moved session must show its time.
      const seedPath = new URL(orphan.seedURL).searchParams.get("session");
      const time = await page.locator(`.session-row[data-session-path="${seedPath}"] .session-meta`).textContent();
      await activate(page.getByRole("button", { name: "Move to another folder" }), touch);
      const dialog = page.getByRole("dialog", { name: "Move to another folder" });
      await expect(dialog.locator("[data-new-session-label]")).toHaveText("Folder:");
      await expect(dialog).toContainText(`Pi copies “${orphan.title}” into the folder you pick, and Gripi deletes the original.`);
      if (!touch) await expect(dialog.locator("[data-new-session-hint]")).toHaveText("↑↓ navigate · enter move · ctrl+1…9 move directly · esc cancel");

      const project = dialog.locator("[data-new-session-project]").first();
      const cwd = await project.getAttribute("data-new-session-project");
      // The dialog's number shortcuts carry on working here.
      if (touch) await project.tap();
      else await page.keyboard.press("Control+1");
      await expect(page).not.toHaveURL(new RegExp(encodeURIComponent(orphan.file)));
      const forked = new URL(page.url()).searchParams.get("session");
      try {
        await expect(page.getByRole("heading", { level: 1, name: orphan.title })).toBeVisible();
        await expect(page.locator(".session-header-project-label")).toHaveText(path.basename(cwd));
        await expect(message(page, "assistant", "The external E2E target is disposable.")).toBeVisible();
        await expect(page.locator("[data-session-sync-banner]")).toHaveCount(0);
        await expect(page.getByLabel("Message to Pi")).toBeEnabled();
        await expect(page.locator(`.session-row[data-session-path="${forked}"] .session-meta`)).toHaveText(time);
        await expect(page.locator(`.session-row[data-session-path="${orphan.file}"]`)).toHaveCount(0);
        await expect(access(orphan.file)).rejects.toThrow();
      } finally {
        // Leftover sessions push seeded ones off the first sidebar page for later tests.
        expect((await page.request.post("/sessions/delete", { form: { session: forked } })).ok()).toBe(true);
      }
    });

    test("a session whose worktree is gone continues in the worktree's project", async ({ page, worktreeOrphan: orphan }) => {
      await page.goto(`/?${new URLSearchParams({ session: orphan.file, show_all_sessions: "1" })}`);
      await expect(page.locator(`.session-row[data-session-path="${orphan.file}"] .session-meta`)).toHaveText(/^(now|\d+[mhd])$/);
      const banner = page.locator("[data-session-sync-banner]");
      await expect(banner).toContainText("This session’s worktree was deleted.");
      await expect(banner).toContainText(`${orphan.folder} was a worktree of ${orphan.project}. Continue there? Pi will work with the project’s current branch.`);
      await expect(banner.getByRole("button", { name: "Other folder…" })).toBeVisible();
      await expectPaused(page);

      const continueButton = banner.getByRole("button", { name: `Continue in ${path.basename(orphan.project)}` });
      await expect(continueButton).toBeInViewport({ ratio: 1 });
      await activate(continueButton, touch);
      await expect(page).not.toHaveURL(new RegExp(encodeURIComponent(orphan.file)));
      const moved = new URL(page.url()).searchParams.get("session");
      try {
        await expect(page.getByRole("heading", { level: 1, name: orphan.title })).toBeVisible();
        await expect(page.locator(".session-header-project-label")).toHaveText(path.basename(orphan.project));
        await expect(message(page, "assistant", "The external E2E target is disposable.")).toBeVisible();
        await expect(banner).toHaveCount(0);
        await expect(page.getByLabel("Message to Pi")).toBeEnabled();
        await expect(access(orphan.file)).rejects.toThrow();
      } finally {
        expect((await page.request.post("/sessions/delete", { form: { session: moved } })).ok()).toBe(true);
      }
    });
  });
}

function activate(control, touch) {
  return touch ? control.tap() : control.click();
}

async function expectPaused(page) {
  const composer = page.getByLabel("Message to Pi");
  await expect(composer).toBeDisabled();
  await expect(composer).toHaveAttribute("placeholder", "Sending is paused.");
  await expect(page.locator(".send-button")).toBeDisabled();
}

async function openSidebar(page, touch) {
  if (touch && !await page.locator("#mobile-session-toggle").isChecked()) {
    await page.locator('label[aria-label="Open sessions"]').tap();
    // Row hit tests need the drawer to have finished sliding in.
    await expect(page.locator(".session-sidebar")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  }
}
