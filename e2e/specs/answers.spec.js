import { expect, test } from "@playwright/test";
import { prompts, sessions } from "../support/contract.mjs";
import { expectRunFinished, message, selectSession, sendPrompt } from "../support/ui.mjs";

test("short answers follow the explanation live and after reload", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.answers);
  await sendPrompt(page, prompts.choices);
  await expectRunFinished(page);
  const question = message(page, "assistant", "How should we roll this out?").last();
  for (const stage of ["live", "history"]) {
    if (stage === "history") await page.reload();
    await expect(question).toContainText("Start with a small group.");
    await expect(question.getByRole("button", { name: "A. Run a pilot" })).toBeVisible();
    await expect(question.getByRole("button", { name: "B. Launch for all" })).toBeVisible();
  }

  const editor = page.getByLabel("Message to Pi");
  await editor.fill("My draft");
  await page.locator("#image-input").setInputFiles("public/apple-touch-icon.png");
  const requests = [];
  await page.route("**/prompt", (route) => { requests.push(route); });
  await question.getByRole("button", { name: "A. Run a pilot" }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].request().postData()).not.toContain("apple-touch-icon.png");
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue("My draft");
  await editor.fill("Edited while sending");
  await requests[0].continue();
  await expectRunFinished(page);
  await expect(message(page, "user", "A. Run a pilot")).toHaveCount(1);
  await expect(editor).toHaveValue("Edited while sending");
  await expect(page.locator(".attachment-tray")).toContainText("apple-touch-icon.png");
  await expect(question.getByRole("button", { name: "B. Launch for all" })).toBeHidden();
});
