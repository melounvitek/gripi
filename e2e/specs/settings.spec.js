import { expect, test } from "@playwright/test";
import { sessions } from "../support/contract.mjs";
import { selectSession } from "../support/ui.mjs";

test("preview warns about a smaller context and doesn't assume unknown usage is zero", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.settings);
  let contextTokens = 145000;
  await page.route("**/sessions/model_settings?*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), contextTokens } });
  });
  const open = page.getByRole("button", { name: "Open model and thinking settings" });
  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  await open.click();
  await expect(dialog.getByText("~17k over limit")).toBeVisible();
  await dialog.getByRole("option", { name: /contract-model/ }).click();
  await expect(dialog.getByText("~55k left")).toBeVisible();
  await page.keyboard.press("Escape");
  contextTokens = null;
  await open.click();
  await expect(dialog.getByText("128k context")).toBeVisible();
  await expect(dialog.getByRole("progressbar")).toBeHidden();
});

test("open on an unscoped current model and preserve the preferred thinking level across previews", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.settings);
  await page.route("**/sessions/model_settings?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.scopedModels = [data.models[1]];
    data.models[1].reasoning = false;
    await route.fulfill({ json: data });
  });
  await page.getByRole("button", { name: "Open model and thinking settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  await expect(dialog.getByRole("option", { selected: true })).toHaveAttribute("aria-current", "true");
  const high = dialog.getByRole("button", { name: "high", exact: true });
  await high.click();
  await dialog.getByRole("option", { name: /contract-model/ }).click();
  await expect(high).toBeHidden();
  await dialog.getByRole("option", { name: /fixture-model/ }).click();
  await expect(high).toHaveAttribute("aria-pressed", "true");
});

test("a failed default save marks Pi's effective model and keeps the preview for retry", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.settings);
  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  const open = page.getByRole("button", { name: "Open model and thinking settings" });
  await open.click();
  await dialog.getByRole("combobox").fill("model");
  await dialog.getByRole("option", { name: /contract-model/ }).click();
  let release;
  const saving = new Promise((resolve) => { release = resolve; });
  await page.route("**/sessions/model_settings", async (route) => {
    await saving;
    await route.fulfill({ status: 422, json: {
      // An extension changed Pi's model after selection, before the default could be saved.
      model: { provider: "e2e", id: "fixture-model" }, thinking: "high", error: "Could not save default",
    } });
  });
  await dialog.getByRole("button", { name: "Use & set Pi default" }).click();
  await expect(dialog.getByRole("combobox")).not.toBeEditable();
  await expect(dialog.getByRole("button", { name: "all" })).toBeDisabled();
  release();
  await expect(dialog.getByRole("status")).toHaveText("Could not save default");
  await expect(open).toContainText("fixture-model (high)");
  await expect(dialog.getByRole("option", { name: /fixture-model/ })).toHaveAttribute("aria-current", "true");
  await expect(dialog.getByRole("option", { selected: true })).toContainText("contract-model");
});

test("change the model and thinking level", async ({ page }) => {
  await page.goto("/");
  await selectSession(page, sessions.settings);
  // Pi CLI colours the editor's rules by thinking level: medium, then high.
  const editor = page.locator(".composer-input-row");
  const composer = page.getByLabel("Message to Pi");
  await composer.focus();
  await expect(editor).toHaveCSS("border-top-color", "rgb(129, 162, 190)");
  const modelButton = page.getByRole("button", { name: "Open model and thinking settings" });
  await modelButton.click();

  // Like Pi CLI's /model: the picker opens on the scoped models with the cursor on the current one.
  const dialog = page.getByRole("dialog", { name: "Model & thinking" });
  const options = dialog.getByRole("option");
  const status = dialog.getByRole("status");
  await expect(dialog.getByRole("button", { name: "scoped" })).toHaveAttribute("aria-pressed", "true");
  // Scoped is listed first because the picker opens on it; Pi CLI itself prints "all | scoped".
  await expect(dialog.getByRole("button", { name: /^(scoped|all)$/ })).toHaveText(["scoped", "all"]);
  await expect(options).toHaveText([/fixture-model \[e2e\]/, /contract-model \[e2e\]/]);
  await expect(dialog.getByRole("option", { selected: true })).toHaveAttribute("aria-current", "true");
  await expect(status).toHaveText("Fixture Model");
  await expect(dialog.getByRole("progressbar")).toHaveAttribute("value", "150");
  await expect(dialog.getByText("~150 / 128k")).toBeVisible();

  // Tab switches the scope, search narrows it, and Escape leaves the settings alone.
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "all" })).toHaveAttribute("aria-pressed", "true");
  await expect(options).toHaveCount(3);
  await options.filter({ hasText: "contract-model" }).click();
  await dialog.getByRole("button", { name: "high", exact: true }).click();
  await expect(dialog.getByRole("option", { selected: true })).toContainText("contract-model");
  await expect(modelButton).toContainText("e2e/fixture-model (medium)");
  await dialog.getByRole("combobox").fill("long provider");
  await expect(options).toHaveText([/claude-opus-long-model-name/]);
  await page.keyboard.type("x");
  await expect(status).toHaveText("No matching models");
  await expect(dialog.getByRole("button", { name: "Use for session" })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(modelButton).toContainText("e2e/fixture-model (medium)");

  // Arrow keys wrap around the list and Enter applies the model right away.
  await modelButton.click();
  await expect(options).toHaveCount(2);
  await page.keyboard.press("ArrowUp");
  await expect(dialog.getByRole("option", { selected: true })).toContainText("contract-model");
  await expect(status).toHaveText("Contract Model");
  await expect(dialog.getByText("text + images")).toBeVisible();
  await expect(dialog.getByRole("progressbar")).toHaveAttribute("max", "200000");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(modelButton).toContainText("e2e/contract-model (medium)");

  await modelButton.click();
  await expect(dialog.getByRole("option", { selected: true })).toContainText("contract-model");
  await expect(dialog.getByRole("button", { name: "medium" })).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "high", exact: true }).click();
  await expect(modelButton).toContainText("e2e/contract-model (medium)");
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await expect(dialog).toBeHidden();
  await expect(modelButton).toContainText("e2e/contract-model (high)");
  await composer.focus();
  await expect(editor).toHaveCSS("border-top-color", "rgb(178, 148, 187)");

  await page.reload();
  await expect(modelButton).toContainText("e2e/contract-model (high)");

  // Saving the current model must still issue a request, even with no session changes.
  await modelButton.click();
  const saved = page.waitForResponse((response) => response.url().endsWith("/sessions/model_settings") && response.request().method() === "POST");
  await dialog.getByRole("button", { name: "Use & set Pi default" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  await modelButton.click();
  await expect(dialog.getByRole("option", { selected: true })).toContainText("default");
  await page.keyboard.type("fxtr");
  await expect(options).toHaveCount(1);
  await page.keyboard.press("Control+s");
  await expect(dialog).toBeHidden();
  await expect(modelButton).toContainText("e2e/fixture-model (high)");
  await modelButton.click();
  await page.keyboard.type("default");
  await expect(options).toHaveCount(1);
  await expect(options).toContainText("fixture-model");
  await page.keyboard.press("Escape");
  await composer.focus();
  await expect(editor).toHaveCSS("border-top-color", "rgb(178, 148, 187)");
});
