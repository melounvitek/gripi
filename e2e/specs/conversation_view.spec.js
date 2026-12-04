import { expect, test } from "@playwright/test";
import { prompts, sessions, tool } from "../support/contract.mjs";
import { activityToggle, expectRunFinished, message, selectSession, sendPrompt } from "../support/ui.mjs";

test("shows one tool result after reloading an active command", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.toolReload);
  await sendPrompt(page, prompts.longCommand);
  await expect(message(page, "assistant", tool.longCommand)).toBeVisible();

  await page.reload();

  await expect(page.locator("article[data-tool-call-id]").filter({ hasText: tool.result })).toHaveCount(1);
  await expectRunFinished(page);
});

test("opens Pi's activity from its summary by keyboard, and for a find match among it", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.toolSummary);
  const toolCalls = message(page, "assistant", `$ ${tool.longCommand}`);
  const previousCount = await toolCalls.count();
  await sendPrompt(page, prompts.longCommand);
  await expectRunFinished(page);
  await expect(toolCalls).toHaveCount(previousCount + 1);
  const toolCall = toolCalls.nth(previousCount);
  await expect(toolCall).toBeHidden();

  const toggle = await activityToggle(page, toolCall);
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toolCall).toBeVisible();
  await expect(toolCall).toContainText(tool.result);
  // The summary is rebuilt, but keeps the focus.
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toolCall).toBeHidden();

  await page.reload();
  await expect(toolCall).toBeHidden();
  await page.keyboard.press("Control+f");
  await page.getByRole("searchbox", { name: "Find in conversation" }).fill("deterministic-tool-result");
  await expect(page.locator("[data-current-session-find-count]")).toHaveText("1 / 1");
  const found = await activityToggle(page, toolCall);
  await expect(found).toHaveAttribute("aria-expanded", "true");
  await expect(toolCall).toBeVisible();
  await expect(page.locator(".current-session-find-match.is-active")).toBeInViewport();

  // Closed while finding, it stays closed until find moves to the match again.
  await found.focus();
  await page.keyboard.press("Enter");
  await expect(found).toHaveAttribute("aria-expanded", "false");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(found).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("searchbox", { name: "Find in conversation" }).press("Enter");
  await expect(found).toHaveAttribute("aria-expanded", "true");
});

test("opens a long conversation at the latest message before the app script loads", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.paginatedSubagent);
  await page.route(/\/assets\/app\.js/, (route) => route.abort());

  await page.reload();

  const distances = await page.locator("#conversation-scroll").evaluate((element) => ({
    overflow: element.scrollHeight - element.clientHeight,
    fromBottom: element.scrollHeight - element.scrollTop - element.clientHeight
  }));
  expect(distances.overflow).toBeGreaterThan(0);
  expect(distances.fromBottom).toBeLessThan(5);
});
