import { expect, test } from "@playwright/test";
import { sessions } from "../support/contract.mjs";
import { selectSession } from "../support/ui.mjs";

// Stands in for the gateway's update endpoints; `gateway.down` makes them unreachable.
async function mockGateway(page, status) {
  const gateway = { status, down: false };
  // A page that has loaded again belongs to the restarted instance.
  page.on("framenavigated", () => { gateway.status = { ...gateway.status, instanceId: undefined }; });
  await page.route(/\/gateway-update(\/check)?$/, async (route) => {
    if (gateway.down) return route.abort();
    if (route.request().method() === "POST" && !route.request().url().endsWith("/check")) {
      await gateway.starting;
      gateway.status = gateway.started;
    }
    await route.fulfill({ json: gateway.status });
  });
  return gateway;
}

// The dialog is the confirmation, so no browser prompt follows; Playwright would dismiss one.
async function startUpdate(page) {
  await page.getByRole("button", { name: /Gateway update available/ }).click();
  await page.getByRole("dialog", { name: "Updates" }).getByRole("button", { name: "Update", exact: true }).click();
}

const available = { state: "available", targetSha: "abc12345", message: "1 update commit available" };

test("blocks the page while the gateway updates and reloads it after the restart", async ({ page }) => {
  const gateway = await mockGateway(page, available);
  gateway.started = { state: "updating", message: "Updating Gripi…" };
  await page.route(/\/session_fragment(?:\?|$)/, (route) => gateway.down ? route.abort() : route.continue());
  await page.goto("/");
  await selectSession(page, sessions.history);
  const overlay = page.locator("[data-gateway-update-overlay]");

  await startUpdate(page);

  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Updating gateway…");
  await expect(page.getByLabel("Message to Pi").click({ timeout: 1000 })).rejects.toThrow();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // Checked once, without retrying: the next status poll would reopen a dismissed overlay.
  expect(await overlay.isVisible()).toBe(true);
  await page.keyboard.press("Control+n");
  expect(await page.locator('[data-modal="new-session-modal"]').isVisible()).toBe(false);

  gateway.status = { state: "restarting", message: "Updated to abc12345" };
  await expect(overlay).toContainText("Restarting gateway…");

  // Going back switches sessions; with the gateway down that must not leave for its error page.
  gateway.down = true;
  await page.evaluate(() => { window.retainedPage = true; });
  await page.goBack();
  await expect(page.locator(".session-reconnect")).toHaveClass(/is-visible/);
  expect(await page.evaluate(() => window.retainedPage)).toBe(true);
  await expect(overlay).toBeVisible();

  const reloaded = page.waitForEvent("load");
  gateway.status = { state: "up_to_date", instanceId: "restarted-instance", currentSha: "abc12345" };
  gateway.down = false;
  await reloaded;
});

test("leaves the page usable while waiting for active sessions and after a failed update", async ({ page }) => {
  const gateway = await mockGateway(page, available);
  gateway.started = { state: "waiting", targetSha: "abc12345", message: "Waiting for 1 active Pi session to finish before updating…" };
  await page.goto("/");
  const overlay = page.locator("[data-gateway-update-overlay]");
  let answerStart;
  gateway.starting = new Promise((resolve) => { answerStart = resolve; });

  await startUpdate(page);

  // Only the gateway knows whether it has to wait, so nothing is blocked before it answers.
  await expect(page.getByText("Starting gateway update…")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Updates" })).toBeHidden();
  expect(await overlay.isVisible()).toBe(false);
  answerStart();
  await expect(page.getByText("Waiting for 1 active Pi session to finish before updating…")).toBeVisible();
  await expect(overlay).toBeHidden();

  gateway.status = { state: "updating", message: "Updating Gripi…" };
  await expect(overlay).toBeVisible();

  gateway.status = { state: "dependency_failed", message: "The new version did not build." };
  await expect(overlay).toBeHidden();
  await expect(page.getByText("The new version did not build.")).toBeVisible();
  await expect(page.getByRole("button", { name: "retry", exact: true })).toBeVisible();
});

test("joins an update started elsewhere and reloads once the restarted gateway serves the page", async ({ page }) => {
  const gateway = await mockGateway(page, { state: "updating", message: "Updating Gripi…" });
  // Session-only windows have no sidebar, so they can only learn about the update this way.
  await page.goto("/?session_only=1");
  await expect(page.locator("[data-gateway-update-overlay]")).toBeVisible();
  // Slower than the status poll, which must not start the reload over again.
  await page.route(/_gateway_updated=/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.continue();
  });

  const reloaded = page.waitForEvent("load");
  gateway.status = { state: "up_to_date", instanceId: "restarted-instance", currentSha: "abc12345" };
  await reloaded;
});

const desktopAppCommit = "a".repeat(40);
const desktopAppUpdateCommand = "bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- desktop'";

// Stands in for the desktop app; apps from before appCommit leave it out.
async function desktopApp(page, { appCommit = true, updateDesktop = false } = {}) {
  await page.addInitScript(([commit, reportsCommit, canUpdate]) => {
    window.copiedTexts = [];
    window.desktopUpdateCalls = [];
    window.gripiElectron = { copyText: async (text) => { window.copiedTexts.push(text); return { ok: true }; } };
    if (reportsCommit) window.gripiElectron.appCommit = async () => commit;
    if (canUpdate) {
      window.gripiElectron.onDesktopUpdateProgress = (callback) => { window.desktopUpdateProgress = callback; };
      window.gripiElectron.updateDesktop = async (...args) => {
        window.desktopUpdateCalls.push(args);
        window.desktopUpdateProgress?.({ message: "Installing desktop app…", output: "Building desktop app…" });
        return window.desktopUpdateResult || { ok: true, message: "Restart Gripi to finish" };
      };
    }
  }, [appCommit === true ? desktopAppCommit : appCommit, appCommit !== false, updateDesktop]);
}

async function mockDesktopAppUpdate(page, outdated) {
  const asked = [];
  await page.route(/\/desktop-app-update\?/, (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("commit"));
    return route.fulfill({ json: { outdated } });
  });
  return asked;
}

test("says when the desktop app is out of date and copies the command that updates it", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page);
  const asked = await mockDesktopAppUpdate(page, true);
  await page.goto("/");
  const notice = page.getByRole("button", { name: /Desktop app update available/ });
  const dialog = page.getByRole("dialog", { name: "Updates" });

  await expect(notice).toBeVisible();
  expect(asked).toContain(desktopAppCommit);
  await notice.click();
  await expect(dialog).toContainText("Run the command in a terminal, then restart the app.");
  await dialog.getByRole("button", { name: "Copy command" }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => window.copiedTexts)).toEqual([desktopAppUpdateCommand]);

  // Switching sessions renders the sidebar again.
  await dialog.getByRole("button", { name: "Close" }).click();
  await selectSession(page, sessions.history);
  await expect(notice).toBeVisible();
});

test("says that a desktop app from before it reported its commit is out of date", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page, { appCommit: false });
  const asked = await mockDesktopAppUpdate(page, false);
  await page.goto("/");

  await expect(page.getByRole("button", { name: /Desktop app update available/ })).toBeVisible();
  expect(asked).toEqual([]);
});

test("keeps the desktop app update in reach while the gateway cannot update", async ({ page }) => {
  await mockGateway(page, { state: "blocked", reason: "ahead", message: "The checkout has 2 local commits" });
  await desktopApp(page);
  await mockDesktopAppUpdate(page, true);
  await page.goto("/");

  await expect(page.locator("[data-gateway-update]")).toContainText("The checkout has 2 local commits");
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  await expect(page.getByRole("dialog", { name: "Updates" }).getByRole("button", { name: "Copy command" })).toBeVisible();
});

test("keeps quiet about an up-to-date desktop app", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page);
  await mockDesktopAppUpdate(page, false);
  const answered = page.waitForResponse(/\/desktop-app-update\?/);
  await page.goto("/");

  await answered;
  await expect(page.locator("[data-updates-available]")).toBeHidden();
});

test("updates a packaged desktop app through the fixed bridge and reports progress", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page, { updateDesktop: true });
  await mockDesktopAppUpdate(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  const dialog = page.getByRole("dialog", { name: "Updates" });
  const update = dialog.locator("[data-desktop-app-update-button]");
  const status = dialog.locator("[data-desktop-app-update-status]");
  const output = dialog.locator("[data-desktop-app-update-output]");
  const installerOutput = "installer line\n".repeat(100);

  await expect(update).toBeVisible();
  await expect(dialog.locator("[data-desktop-app-update-copy]")).toBeHidden();
  await page.evaluate(() => {
    window.gripiElectron.updateDesktop = (...args) => {
      window.desktopUpdateCalls.push(args);
      return new Promise((resolve) => { window.finishDesktopUpdate = resolve; });
    };
  });
  await update.click();
  await expect(status).toHaveText("Updating desktop app…");
  await page.evaluate((text) => window.desktopUpdateProgress({ message: "Installing desktop app…", output: text }), installerOutput);
  await expect(status).toHaveText("Installing desktop app…");
  expect(await output.textContent()).toBe(installerOutput);
  const scroll = await output.evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight }));
  expect(scroll.top).toBeGreaterThan(0);
  expect(scroll.top + scroll.client).toBeGreaterThanOrEqual(scroll.height - 1);
  await page.evaluate(() => window.finishDesktopUpdate({ ok: true, message: "Restart Gripi to finish" }));
  await expect(status).toHaveText("Restart Gripi to finish");
  await expect(output).toBeHidden();
  await expect(update).toBeDisabled();
  expect(await page.evaluate(() => window.desktopUpdateCalls)).toEqual([[]]);
});

test("keeps desktop update state across a reload", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page, { updateDesktop: true });
  await mockDesktopAppUpdate(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  const dialog = page.getByRole("dialog", { name: "Updates" });
  await page.evaluate(() => {
    window.gripiElectron.updateDesktop = () => new Promise((resolve) => { window.finishDesktopUpdate = resolve; });
  });
  await dialog.locator("[data-desktop-app-update-button]").click();

  await page.reload();
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  const update = page.getByRole("dialog", { name: "Updates" }).locator("[data-desktop-app-update-button]");
  await page.evaluate(() => window.desktopUpdateProgress({ message: "Installing desktop app…", output: "Building desktop app…" }));
  await expect(update).toBeDisabled();
  await page.evaluate(() => window.desktopUpdateProgress({ ok: true, message: "Restart Gripi to finish" }));
  await expect(update).toBeDisabled();
  await page.evaluate(() => window.desktopUpdateProgress({ ok: false, message: "Desktop app update failed" }));
  await expect(update).toBeEnabled();
});

test("reports a desktop installer failure without restarting", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page, { updateDesktop: true });
  await mockDesktopAppUpdate(page, true);
  await page.goto("/");
  await page.evaluate(() => {
    window.desktopUpdateResult = { ok: false, message: "Desktop app update failed (exit 2).", output: "build failed" };
  });
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  const dialog = page.getByRole("dialog", { name: "Updates" });
  await dialog.locator("[data-desktop-app-update-button]").click();

  await expect(dialog.locator("[data-desktop-app-update-status]")).toHaveText("Desktop app update failed (exit 2).");
  await expect(dialog.locator("[data-desktop-app-update-output]")).toHaveText("build failed");
  await expect(dialog.locator("[data-desktop-app-update-button]")).toBeEnabled();
  expect(await page.evaluate(() => window.desktopUpdateCalls)).toEqual([[]]);
});

test("keeps Copy command for a development build with the new bridge", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await desktopApp(page, { appCommit: null, updateDesktop: true });
  await page.goto("/");
  await page.getByRole("button", { name: /Desktop app update available/ }).click();
  const dialog = page.getByRole("dialog", { name: "Updates" });

  await expect(dialog.locator("[data-desktop-app-update-row]")).toBeVisible();
  await expect(dialog.locator("[data-desktop-app-update-button]")).toBeHidden();
  await expect(dialog.locator("[data-desktop-app-update-copy]")).toBeVisible();
});

test("leaves the desktop update row hidden in a browser", async ({ page }) => {
  await mockGateway(page, { state: "up_to_date" });
  await page.goto("/");

  await expect(page.locator("[data-desktop-app-update-row]")).toBeHidden();
});

const failedStep = {
  state: "dependency_failed",
  currentSha: "old11111",
  targetSha: "abc12345",
  message: "The new version did not build.",
  failure: { step: "Build", exitStatus: 2, timedOut: false, output: `$ mise exec -- go build -o /tmp/${"stage".repeat(40)}/gripi ./cmd/gripi\nundefined: rpc.Start` },
};

test.describe("with touch", () => {
  test.use({ hasTouch: true });

  test("sums up the available updates in one line and lists them in a dialog on the first tap", async ({ page }) => {
    // More than the summary lists, as when it keeps only the end of a long log.
    await mockGateway(page, { ...available, behindCount: 5, summary: "abc12345 Draw the search icon smaller\n0ld98765 Name the gateway in its notifications" });
    await desktopApp(page);
    await mockDesktopAppUpdate(page, true);
    await page.goto("/");
    const instanceName = await page.locator(".sidebar-server-origin").textContent();
    const dialog = page.getByRole("dialog", { name: "Updates" });

    await page.getByRole("button", { name: /2 updates available/ }).tap();

    await expect(dialog.getByText(`Gateway on ${instanceName}`)).toBeVisible();
    await expect(dialog.getByText("5 new commits")).toBeVisible();
    await expect(dialog.getByText("abc12345 Draw the search icon smaller")).toBeVisible();
    await expect(dialog.getByText("0ld98765 Name the gateway in its notifications")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Update", exact: true })).toBeVisible();
    await expect(dialog.getByText("Desktop app on this computer")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Copy command" })).toBeVisible();
  });

  test("keeps a failed update short in the sidebar and shows the failed step on the first tap", async ({ page, context }) => {
    const gateway = await mockGateway(page, failedStep);
    gateway.started = { state: "waiting", targetSha: "abc12345", message: "Waiting for 1 active Pi session to finish before updating…" };
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/");
    const control = page.locator("[data-gateway-update]");
    const dialog = page.getByRole("dialog", { name: "Update failed" });

    await expect(control).toContainText("Gateway update failed");
    await expect(control).not.toContainText("rpc.Start");

    await control.getByRole("button", { name: "details" }).tap();
    await expect(dialog).toContainText("The new version did not build.");
    await expect(dialog).toContainText("Nothing was changed. Gripi is still running old11111.");
    await expect(dialog).toContainText("Build · exit 2");
    const output = dialog.locator("pre");
    await expect(output).toHaveText(failedStep.failure.output);
    // A long line scrolls inside the output instead of widening the dialog.
    const [card, block] = [await dialog.boundingBox(), await output.boundingBox()];
    expect(block.x + block.width).toBeLessThanOrEqual(card.x + card.width);

    await dialog.getByRole("button", { name: "Copy details" }).tap();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`Update to abc12345 failed\nThe new version did not build.\nBuild · exit 2\n${failedStep.failure.output}`);

    await dialog.getByRole("button", { name: "Retry update" }).tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Waiting for 1 active Pi session to finish before updating…")).toBeVisible();
    await expect(control.getByRole("button", { name: "details" })).toBeHidden();
  });
});

test.describe("with touch desktop updates", () => {
  test.use({ hasTouch: true });

  test("starts a packaged desktop update on the first tap", async ({ page }) => {
    await mockGateway(page, { state: "up_to_date" });
    await desktopApp(page, { updateDesktop: true });
    await mockDesktopAppUpdate(page, true);
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "Updates" });

    await page.getByRole("button", { name: /Desktop app update available/ }).tap();
    await dialog.locator("[data-desktop-app-update-button]").tap();
    await expect(dialog.locator("[data-desktop-app-update-status]")).toHaveText("Restart Gripi to finish");
    expect(await page.evaluate(() => window.desktopUpdateCalls)).toEqual([[]]);
  });
});

test("keeps the retry action inside the sidebar under an error with a long unbroken path", async ({ page }) => {
  await mockGateway(page, { state: "error", targetSha: "abc12345", message: `Could not fetch origin master: /srv/${"checkout".repeat(30)}` });
  await page.goto("/");

  const retry = page.getByRole("button", { name: "retry", exact: true });
  await expect(retry).toBeVisible();
  const [sidebar, button] = [await page.locator(".session-sidebar").boundingBox(), await retry.boundingBox()];
  expect(button.x + button.width).toBeLessThanOrEqual(sidebar.x + sidebar.width);

  // The error may come from a failed check, so retrying asks before it updates to a version nobody has reviewed.
  const confirmation = new Promise((resolve) => page.once("dialog", (shown) => {
    resolve(shown.message());
    shown.dismiss();
  }));
  await retry.click();
  expect(await confirmation).toContain("Update the gateway to abc12345?");
});
