import { expect, test } from "@playwright/test";
import { prompts, sessions } from "../support/contract.mjs";
import { expectRunFinished, message, selectSession, sendPrompt } from "../support/ui.mjs";

test("short answers follow the explanation live and after reload", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.markdownHeadings);
  await sendPrompt(page, prompts.choices);
  await expectRunFinished(page);
  const question = message(page, "assistant", "How should we roll this out?").last();
  for (const stage of ["live", "history"]) {
    if (stage === "history") await page.reload();
    await expect(question).toContainText("Start with a small group.");
    await expect(question.getByRole("button", { name: "A. Run a pilot" })).toBeVisible();
    await expect(question.getByRole("button", { name: "B. Launch for all" })).toBeVisible();
  }
});
