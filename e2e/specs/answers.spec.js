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
    await expect(question.getByRole("button", { name: "C. Wait" })).toBeVisible();
  }

  const editor = page.getByLabel("Message to Pi");
  await editor.fill("My draft");
  await page.locator("#image-input").setInputFiles("public/apple-touch-icon.png");
  const requests = [];
  await page.route("**/prompt", (route) => { requests.push(route); });
  await question.getByRole("button", { name: "A. Run a pilot" }).click();
  await question.getByRole("button", { name: "B. Launch for all", includeHidden: true }).evaluate((button) => button.click());
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].request().postData()).not.toContain("apple-touch-icon.png");
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue("My draft");
  await editor.fill("Edited while sending");
  await requests[0].continue();
  await expectRunFinished(page);
  await expect(message(page, "user", "A. Run a pilot")).toHaveCount(1);
  expect(requests).toHaveLength(1);
  await expect(editor).toHaveValue("Edited while sending");
  await expect(page.locator(".attachment-tray")).toContainText("apple-touch-icon.png");
  await expect(question.getByRole("button", { name: "B. Launch for all" })).toBeHidden();
  await page.reload();
  await expect(question.getByRole("button", { name: "A. Run a pilot" })).toBeHidden();
});

test("reply links separated by prose stay ordinary links", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.answers);
  await sendPrompt(page, prompts.inlineChoices);
  await expectRunFinished(page);
  const prose = message(page, "assistant", "A. Git or B. ZIP");
  await expect(prose.getByRole("link")).toHaveCount(2);
});

test("a partial choice row stays inactive while the final Markdown is in flight", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.answers);
  let finalRender;
  await page.route("**/markdown", (route) => {
    if (route.request().postData().includes("No selection needed")) finalRender = route;
    else return route.continue();
  });
  await sendPrompt(page, prompts.unfinishedChoices);
  const question = message(page, "assistant", "How should we roll this out?").last();
  await expectRunFinished(page);
  await expect.poll(() => !!finalRender).toBe(true);
  await expect(page.locator("#live-output .reply-choices")).toBeAttached();
  await expect(question.getByRole("button", { name: "A. Run a pilot" })).toBeHidden();
  await finalRender.continue();
  await expect(question).toContainText("No selection needed.");
});

test("a delayed Pi refusal does not put the clicked answer into the draft", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.answers);
  await sendPrompt(page, prompts.choices);
  await expectRunFinished(page);
  const editor = page.getByLabel("Message to Pi");
  await editor.fill("Keep this draft");
  await page.route("**/prompt", (route) => {
    expect(route.request().postData()).toContain('name="keep_draft"');
    return route.fulfill({ json: { running: true } });
  });
  await page.getByRole("button", { name: "B. Launch for all" }).click();
  await expect(page.locator(".composer-state")).toHaveAttribute("data-state", "running");
  await page.route("**/events?*", (route) => route.fulfill({ json: { missed: true, events: [
    { type: "prompt_refused", keepDraft: true, editorText: "B. Launch for all", error: "Pi refused the answer" }
  ] } }), { times: 1 });
  await expect(message(page, "error", "Pi refused the answer")).toBeVisible();
  await expect(editor).toHaveValue("Keep this draft");
});

test.describe("touch answers", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

  test("the first tap sends once and a failed send leaves the draft usable", async ({ page }) => {
    await page.goto("/?show_all_sessions=1");
    await page.locator('label[aria-label="Open sessions"]').tap();
    await selectSession(page, sessions.answers);
    await sendPrompt(page, prompts.choices);
    await expectRunFinished(page);
    const editor = page.getByLabel("Message to Pi");
    await editor.fill("Try a gradual rollout instead");
    let attempts = 0;
    await page.route("**/prompt", async (route) => {
      attempts++;
      await route.fulfill({ status: 400, json: { error: "Answer refused" } });
    });
    const answer = page.getByRole("button", { name: "B. Launch for all" });
    await answer.tap();
    await expect(message(page, "assistant", "Answer refused")).toBeVisible();
    await expect(answer).toBeHidden();
    expect(attempts).toBe(1);
    await expect(editor).toHaveValue("Try a gradual rollout instead");
    await page.unroute("**/prompt");
    await page.getByRole("button", { name: "Send message" }).click();
    await expectRunFinished(page);
    await expect(message(page, "user", "Try a gradual rollout instead")).toBeVisible();
  });
});
