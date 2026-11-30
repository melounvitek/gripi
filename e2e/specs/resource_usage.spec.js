import { expect, test } from "@playwright/test";

test("shows systemctl cgroup memory with inactive file cache context", async ({ page }) => {
  await page.route("**/resource-usage", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      supported: true,
      memoryBytes: 2147483648,
      workingSetBytes: 1610612736,
      inactiveFileBytes: 536870912,
      cpuUsageUsec: 1000000,
      gatewayRssBytes: 1342177280,
      piRssBytes: 375390208,
      piProcessCount: 2
    })
  }));
  await page.goto("/");

  const usage = page.locator("[data-resource-usage]");
  await expect(usage).toBeVisible();
  await expect(usage.locator("[data-resource-usage-total]")).toContainText("RAM 2 GB");
  await expect(usage.locator("[data-resource-usage-breakdown]")).toHaveText("Gateway 1.25 GB · Pi 358 MB (2) · inactive file cache 512 MB");
  await expect(usage).toHaveAttribute("title", /Raw cgroup memory matching systemctl/);
});

test("centres the sidebar tools when resource monitoring is off", async ({ page }) => {
  await page.goto("/");
  const footer = page.locator(".sidebar-footer");
  const tools = footer.locator(".sidebar-tools");
  const offsets = async () => {
    const [footerBox, toolsBox] = await Promise.all([footer.boundingBox(), tools.boundingBox()]);
    return { left: toolsBox.x - footerBox.x, right: footerBox.x + footerBox.width - toolsBox.x - toolsBox.width };
  };

  expect((await offsets()).right).toBeCloseTo(0, 0);

  // The gateway leaves the usage element out of the sidebar when GRIPI_RESOURCE_MONITORING is off.
  await footer.locator("[data-resource-usage]").evaluate((element) => element.remove());
  const { left, right } = await offsets();
  expect(left).toBeGreaterThan(0);
  expect(left).toBeCloseTo(right, 0);
});
