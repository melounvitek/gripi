import { expect } from "@playwright/test";

export async function selectSession(page, title) {
  const link = page.getByRole("link", { name: new RegExp(escapeRegExp(title)) });
  // Earlier tests push seeded sessions down the sidebar. Loading more keeps it unfiltered, unlike searching.
  const loadMore = page.locator("[data-sidebar-load-more]");
  while (!await link.isVisible() && await loadMore.isVisible()) {
    await loadMore.click();
    await expect(page.locator("[data-sidebar-load-more].is-loading")).toHaveCount(0);
  }
  await expect(link).toBeVisible();
  await link.click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
}

export async function startSession(page, project) {
  await page.getByRole("button", { name: "New session", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await dialog.getByRole("combobox", { name: "Project or path" }).fill(project);
  await dialog.getByRole("option", { name: new RegExp(escapeRegExp(project)) }).click();
}

export async function setSessionsPinned(page, paths, pinned) {
  for (const path of paths) {
    const toggle = page.locator(`.session-row[data-session-path="${path}"] [data-session-pin-toggle]`);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", String(pinned));
  }
}

export function message(page, role, text) {
  return page.locator(`article[data-role="${role}"]`).filter({ hasText: text });
}

// The composer and the stop button name the session's agent, Pi or Hermes.
const composerLabel = /^Message to (Pi|Hermes)$/;
const stopLabel = /^Abort running (Pi|Hermes)$/;

export async function sendPrompt(page, text) {
  const composer = page.getByLabel(composerLabel);
  await composer.fill(text);
  // The page names the button "Send", and its script renames it "Send message" once it updates the composer.
  const sendButton = page.getByRole("button", { name: /Send( message)?$/ });
  if (await sendButton.isVisible()) await sendButton.click();
  else await composer.press("Enter");
}

export async function expectRunFinished(page) {
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "done");
  await expect(page.getByLabel(composerLabel)).toBeEnabled();
  await expect(page.getByRole("button", { name: stopLabel })).toBeHidden();
}

// Answers a fake Pi confirmation that holds a scenario between stages; see `live` in contract.mjs.
export async function continueScenario(page, title) {
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.getByRole("option", { name: "Yes" }).click();
  await expect(dialog).toBeHidden();
}

// The toggle of the summary of Pi's activity that holds the card.
export async function activityToggle(page, card) {
  await expect(card).toHaveAttribute("data-focus-activity-group", /.+/);
  return page.locator(`[data-focus-activity-summary="${await card.getAttribute("data-focus-activity-group")}"] [data-focus-activity-toggle]`);
}

// Opens that summary, which shows the card.
export async function openActivity(page, card, { tap = false } = {}) {
  const toggle = await activityToggle(page, card);
  if (await toggle.getAttribute("aria-expanded") === "false") await (tap ? toggle.tap() : toggle.click());
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(card).toBeVisible();
}

export function liveMessage(page, role, text) {
  return page.locator(`#live-output article.message--live[data-role="${role}"]`).filter({ hasText: text });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
