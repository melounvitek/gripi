import { expect, test } from "@playwright/test";
import { prompts, sessions, tool } from "../support/contract.mjs";
import { expectRunFinished, message, selectSession, sendPrompt } from "../support/ui.mjs";

test.use({ hasTouch: true });

test("collapse a tool command only when it wraps past four lines, live and after reload", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.toolSummary);
  // Reproduce the matching history left by conversation_view.spec.js, even in isolation.
  await sendPrompt(page, prompts.longCommand);
  await expectRunFinished(page);
  const delivery = await controlToolEvents(page);
  await page.reload();
  const cards = message(page, "assistant", "pi --no-session");
  const previousCount = await cards.count();
  expect(previousCount).toBeGreaterThan(0);

  await sendPrompt(page, prompts.longCommand);
  const card = cards.nth(previousCount);
  // History must not satisfy readiness while the current run's events are withheld.
  await expect(card).toHaveCount(0);
  delivery.phase = "command";
  await expectFullCommand(card);
  await expect(card.getByRole("button", { name: "Expand" })).toBeHidden();
  const emptyOutputSpacing = await card.evaluate((element) => {
    const title = element.querySelector(".message-details-summary").getBoundingClientRect();
    const time = element.querySelector(".message-meta");
    return time.getBoundingClientRect().top - title.bottom - parseFloat(getComputedStyle(time).marginTop);
  });
  expect(Math.abs(emptyOutputSpacing)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("region", { name: "Active now" })).toContainText(tool.longCommand);
  await expectCollapsedCommand(card);
  await page.screenshot({ path: test.info().outputPath("running-command.png"), animations: "disabled" });
  await card.getByRole("button", { name: "Expand" }).tap();
  await expectFullCommand(card, { wrapped: true });
  await card.getByRole("button", { name: "Collapse" }).tap();
  await expectCollapsedCommand(card);
  delivery.phase = "output";
  await expect(card).toContainText(tool.result);
  delivery.phase = "complete";
  await expectRunFinished(page);
  const activity = await activityFor(page, card);
  await expectCollapsedActivity(activity, card);
  await activity.locator("[data-focus-activity-toggle]").tap();
  await expectExpandedActivity(activity, card);
  await activity.locator("[data-focus-activity-toggle]").tap();
  await expectCollapsedActivity(activity, card);

  await page.reload();
  const restoredCard = message(page, "assistant", "pi --no-session").last();
  const restoredActivity = await activityFor(page, restoredCard);
  await expectCollapsedActivity(restoredActivity, restoredCard);
  await restoredActivity.locator("[data-focus-activity-toggle]").tap();
  await expectExpandedActivity(restoredActivity, restoredCard);
  await restoredCard.getByRole("button", { name: "Expand" }).tap();
  await expectFullCommand(restoredCard, { wrapped: true });
  await page.keyboard.press("Control+f");
  const find = page.getByRole("searchbox", { name: "Find in conversation" });
  await find.fill("deterministic-review-tail-marker");
  await expect(cards.first().locator("mark")).toBeInViewport();
  await find.press("Shift+Enter");
  await expect(restoredCard.locator("mark")).toBeInViewport();
  await page.getByRole("button", { name: "Close find" }).click();
  await expectFullCommand(restoredCard, { wrapped: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(restoredCard.getByRole("button", { name: /Expand|Collapse/ })).toBeHidden();
});

// Keep real gateway events ordered, but control their delivery to the live renderer.
// Advancing the server cursor is safe because withheld events remain in this queue.
async function controlToolEvents(page) {
  const delivery = { phase: "held" };
  const pending = [];
  await page.route(/\/events(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    pending.push(...payload.events);
    const events = [];
    while (pending.length > 0 && delivery.phase !== "held") {
      const next = pending[0];
      if (delivery.phase === "command" && next.type === "tool_execution_start") break;
      if (delivery.phase === "output" && next.type === "tool_execution_end") break;
      events.push(pending.shift());
    }
    await route.fulfill({ response, json: { ...payload, events } });
  });
  return delivery;
}

async function activityFor(page, card) {
  await expect(card).toHaveAttribute("data-focus-activity-group", /.+/);
  const groupId = await card.getAttribute("data-focus-activity-group");
  return page.locator(`[data-focus-activity-summary="${groupId}"]`);
}

async function expectCollapsedActivity(activity, card) {
  await expect(activity.locator("[data-focus-activity-toggle]")).toHaveAttribute("aria-expanded", "false");
  await expect(card).toBeHidden();
}

// An open summary shows its tool blocks as they are, below it.
async function expectExpandedActivity(activity, card) {
  await expect(activity.locator("[data-focus-activity-toggle]")).toHaveAttribute("aria-expanded", "true");
  await expect(activity).toBeInViewport();
  await expectCollapsedCommand(card);
  await expect(card).toContainText(tool.result);
  expect(await activity.evaluate((summary, cardElement) => summary.getBoundingClientRect().bottom <= cardElement.getBoundingClientRect().top, await card.elementHandle())).toBe(true);
}

async function expectCollapsedCommand(card) {
  await expect(card.getByRole("button", { name: "Expand" })).toHaveAttribute("aria-expanded", "false");
  const lines = await card.locator(".compact-summary").evaluate((summary) =>
    summary.getBoundingClientRect().height / parseFloat(getComputedStyle(summary).lineHeight));
  expect(lines).toBeCloseTo(4, 1);
}

async function expectFullCommand(card, { wrapped = false } = {}) {
  await expect(card.locator(".compact-summary")).toHaveText(`$ ${tool.longCommand}`);
  const metrics = await card.locator(".compact-summary").evaluate((summary) => {
    return {
      clientHeight: summary.clientHeight,
      scrollHeight: summary.scrollHeight,
      clientWidth: summary.clientWidth,
      scrollWidth: summary.scrollWidth,
      lineHeight: parseFloat(getComputedStyle(summary).lineHeight)
    };
  });
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1);
  if (wrapped) expect(metrics.clientHeight).toBeGreaterThan(metrics.lineHeight * 4);
}
