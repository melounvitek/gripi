import { expect, test } from "@playwright/test";
import { mobileSubagents, prompts, sessions, subagents } from "../support/contract.mjs";
import { activityToggle, expectRunFinished, openActivity, sendPrompt } from "../support/ui.mjs";

test.use({ hasTouch: true });

async function liveEvents(page) {
  const events = [];
  await page.route(/\/events(?:\?|$)/, async (route) => {
    const after = Number(new URL(route.request().url()).searchParams.get("after") || 0);
    await route.fulfill({ json: { events: events.slice(after), last_seq: events.length, missed: false } });
  });
  await page.goto(`/?session_search=${encodeURIComponent(sessions.marker)}`);
  await page.goto(await page.getByRole("link", { name: new RegExp(sessions.marker) }).getAttribute("href"));
  return async (...updates) => {
    events.push(...updates);
    await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  };
}

const assistant = (content) => ({ role: "assistant", content });
const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const start = (id, name, args) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const end = (id, name, text = "Finished", isError = false) => ({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text }] }, isError });
const activeGroup = (page) => page.getByRole("region", { name: "Active now", exact: true });

test("tool images survive activity retirement, including standalone custom-tool results", async ({ page }) => {
  const deliver = await liveEvents(page);
  const content = [
    { type: "text", text: "Screenshot captured" },
    { type: "image", mimeType: "image/png", data: (await page.screenshot()).toString("base64") }
  ];
  await deliver({ type: "agent_start" }, start("image-tool", "screenshot", {}));
  await expect(activeGroup(page)).toContainText("1 running");
  await deliver(
    { ...end("image-tool", "screenshot"), result: { content } },
    { type: "message_end", message: { role: "toolResult", toolCallId: "image-tool", toolName: "screenshot", content } }
  );
  const card = page.locator('[data-tool-call-id="image-tool"]');
  await expect(card.locator(".message-images")).toBeVisible();
  await deliver({ type: "agent_end" });
  await expect(activeGroup(page)).toHaveCount(0);
  await expect(card.locator(".message-images")).toBeVisible();
  await expect(card.getByText("screenshot", { exact: true })).toBeVisible();
  await expect(card.getByText("Screenshot captured")).toBeHidden();

  await deliver({ type: "message_end", message: { role: "toolResult", toolCallId: "standalone-image", toolName: "screenshot", content } });
  const standalone = page.locator('[data-tool-call-id="standalone-image"]');
  await expect(standalone.locator(".message-images")).toBeVisible();
  await expect(standalone.getByText("screenshot", { exact: true })).toBeVisible();
  await expect(standalone.getByText("Screenshot captured")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("focused-tool-images.png") });
  // Find also matches the hidden output, and opens its summary for it.
  await page.keyboard.press("Control+f");
  await page.getByRole("searchbox", { name: "Find in conversation" }).fill("Screenshot captured");
  await expect(page.locator("[data-current-session-find-count]")).toHaveText("1 / 2");
  await expect(await activityToggle(page, card)).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByText("Screenshot captured")).toBeVisible();
  await expect(standalone.getByText("Screenshot captured")).toBeVisible();
  await expect(page.locator(".message-images")).toHaveCount(2);
  await page.getByRole("button", { name: "Close find" }).click();
});

test("bridges activity gaps without removing the group or keeping a stale running count", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  await deliver({ type: "agent_start" });
  await expect(group).toHaveCount(0);
  await deliver(start("gap-a", "bash", { command: "inspect database" }));
  await expect(group).toContainText("1 running");
  await group.evaluate((element) => { window.activityShell = element; });
  await deliver(end("gap-a", "bash", "Database inspected"), { type: "turn_end" });
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  // The finished step stays until Pi's next step starts.
  await page.waitForTimeout(1600);
  await expect(group.locator('[data-tool-call-id="gap-a"]')).toContainText("Database inspected");
  await expect(group.locator("[data-activity-active]")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("activity-gap.png") });
  await deliver({ type: "turn_start" }, start("gap-b", "read", { path: "schema.sql" }));
  await expect(group).toContainText("1 running");
  await expect(group.locator('[data-tool-call-id="gap-b"]')).toBeVisible();
  await expect(page.locator('[data-tool-call-id="gap-a"]')).toBeHidden();
  await deliver(end("gap-b", "read"));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  await expect(group.locator('[data-tool-call-id="gap-b"]')).toBeVisible();
  expect(await group.evaluate((element) => element === window.activityShell)).toBe(true);
  await deliver(start("gap-c", "bash", { command: "verify schema" }));
  await expect(group).toContainText("1 running");
  await expect(page.locator('[data-tool-call-id="gap-b"]')).toBeHidden();
  await deliver({ type: "agent_end" });
  await expect(group).toHaveCount(0);
});

test("activity height holds through a run and starts fresh for the next run", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const output = Array.from({ length: 10 }, () => "Long output line").join("\n");
  await deliver({ type: "agent_start" }, start("tall", "bash", { command: "inspect" }), { type: "tool_execution_update", toolCallId: "tall", toolName: "bash", partialResult: { content: [{ type: "text", text: output }] } });
  await expect(group).toContainText("Long output line");
  const tallHeight = (await group.boundingBox()).height;
  await group.evaluate((element) => {
    window.activityMinHeight = Infinity;
    const sample = () => {
      if (!element.isConnected) return;
      window.activityMinHeight = Math.min(window.activityMinHeight, element.getBoundingClientRect().height);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await deliver(end("tall", "bash", output), start("short", "read", { path: "schema.sql" }));
  await expect(group).toContainText("schema.sql");
  await expect(group.locator(".focus-activity-summary")).toContainText("1 tool update");
  // The held space stays below the step instead of spreading out the rows.
  expect(await group.evaluate((element) => element.querySelector('[data-tool-call-id="short"]').getBoundingClientRect().top - element.querySelector(".focus-activity-header").getBoundingClientRect().bottom)).toBeLessThan(24);
  await deliver(end("short", "read"));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window.activityMinHeight)).toBeGreaterThanOrEqual(tallHeight - 1);
  await deliver({ type: "agent_end" });
  await expect(group).toHaveCount(0);
  await deliver({ type: "agent_start" }, start("next-run", "read", { path: "schema.sql" }));
  await expect(group).toContainText("1 running");
  expect((await group.boundingBox()).height).toBeLessThan(tallHeight - 20);
});

test("a step taller than the view does not hold later steps out of view", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const paragraphs = Array.from({ length: 30 }, (_, index) => `Long reasoning paragraph ${index + 1}.\n\n`);
  const update = (type, count = 30) => ({ type: "message_update", message: assistant([{ type: "thinking", thinking: paragraphs.slice(0, count).join("") }]), assistantMessageEvent: { type, contentIndex: 0 } });
  await deliver({ type: "agent_start" }, update("thinking_delta", 4));
  await expect(group).toContainText("Long reasoning paragraph 4.");
  const expand = group.getByRole("button", { name: "Expand" });
  await expect(expand).toBeHidden();
  await deliver(update("thinking_delta"));
  await expect(group).toContainText("Long reasoning paragraph 30.");
  await expand.tap();
  await expect(group.getByRole("button", { name: "Collapse" })).toBeVisible();
  await deliver(update("thinking_end"), start("after-thinking", "read", { path: "schema.sql" }));
  await expect(group.locator('[data-tool-call-id="after-thinking"]')).toBeVisible();
  await expect.poll(() => page.locator("#conversation-scroll").evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  await expect(group.locator('[data-tool-call-id="after-thinking"]')).toBeInViewport();
  // The group header stays below the top edge with the conversation's usual top padding, allowing for sub-pixel rounding.
  await expect.poll(() => page.locator("#conversation-scroll").evaluate((element) => {
    const header = element.querySelector(".active-activity .focus-activity-header");
    return header.getBoundingClientRect().top - element.getBoundingClientRect().top - parseFloat(getComputedStyle(element).paddingTop);
  })).toBeGreaterThan(-1);
});

test("steps that start and finish between updates still show as the finished step", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const read = call("quick-read", "read", { path: "schema.sql" });
  // Quick tools start and finish within one batch, so the page never sees them running.
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([read]) }, start(read.id, read.name, read.arguments), end(read.id, read.name));
  await expect(group.locator('[data-tool-call-id="quick-read"]')).toBeVisible();
  await expect(group.locator(".active-activity-count")).toHaveText("Done");

  const update = (type, content) => ({ type: "message_update", message: assistant(content), assistantMessageEvent: { type, contentIndex: 0 } });
  await deliver({ type: "turn_end" }, { type: "turn_start" }, update("toolcall_delta", []));
  await expect(group.locator(".message--tool-preparation")).toBeVisible();
  const bash = call("quick-bash", "bash", { command: "npm test" });
  await deliver(update("toolcall_end", [bash]), { type: "message_end", message: assistant([bash]) }, start(bash.id, bash.name, bash.arguments), end(bash.id, bash.name, "Tests passed"));
  await expect(group.locator('[data-tool-call-id="quick-bash"]')).toBeVisible();
  await expect(page.locator('[data-tool-call-id="quick-read"]')).toBeHidden();
  await expect(group.locator(".focus-activity-summary")).toContainText("1 tool update");
  await deliver({ type: "agent_end" });
  await expect(group).toHaveCount(0);
});

test("streaming more thinking keeps the reader's place in an expanded block", async ({ page }) => {
  const deliver = await liveEvents(page);
  const thinking = "A paragraph of reasoning.\n\n".repeat(60);
  const update = (text) => ({ type: "message_update", message: assistant([{ type: "thinking", thinking: text }]), assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 } });
  await deliver({ type: "agent_start" }, update(thinking));
  const group = activeGroup(page);
  await group.getByRole("button", { name: "Expand" }).tap();
  const scroller = page.locator("#conversation-scroll");
  const top = await scroller.evaluate((element) => {
    // Like WebKit, don't let scroll anchoring mask a temporary collapse.
    element.style.overflowAnchor = "none";
    element.dispatchEvent(new WheelEvent("wheel"));
    element.scrollTop = element.scrollHeight / 2;
    return element.scrollTop;
  });
  await deliver(update(thinking + "Another paragraph.\n\n"));
  await expect(group).toContainText("Another paragraph.");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(top);
});

test("a long tool path expands independently of its output", async ({ page }) => {
  const deliver = await liveEvents(page);
  const path = "directory/".repeat(60) + "notes.txt";
  const write = call("long-path", "write", { path, content: "line\n".repeat(40) });
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([write]) }, start(write.id, write.name, write.arguments));
  const card = activeGroup(page).locator('[data-tool-call-id="long-path"]');
  await expect(card.locator(".tool-path")).toHaveText(path);
  const output = card.locator("[data-tool-output-collapse]");
  await expect(output).toHaveAttribute("data-collapsed", "true");
  await card.getByRole("button", { name: "Expand" }).first().tap();
  await expect(card.getByRole("button", { name: "Collapse" })).toHaveAttribute("aria-expanded", "true");
  await expect(output).toHaveAttribute("data-collapsed", "true");
  await output.getByRole("button", { name: "Expand" }).tap();
  await card.getByRole("button", { name: "Collapse" }).tap();
  await expect(output).toHaveAttribute("data-expanded", "true");
});

test("the next step cannot move a finished card during its first Expand tap", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const output = Array.from({ length: 40 }, (_, index) => `Completed line ${index + 1}`).join("\n");
  await deliver({ type: "agent_start" }, start("completed-touch", "bash", { command: "inspect" }));
  await expect(group).toContainText("1 running");
  await deliver(end("completed-touch", "bash", output));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  const expand = group.getByRole("button", { name: "Expand", exact: true });
  await expand.scrollIntoViewIfNeeded();
  const box = await expand.boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await deliver(start("after-touch", "read", { path: "schema.sql" }));
  await expect(page.locator('[data-tool-call-id="after-touch"]')).toHaveCount(1);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(expand).toBeVisible();
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(group.locator('[data-tool-call-id="after-touch"]')).toBeVisible();
  const completed = page.locator('[data-tool-call-id="completed-touch"]');
  await expect(completed).toBeHidden();
  await openActivity(page, completed, { tap: true });
  await expect(completed.locator("[data-tool-output-collapse]")).toHaveAttribute("data-expanded", "true");
});

test("discarded thinking is not kept as the finished step", async ({ page }) => {
  const deliver = await liveEvents(page);
  const thinking = { type: "thinking", thinking: "Tentative reasoning that was removed.\n\n" };
  await deliver({ type: "agent_start" }, { type: "message_update", message: assistant([thinking]), assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 } });
  const group = activeGroup(page);
  await expect(group).toContainText(thinking.thinking);
  await deliver({ type: "message_update", message: assistant([thinking]), assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } });
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  await deliver({ type: "message_end", message: assistant([{ type: "text", text: "Final answer without the tentative reasoning." }]) });
  await expect(group).toHaveCount(0);
  await expect(page.locator(".message--thinking").filter({ hasText: thinking.thinking })).toHaveCount(0);
});

test("a reply takes the place of the finished step", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const earlier = Array.from({ length: 40 }, (_, index) => `Earlier paragraph ${index + 1}.`).join("\n\n");
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([{ type: "text", text: earlier }]) }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier paragraph 40." })).toBeVisible();
  const output = Array.from({ length: 10 }, (_, index) => `Inspection line ${index + 1}`).join("\n");
  await deliver({ type: "agent_start" }, start("before-reply", "bash", { command: "inspect" }));
  await expect(group).toContainText("1 running");
  await deliver(end("before-reply", "bash", output));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  const text = "Here is what the inspection found.\n\n";
  await deliver({ type: "message_start", message: assistant([]) }, { type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  const reply = page.locator(".message--assistant").filter({ hasText: text });
  await expect(reply).toBeVisible();
  await expect(group).toHaveCount(0);
  const summary = page.locator(".focus-activity-summary").last();
  await expect(summary).toContainText("1 tool update");
  // Measure both in one frame because the page may still be following the reply.
  expect(await reply.evaluate((element) => [...document.querySelectorAll(".focus-activity-summary")].at(-1).getBoundingClientRect().bottom <= element.getBoundingClientRect().top)).toBe(true);
  await expect.poll(() => page.locator("#conversation-scroll").evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  // Measure from the conversation's bottom edge, which moves when the composer's working line goes.
  const bottomGap = () => reply.evaluate((element) => document.querySelector("#conversation-scroll").getBoundingClientRect().bottom - element.getBoundingClientRect().bottom);
  const gap = await bottomGap();
  await deliver({ type: "message_end", message: assistant([{ type: "text", text }]) }, { type: "agent_end" }, { type: "agent_settled" });
  // The run's events arrive together, so the finished reply means they were all handled.
  await expect(reply).not.toHaveClass(/message--streaming/);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(Math.abs(await bottomGap() - gap)).toBeLessThan(2);
});

test("joins the latest activity summary into the active group", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const tools = [call("joined-read", "read", { path: "schema.sql" }), call("joined-bash", "bash", { command: "npm test" })];
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, start("joined-read", "read", tools[0].arguments), end("joined-read", "read"), start("joined-bash", "bash", tools[1].arguments));
  const summary = group.locator(".focus-activity-summary");
  await expect(summary).toContainText("1 tool update");
  await expect(page.locator(".focus-activity-summary")).toHaveCount(1);
  await summary.getByRole("button").tap();
  // An open summary leaves the running group for the top of its blocks, where it was tapped.
  const opened = page.locator(".focus-activity-summary");
  await expect(group.locator(".focus-activity-summary")).toHaveCount(0);
  await expect(opened.getByRole("button")).toHaveAttribute("aria-expanded", "true");
  await expect(opened).toBeInViewport();
  const read = page.locator('[data-tool-call-id="joined-read"]');
  await expect(read).toContainText("schema.sql");
  // Measure them in one frame because the summary may be rebuilt after the tap.
  expect(await read.evaluate((card) => {
    const summaryBottom = document.querySelector(".focus-activity-summary").getBoundingClientRect().bottom;
    const groupTop = document.querySelector(".active-activity").getBoundingClientRect().top;
    const { top, bottom } = card.getBoundingClientRect();
    return summaryBottom <= top && bottom <= groupTop;
  })).toBe(true);
  await page.screenshot({ path: test.info().outputPath("joined-active-now-open.png") });
  // Closed again, it rejoins the running group, where its toggle stays in view.
  await opened.getByRole("button").tap();
  await expect(group.locator(".focus-activity-summary")).toHaveCount(1);
  await expect(group.getByRole("button", { name: "1 tool update" })).toBeInViewport();
  await expect(read).toBeHidden();
  await group.getByRole("button", { name: "1 tool update" }).tap();
  await expect(read).toBeVisible();
  await deliver(end("joined-bash", "bash"));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  await deliver({ type: "agent_end" });
  await expect(group).toHaveCount(0);
  await expect(opened).toContainText("2 tool updates");
  await expect(page.locator('[data-tool-call-id="joined-bash"]')).toContainText("npm test");
  await opened.getByRole("button").tap();
  await expect(read).toBeHidden();
  await expect(page.locator('[data-tool-call-id="joined-bash"]')).toBeHidden();
});

test("an open summary stays at the top while its blocks scroll past, and closes from there", async ({ page }) => {
  const deliver = await liveEvents(page);
  const output = Array.from({ length: 40 }, (_, index) => `Output line ${index + 1}`).join("\n");
  // Long commands wrap in a narrower conversation, which moves the blocks below them.
  const tools = Array.from({ length: 10 }, (_, index) => call(`pinned-${index}`, "bash", { command: `inspect part ${index} ${"--with-a-long-option ".repeat(8)}` }));
  const reply = assistant([{ type: "text", text: `All ten parts inspected.\n\n${Array.from({ length: 40 }, (_, index) => `Finding ${index + 1}.`).join("\n\n")}` }]);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, ...tools.flatMap((tool) => [start(tool.id, tool.name, tool.arguments), end(tool.id, tool.name, output)]), { type: "message_start", message: reply }, { type: "message_end", message: reply }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "All ten parts inspected." })).toBeVisible();
  await expect(activeGroup(page)).toHaveCount(0);
  const first = page.locator('[data-tool-call-id="pinned-0"]');
  const last = page.locator('[data-tool-call-id="pinned-9"]');
  await openActivity(page, first, { tap: true });
  const toggle = await activityToggle(page, first);
  const summary = page.locator(`[data-focus-activity-summary="${await first.getAttribute("data-focus-activity-group")}"]`);
  const scroller = page.locator("#conversation-scroll");
  const fromTop = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top - document.querySelector("#conversation-scroll").getBoundingClientRect().top);
  const scrollTo = (card) => scroller.evaluate((element, target) => { element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top; }, card);

  await scrollTo(await page.locator('[data-tool-call-id="pinned-5"]').elementHandle());
  await expect.poll(async () => Math.abs(await fromTop(summary))).toBeLessThan(1);
  await expect(summary).toHaveClass(/is-pinned/);
  await page.screenshot({ path: test.info().outputPath("pinned-summary.png") });
  // Past the group, it leaves with the last block instead of covering what follows.
  await scrollTo(await last.elementHandle());
  await scroller.evaluate((element) => { element.scrollTop += element.clientHeight / 2; });
  await expect.poll(async () => summary.evaluate((element, card) => element.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom, await last.elementHandle())).toBeLessThanOrEqual(1);
  await scrollTo(await page.locator(".message--assistant").filter({ hasText: "All ten parts inspected." }).elementHandle());
  await expect(summary).not.toBeInViewport();
  // The conversation widening without a window resize, as when the Hermes panel's divider moves, moves that end too.
  const lastBottomFromTop = () => last.evaluate((card) => card.getBoundingClientRect().bottom - document.querySelector("#conversation-scroll").getBoundingClientRect().top);
  await scroller.evaluate((element) => { element.style.width = "40%"; });
  await scroller.evaluate((element, card) => { element.scrollTop += card.getBoundingClientRect().bottom - element.getBoundingClientRect().top - 20; }, await last.elementHandle());
  await expect.poll(lastBottomFromTop).toBeLessThan(40);
  await scroller.evaluate((element) => { element.style.width = ""; });
  await expect.poll(lastBottomFromTop).toBeLessThan(0);
  await expect.poll(async () => summary.evaluate((element, card) => element.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom, await last.elementHandle())).toBeLessThanOrEqual(1);

  // Closing it from the top keeps it in view, as close to the top as what follows allows.
  await scrollTo(await page.locator('[data-tool-call-id="pinned-5"]').elementHandle());
  await expect.poll(async () => Math.abs(await fromTop(summary))).toBeLessThan(1);
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(first).toBeHidden();
  await expect(summary).toBeInViewport();
  await expect(summary).not.toHaveClass(/is-pinned/);
});

test("an open summary of an earlier run stays where it is read while Pi works", async ({ page }) => {
  const deliver = await liveEvents(page);
  const output = Array.from({ length: 12 }, (_, index) => `Output line ${index + 1}`).join("\n");
  const tools = Array.from({ length: 10 }, (_, index) => call(`earlier-${index}`, "bash", { command: `inspect part ${index}` }));
  const reply = assistant([{ type: "text", text: "Earlier run finished." }]);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, ...tools.flatMap((tool) => [start(tool.id, tool.name, tool.arguments), end(tool.id, tool.name, output)]), { type: "message_start", message: reply }, { type: "message_end", message: reply }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier run finished." })).toBeVisible();
  await deliver({ type: "agent_start" }, start("later", "bash", { command: "npm test" }));
  const group = activeGroup(page);
  await expect(group).toContainText("1 running");
  const first = page.locator('[data-tool-call-id="earlier-0"]');
  await openActivity(page, first, { tap: true });
  const read = page.locator('[data-tool-call-id="earlier-5"]');
  const fromTop = () => read.evaluate((card) => card.getBoundingClientRect().top - document.querySelector("#conversation-scroll").getBoundingClientRect().top);
  await page.locator("#conversation-scroll").evaluate((element, card) => { element.scrollTop += card.getBoundingClientRect().top - element.getBoundingClientRect().top - 100; }, await read.elementHandle());
  const top = await fromTop();

  // Finishing a step regroups the summaries, which must not hide the open blocks for a moment and so scroll the view.
  await deliver(end("later", "bash", "Tests passed"));
  await expect(group.locator(".active-activity-count")).toHaveText("Done");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(Math.abs(await fromTop() - top)).toBeLessThan(1);
  await expect(await activityToggle(page, first)).toHaveAttribute("aria-expanded", "true");
});

test("a find match in a running step stays in view once the step retires into its summary", async ({ page }) => {
  const deliver = await liveEvents(page);
  const tools = [call("found-step", "bash", { command: "inspect logs" })];
  const progress = { type: "tool_execution_update", toolCallId: "found-step", toolName: "bash", partialResult: { content: [{ type: "text", text: "needle-in-running-output" }] } };
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, start("found-step", "bash", tools[0].arguments), progress);
  await expect(activeGroup(page)).toContainText("needle-in-running-output");
  await page.keyboard.press("Control+f");
  await page.getByRole("searchbox", { name: "Find in conversation" }).fill("needle-in-running");
  await expect(page.locator("[data-current-session-find-count]")).toHaveText("1 / 1");
  const match = page.locator(".current-session-find-match.is-active");
  await expect(match).toBeVisible();
  await deliver(end("found-step", "bash", "needle-in-running-output"), { type: "agent_end" });
  await expect(activeGroup(page)).toHaveCount(0);
  await expect(await activityToggle(page, page.locator('[data-tool-call-id="found-step"]'))).toHaveAttribute("aria-expanded", "true");
  await expect(match).toBeVisible();
});

test("keeps keyboard focus on the joined summary toggle when it moves", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const tools = [call("focus-read", "read", { path: "schema.sql" }), call("focus-test", "bash", { command: "npm test" }), call("focus-lint", "bash", { command: "npm run lint" })];
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, start("focus-read", "read", tools[0].arguments), end("focus-read", "read"), ...tools.slice(1).map((tool) => start(tool.id, tool.name, tool.arguments)));
  const joinedToggle = group.locator("[data-focus-activity-toggle]");
  await expect(joinedToggle).toContainText("1 tool update");
  await joinedToggle.focus();
  await deliver(end("focus-lint", "bash"));
  await expect(joinedToggle).toContainText("2 tool updates");
  await expect(joinedToggle).toBeFocused();
  await deliver({ type: "agent_end" });
  await expect(group).toHaveCount(0);
  await expect(page.locator("[data-focus-activity-toggle]")).toBeFocused();
});

test("keeps a summary separate when text follows it", async ({ page }) => {
  const deliver = await liveEvents(page);
  const group = activeGroup(page);
  const read = call("separate-read", "read", { path: "schema.sql" });
  const bash = call("separate-bash", "bash", { command: "npm test" });
  const text = assistant([{ type: "text", text: "Schema looks fine, running tests." }]);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([read]) }, { type: "message_end", message: assistant([read]) }, start(read.id, read.name, read.arguments), end(read.id, read.name), { type: "message_start", message: text }, { type: "message_end", message: text }, { type: "message_start", message: assistant([bash]) }, { type: "message_end", message: assistant([bash]) }, start(bash.id, bash.name, bash.arguments));
  await expect(group).toContainText("1 running");
  await expect(page.locator(".focus-activity-summary")).toContainText("1 tool update");
  await expect(group.locator(".focus-activity-summary")).toHaveCount(0);
});

test("text-only runs do not create an activity group", async ({ page }) => {
  const deliver = await liveEvents(page);
  await deliver({ type: "agent_start" }, { type: "message_update", message: assistant([{ type: "text", text: "Answer without tools.\n\n" }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  await expect(page.locator(".message").filter({ hasText: "Answer without tools." })).toBeVisible();
  await expect(activeGroup(page)).toHaveCount(0);
});

test("groups parallel cards, summarizes each completion and restores original order", async ({ page }) => {
  const deliver = await liveEvents(page);
  const tools = [call("active-bash", "bash", { command: "npm test" }), call("active-read", "read", { path: "app.js" })];
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant(tools) }, { type: "message_end", message: assistant(tools) }, start("active-bash", "bash", tools[0].arguments), start("active-read", "read", tools[1].arguments));
  const group = activeGroup(page);
  await expect(group).toBeVisible();
  await expect(group.locator(".message")).toHaveCount(2);
  await expect(group).toContainText("2 running");
  await group.screenshot({ path: test.info().outputPath("parallel-active-now.png") });
  const bash = page.locator('[data-tool-call-id="active-bash"]');
  const read = page.locator('[data-tool-call-id="active-read"]');
  await bash.evaluate((card) => { window.originalActivityCard = card; });
  // A normal assistant message must not be swallowed by the group.
  await deliver({ type: "message_update", message: assistant([...tools, { type: "text", text: "Both checks are underway.\n\n" }]), assistantMessageEvent: { type: "text_delta", contentIndex: 2 } });
  await expect(page.locator(".message").filter({ hasText: "Both checks are underway." })).toBeVisible();
  await expect(group).not.toContainText("Both checks are underway.");
  const parallelHeight = (await group.boundingBox()).height;
  await deliver(end("active-read", "read"));
  await expect(read).toBeHidden();
  await expect(group.locator(".message")).toHaveCount(1);
  // Only single-step heights are held, so the box shrinks once parallel tools finish.
  await expect.poll(async () => (await group.boundingBox()).height).toBeLessThan(parallelHeight - 20);
  await expect(group).toContainText("1 running");
  await expect(page.locator(".focus-activity-summary").last()).toContainText("1 tool update");
  await deliver(end("active-bash", "bash", "Test failed", true));
  await expect(group.locator(".active-activity-count")).toHaveText("Failed");
  await expect(group.locator('[data-tool-call-id="active-bash"]')).toBeVisible();
  await deliver(start("active-next", "read", { path: "README.md" }));
  await expect(bash).toBeHidden();
  await expect(page.locator(".focus-activity-summary").last()).toContainText("2 tool updates");
  await expect(page.locator(".focus-activity-summary").last()).toContainText("1 error");
  const toggleSummary = page.locator("[data-focus-activity-toggle]").last();
  await toggleSummary.scrollIntoViewIfNeeded();
  const box = await toggleSummary.boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  // A correction to completed output must not replace the summary during a tap.
  await deliver(end("active-bash", "bash", "Corrected output"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(page.locator("[data-focus-activity-toggle]").last()).toHaveAttribute("aria-expanded", "true");
  await expect(bash).toContainText("Corrected output");
  // The cards are back in their original places, as the same elements.
  expect(await page.locator("#live-output > .message").evaluateAll((cards) => cards.map((card) => card.dataset.toolCallId || "text"))).toEqual(["active-bash", "active-read", "text"]);
  expect(await bash.evaluate((card) => card === window.originalActivityCard)).toBe(true);
});

for (const transport of ["message", "gatewayPartialMessage"]) {
  test(`${transport} shows only current thinking and preparation`, async ({ page }) => {
    const deliver = await liveEvents(page);
    const thinking = { type: "thinking", thinking: "Checking the visibility rules.\n\n" };
    const update = (type, content, index = 0) => ({ type: "message_update", assistantMessageEvent: { type, contentIndex: index }, [transport]: assistant(content) });
    await deliver({ type: "agent_start" }, update("thinking_delta", [thinking]));
    const group = activeGroup(page);
    await expect(group.locator(".message--thinking")).toContainText(thinking.thinking);
    await expect(group.locator(".message--thinking .message-meta")).toBeVisible();
    if (transport === "message") await group.screenshot({ path: test.info().outputPath("thinking-active-now.png") });
    await page.keyboard.press("Control+f");
    await page.getByRole("searchbox", { name: "Find in conversation" }).fill("visibility rules");
    await expect(page.locator("[data-current-session-find-count]")).toHaveText("1 / 1");
    await page.getByRole("checkbox", { name: "Conversation only" }).check();
    await expect(page.locator("[data-current-session-find-count]")).toHaveText("0 / 0");
    await page.getByRole("button", { name: "Close find" }).click();
    await deliver(update("thinking_end", [thinking]));
    await expect(group.locator(".active-activity-count")).toHaveText("Done");
    await deliver(update("toolcall_delta", [thinking], 1));
    await expect(group.locator(".message--tool-preparation")).toBeVisible();
    await expect(group.locator(".message--thinking")).toHaveCount(0);
    const tool = call("prepared-call", "write", { path: "example.js", content: "example" });
    await deliver(update("toolcall_end", [thinking, tool], 1));
    await expect(group.locator('[data-tool-call-id="prepared-call"]')).toBeVisible();
    await expect(page.locator(".message--tool-preparation")).toHaveCount(0);
    await deliver({ type: "agent_settled" });
    await expect(group).toHaveCount(0);
  });
}

test("focused activity does not scroll past the beginning of an oversized answer", async ({ page }) => {
  const deliver = await liveEvents(page);
  await deliver({ type: "agent_start" }, start("before-answer", "bash", { command: "inspect" }));
  await expect(activeGroup(page)).toBeVisible();
  await deliver(end("before-answer", "bash"));
  await expect(activeGroup(page).locator(".active-activity-count")).toHaveText("Done");
  const short = "Here are the findings.\n\n";
  await deliver({ type: "message_start", message: assistant([]) }, { type: "message_update", message: assistant([{ type: "text", text: short }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  const card = page.locator('.message--assistant').filter({ hasText: short });
  await expect(card).toBeVisible();
  // Let the short answer's initial auto-follow settle before it grows.
  await page.waitForTimeout(350);
  const text = short + Array.from({ length: 80 }, (_, index) => `Finding ${index + 1}: keep the start of this answer visible.\n\n`).join("");
  await deliver({ type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  await expect(card).toContainText("Finding 80:");
  await expect.poll(() => card.evaluate((element) => Math.abs(element.getBoundingClientRect().top - document.querySelector('#conversation-scroll').getBoundingClientRect().top))).toBeLessThan(40);
});

test("follows thinking down to its rendered paragraph", async ({ page }) => {
  const deliver = await liveEvents(page);
  const scroller = page.locator("#conversation-scroll");
  const earlier = Array.from({ length: 40 }, (_, index) => `Earlier paragraph ${index + 1}.`).join("\n\n");
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([{ type: "text", text: earlier }]) }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier paragraph 40." })).toBeVisible();
  const paragraph = "This finished reasoning paragraph wraps over several lines. ".repeat(12) + "**Last line**";
  // No later event follows, so only the paragraph's own render can bring it into view.
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, { type: "message_update", message: assistant([{ type: "thinking", thinking: `${paragraph}\n\n` }]), assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 } });
  const thinking = page.locator(".message--thinking").filter({ hasText: "This finished reasoning paragraph" });
  await expect(thinking).toBeVisible();
  await expect.poll(() => thinking.evaluate((element) => element.getBoundingClientRect().bottom - document.querySelector("#conversation-scroll").getBoundingClientRect().bottom)).toBeLessThanOrEqual(0);
  await expect.poll(() => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  const body = thinking.locator(".message-body");
  await expect.poll(() => body.evaluate((element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight))).toBeCloseTo(4, 1);
  await thinking.getByRole("button", { name: "Expand" }).tap();
  await expect(body.locator("strong")).toHaveText("Last line");
  expect(await body.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier paragraph 40." }).getByRole("button", { name: "Expand" })).toBeHidden();
});

const answer = (text) => ({ type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
const finding = (index) => `Finding ${index}: keep the start of this answer visible while it streams.\n\n`;
const topOffset = (card) => card.evaluate((element) => Math.abs(element.getBoundingClientRect().top - document.querySelector("#conversation-scroll").getBoundingClientRect().top));

test("keeps the start of a long answer in view while it streams", async ({ page }) => {
  test.setTimeout(40_000);
  const deliver = await liveEvents(page);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) });
  let text = "";
  // Stream at Pi's pace, so the page scrolls while earlier scrolls are still settling.
  for (let index = 1; index <= 30; index += 1) {
    text += finding(index);
    await deliver(answer(text));
    await page.waitForTimeout(120);
  }
  const card = page.locator(".message--assistant").filter({ hasText: "Finding 1:" });
  await expect(card).toContainText("Finding 30:");
  await expect.poll(() => topOffset(card)).toBeLessThan(40);
});

test("keeps the start of a long answer in view when the page shrinks below it", async ({ page }) => {
  const deliver = await liveEvents(page);
  const scroller = page.locator("#conversation-scroll");
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, answer(finding(1)));
  const card = page.locator(".message--assistant").filter({ hasText: "Finding 1:" });
  await expect(card).toBeVisible();
  // Stands in for a step below the answer that collapses without the user scrolling.
  await scroller.evaluate((element) => element.insertAdjacentHTML("beforeend", '<div data-shrinking-step style="height: 400px"></div>'));
  await deliver(answer(finding(1) + finding(2)));
  await expect.poll(() => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  await page.waitForTimeout(300);
  await page.locator("[data-shrinking-step]").evaluate((element) => element.remove());
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await deliver(answer(Array.from({ length: 60 }, (_, index) => finding(index + 1)).join("")));
  await expect(card).toContainText("Finding 60:");
  await expect.poll(() => topOffset(card)).toBeLessThan(40);
});

test("a streaming blockquote shows one cursor after the quoted text", async ({ page }) => {
  const deliver = await liveEvents(page);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, answer("> Quoted text\n\n"));
  const quote = page.locator(".message--streaming blockquote");
  await expect(quote).toHaveText("Quoted text");
  const after = (element) => getComputedStyle(element, "::after").content;
  expect(await quote.locator("p").evaluate(after)).toBe('""');
  expect(await quote.evaluate(after)).toBe("none");
});

test("a streaming code block shows its finished lines without moving them", async ({ page }) => {
  const deliver = await liveEvents(page);
  const answer = (text) => ({ type: "message_update", message: assistant([{ type: "text", text: `Run this:\n\n\`\`\`sh\n${text}` }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  const one = `echo ${"one ".repeat(80)}`;
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, answer(`${one}\necho tw`));
  const body = page.locator("#live-output .message--assistant .message-body");
  const code = body.locator("pre");
  const codeTop = () => code.evaluate((element) => element.getBoundingClientRect().top - element.closest(".message-body").getBoundingClientRect().top);
  const scrollLeft = () => code.evaluate((element) => element.scrollLeft);
  await expect(code).toHaveText(one);
  const top = await codeTop();
  // The reader scrolls along the long line.
  await code.evaluate((element) => { element.scrollLeft = 200; });
  await deliver(answer(`${one}\necho two\necho thr`));
  await expect(code).toHaveText(`${one}\necho two`);
  expect(await codeTop()).toBe(top);
  expect(await scrollLeft()).toBe(200);
  await deliver(answer(`${one}\necho two\necho three\n\`\`\`\n\nThen check the outp`));
  await expect(code).toHaveText(`${one}\necho two\necho three`);
  expect(await codeTop()).toBe(top);
  expect(await scrollLeft()).toBe(200);
  await expect(body).not.toContainText("Then check");
});

async function streamingReplyAtBottom(page) {
  const deliver = await liveEvents(page);
  const scroller = page.locator("#conversation-scroll");
  const earlier = Array.from({ length: 40 }, (_, index) => `Earlier paragraph ${index + 1}.`).join("\n\n");
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([{ type: "text", text: earlier }]) }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier paragraph 40." })).toBeVisible();
  let text = "Streaming reply.\n\n";
  const update = () => deliver({ type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) });
  await update();
  const fromBottom = () => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  await expect.poll(fromBottom).toBeLessThan(2);
  const addBlock = (block) => {
    text += block;
    return update();
  };
  return {
    box: await scroller.boundingBox(),
    deliver,
    fromBottom,
    addBlock,
    async expectNotFollowing() {
      // Let a fling finish first, or it could hide a wrong follow scroll.
      await expect.poll(async () => {
        const before = await fromBottom();
        await page.waitForTimeout(150);
        return before === await fromBottom();
      }).toBe(true);
      await addBlock("More.\n\n");
      await expect(page.locator(".message--assistant").filter({ hasText: "More." })).toHaveCount(1);
      // Leave time for the follow scroll that must not happen.
      await page.waitForTimeout(500);
      expect(await fromBottom()).toBeGreaterThan(120);
    }
  };
}

test("a touch drag that pauses still stops following a streaming reply", async ({ page }) => {
  const { box, fromBottom, expectNotFollowing } = await streamingReplyAtBottom(page);
  const touch = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  const move = async (from, to) => {
    for (let step = 1; step <= 5; step += 1) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: from + (to - from) * step / 5 }] });
  };
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: box.y + 100 }] });
  await move(box.y + 100, box.y + 150);
  await page.waitForTimeout(600);
  await move(box.y + 150, box.y + 400);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect.poll(fromBottom).toBeGreaterThan(120);
  await expectNotFollowing();
});

test("a text selection that scrolls the view stops following a streaming reply", async ({ page, isMobile }) => {
  test.skip(isMobile, "Selecting with a mouse is a desktop interaction");
  const { box, fromBottom, expectNotFollowing } = await streamingReplyAtBottom(page);
  const x = box.x + 60;
  await page.mouse.move(x, box.y + box.height - 100);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height - 200, { steps: 5 });
  // Pause so the scrolling starts well after the press.
  await page.waitForTimeout(400);
  // Holding the selection above the conversation scrolls it with no further input, like a scrollbar drag.
  await page.mouse.move(x, box.y - 20, { steps: 5 });
  await page.waitForTimeout(800);
  await page.mouse.up();
  await expect.poll(fromBottom).toBeGreaterThan(120);
  // Clear the selection, which pauses following on its own.
  await page.mouse.click(x, box.y + box.height / 2);
  await expectNotFollowing();
});

// One-line paragraphs keep these replies shorter than the view, so following keeps them at the bottom instead of pinning their top.
const block = (name, paragraphs = 3) => Array.from({ length: paragraphs }, (_, index) => `${name} paragraph ${index + 1} lands in one piece.\n\n`).join("");
const replyBody = (page) => page.locator("#live-output .message--assistant:not(.message--thinking) .message-body").last();

// Records the scroll position and the latest reply's wipe on every frame until read.
async function recordFrames(page, bodies = "#live-output .message--assistant:not(.message--thinking) .message-body") {
  await page.evaluate((bodies) => {
    const scroller = document.querySelector("#conversation-scroll");
    const frames = window.recordedFrames = [];
    const record = () => {
      const body = [...document.querySelectorAll(bodies)].at(-1);
      frames.push({
        time: performance.now(),
        top: scroller.scrollTop,
        fromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        revealing: body?.classList.contains("message-body--revealing") ?? false,
        edge: parseFloat(body ? getComputedStyle(body).getPropertyValue("--reveal-edge") : ""),
        height: body?.offsetHeight ?? 0,
        images: [...(body?.querySelectorAll("img") ?? [])].map((image) => image.naturalHeight > 0),
        bottomButton: document.querySelector(".jump-to-latest")?.classList.contains("is-visible") ?? false,
      });
      if (window.recordedFrames === frames) requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  }, bodies);
  // Two more frames, so a scroll made in the last frame after its record is recorded too.
  return () => page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.recordedFrames.splice(0);
  });
}

// Holds Markdown renders until released, so each block lands at a chosen moment.
async function holdMarkdown(page) {
  const held = [];
  await page.route("**/markdown", async (route) => {
    const response = await route.fetch();
    held.push(() => route.fulfill({ response }));
  });
  return {
    pending: () => held.length,
    async release() {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await held.shift()();
    }
  };
}

// Holds Markdown renders in the page with their responses already read, so a released render lands within the task that releases it.
function holdRendersInPage(page) {
  return page.evaluate(() => {
    const originalFetch = window.fetch;
    window.heldRenders = [];
    window.stopHoldingRenders = () => { window.fetch = originalFetch; };
    window.fetch = async (url, options) => {
      const response = await originalFetch(url, options);
      if (!String(url).endsWith("/markdown")) return response;
      const payload = await response.json();
      return new Promise((resolve) => window.heldRenders.push(() => resolve({ ok: true, json: async () => payload })));
    };
  });
}

const revealing = (page) => page.locator(".message-body--revealing");
const rising = (values) => values.every((value, index) => index === 0 || value >= values[index - 1]);
const movesEndAtBottom = (frames) => frames.every((frame, index) => index === 0 || frame.top === frames[index - 1].top || frame.fromBottom < 2);

test("a streamed block wipes in from the old bottom while the view glides down to it", async ({ page }) => {
  const { addBlock, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const markdown = await holdMarkdown(page);
  const oldHeight = await replyBody(page).evaluate((element) => element.offsetHeight);
  await addBlock(block("Second", 6));
  const frames = await recordFrames(page);
  await markdown.release();
  await expect(replyBody(page)).toContainText("Second paragraph 6");
  await expect(revealing(page)).toHaveCount(0);
  await expect.poll(fromBottom).toBeLessThan(2);
  const newHeight = await replyBody(page).evaluate((element) => element.offsetHeight);
  const recorded = await frames();
  const edges = recorded.filter((frame) => frame.revealing).map((frame) => frame.edge);
  expect(edges.length).toBeGreaterThan(2);
  expect(edges[0]).toBeGreaterThanOrEqual(oldHeight - 1);
  expect(edges[0]).toBeLessThan(oldHeight + (newHeight - oldHeight) / 2);
  expect(edges.at(-1)).toBeGreaterThanOrEqual(newHeight - 1);
  expect(rising(edges)).toBe(true);
  const tops = recorded.map((frame) => frame.top);
  expect(rising(tops)).toBe(true);
  expect(new Set(tops).size).toBeGreaterThanOrEqual(4);
});

for (const [name, part, placeholder] of [["thinking", "thinking", "Thinking…"], ["a reply", "text", ""]]) {
  test(`the first block of ${name} wipes in from the top over its placeholder`, async ({ page }) => {
    const deliver = await liveEvents(page);
    const update = (text) => ({ type: "message_update", message: assistant([{ type: part, [part]: text }]), assistantMessageEvent: { type: `${part}_delta`, contentIndex: 0 } });
    const body = page.locator(`#live-output .message--assistant${part === "thinking" ? ".message--thinking" : ":not(.message--thinking)"} .message-body`);
    const markdown = await holdMarkdown(page);
    await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, update("Comparing"));
    if (placeholder) {
      await markdown.release();
      await expect(body).toHaveText(placeholder);
      await expect(revealing(page)).toHaveCount(0);
    }
    const paragraph = Array.from({ length: 6 }, () => "Comparing the two options before choosing one.").join(" ");
    await deliver(update(`${paragraph}\n\nThe sec`));
    // While its first render loads, a reply shows a "…" placeholder.
    await expect.poll(markdown.pending).toBe(1);
    const placeholderHeight = await body.evaluate((element) => element.offsetHeight);
    expect(placeholderHeight).toBeGreaterThan(10);
    const frames = await recordFrames(page, "#live-output .message--assistant .message-body");
    await markdown.release();
    await expect(body).toHaveText(paragraph);
    await expect(revealing(page)).toHaveCount(0);
    const edges = (await frames()).filter((frame) => frame.revealing).map((frame) => frame.edge);
    // The edge is soft over 32px above it, so the first line starts hidden instead of replacing the placeholder at once.
    expect(edges[0] - 32).toBeLessThan(placeholderHeight / 2);
  });
}

test("a streamed image lands with its block already loaded, and a following view scrolls to it", async ({ page }) => {
  const { addBlock, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const image = await page.screenshot({ clip: { x: 0, y: 0, width: 320, height: 240 }, scale: "css" });
  // Replies can only show the gateway's own images, which it serves like this.
  await page.route("**/e2e-streamed-image.png", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({ body: image, contentType: "image/png", headers: { "Cache-Control": "private, no-store" } });
  });
  const frames = await recordFrames(page);
  await addBlock("![Streamed diagram](/e2e-streamed-image.png)\n\n");
  await expect(replyBody(page).getByRole("img", { name: "Streamed diagram" })).toBeVisible();
  await expect(revealing(page)).toHaveCount(0);
  await expect.poll(fromBottom).toBeLessThan(2);
  // The next block renders the reply again, image and all.
  await addBlock(block("After", 1));
  await expect(replyBody(page)).toContainText("After paragraph 1");
  await expect(revealing(page)).toHaveCount(0);
  const recorded = (await frames()).filter((frame) => frame.images.length > 0);
  // Never in view unloaded, so it wipes in with its block and nothing below it moves later.
  expect(recorded.length).toBeGreaterThan(0);
  expect(recorded.every((frame) => frame.images.every(Boolean))).toBe(true);
});

test("a block that lands mid-wipe continues the wipe without the edge dropping", async ({ page }) => {
  const { addBlock } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const markdown = await holdMarkdown(page);
  await addBlock(block("Second", 7));
  await expect.poll(markdown.pending).toBe(1);
  // The renderer asks for this text as soon as the held render lands.
  await addBlock(block("Third"));
  const frames = await recordFrames(page);
  await markdown.release();
  await page.waitForFunction(() => window.recordedFrames.filter((frame) => frame.revealing).length >= 3, null, { polling: "raf" });
  await markdown.release();
  await expect(replyBody(page)).toContainText("Third paragraph 3");
  await expect(revealing(page)).toHaveCount(0);
  const recorded = await frames();
  const first = recorded.findIndex((frame) => frame.revealing);
  const last = recorded.findLastIndex((frame) => frame.revealing);
  const wipe = recorded.slice(first, last + 1);
  // One unbroken wipe across both renders.
  expect(wipe.every((frame) => frame.revealing)).toBe(true);
  expect(new Set(wipe.map((frame) => frame.height)).size).toBe(2);
  expect(rising(wipe.map((frame) => frame.edge))).toBe(true);
  expect(wipe.at(-1).edge).toBeGreaterThanOrEqual(wipe.at(-1).height - 1);
});

test("a reply taller than the view stays pinned without wiping in blocks below the view", async ({ page }) => {
  const deliver = await liveEvents(page);
  const findings = (count) => Array.from({ length: count }, (_, index) => `Finding ${index + 1}: keep the start of this answer visible while it streams.\n\n`).join("");
  const answer = (text) => ({ type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, answer(findings(60)));
  const card = page.locator(".message--assistant").filter({ hasText: "Finding 1:" });
  const topOffset = () => card.evaluate((element) => Math.abs(element.getBoundingClientRect().top - document.querySelector("#conversation-scroll").getBoundingClientRect().top));
  await expect(card).toContainText("Finding 60:");
  await expect.poll(topOffset).toBeLessThan(40);
  await expect(revealing(page)).toHaveCount(0);
  const frames = await recordFrames(page);
  await deliver(answer(findings(80)));
  await expect(card).toContainText("Finding 80:");
  // Leave time for a wipe or scroll that must not happen.
  await page.waitForTimeout(500);
  const recorded = await frames();
  expect(recorded.some((frame) => frame.revealing)).toBe(false);
  expect(new Set(recorded.map((frame) => frame.top)).size).toBe(1);
  expect(await topOffset()).toBeLessThan(40);
});

test("tool output that arrives while following still scrolls in one step", async ({ page }) => {
  const { deliver, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const frames = await recordFrames(page);
  const output = Array.from({ length: 30 }, (_, index) => `Output line ${index + 1}`).join("\n");
  await deliver(start("after-reveal", "bash", { command: "npm test" }), { type: "tool_execution_update", toolCallId: "after-reveal", toolName: "bash", partialResult: { content: [{ type: "text", text: output }] } });
  await expect(page.locator('[data-tool-call-id="after-reveal"]')).toContainText("Output line 30");
  // The card arrives hidden and shows a frame later in the Active now group, which the view then follows.
  await expect(page.locator('[data-tool-call-id="after-reveal"]')).toBeInViewport();
  await expect.poll(fromBottom).toBeLessThan(2);
  const recorded = await frames();
  expect(recorded.some((frame, index) => index > 0 && frame.top !== recorded[index - 1].top)).toBe(true);
  expect(movesEndAtBottom(recorded)).toBe(true);
});

test("reduced motion turned on mid-session scrolls blocks in at once, and turning it off brings the wipe back", async ({ page }) => {
  const { addBlock, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const frames = await recordFrames(page);
  await addBlock(block("Still", 4));
  await expect(replyBody(page)).toContainText("Still paragraph 4");
  await expect.poll(fromBottom).toBeLessThan(2);
  // Leave time for a wipe that must not start.
  await page.waitForTimeout(300);
  let recorded = await frames();
  expect(recorded.some((frame) => frame.revealing)).toBe(false);
  expect(movesEndAtBottom(recorded)).toBe(true);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await addBlock(block("Moving", 4));
  await expect(replyBody(page)).toContainText("Moving paragraph 4");
  await expect(revealing(page)).toHaveCount(0);
  await expect.poll(fromBottom).toBeLessThan(2);
  recorded = await frames();
  expect(recorded.some((frame) => frame.revealing)).toBe(true);
  expect(movesEndAtBottom(recorded)).toBe(false);
});

test("reduced motion turned on mid-glide makes the following scrolls instant while blocks keep landing", async ({ page }) => {
  const { addBlock, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  await holdRendersInPage(page);
  const startTop = await page.locator("#conversation-scroll").evaluate((element) => element.scrollTop);
  await addBlock(block("Gliding", 8));
  await expect.poll(() => page.evaluate(() => window.heldRenders.length)).toBe(1);
  // The renderer asks for this text as soon as the held render lands.
  await addBlock(block("Reduced", 1));
  await page.evaluate(() => window.heldRenders.shift()());
  await midGlide(page, startTop, 1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const frames = await recordFrames(page);
  // From a frame callback, so the recorder has recorded the height before the block.
  await page.evaluate(() => requestAnimationFrame(() => {
    window.stopHoldingRenders();
    window.heldRenders.shift()();
  }));
  await expect(replyBody(page)).toContainText("Reduced paragraph 1");
  for (const name of ["Later", "Last"]) {
    await page.waitForTimeout(250);
    await addBlock(block(name, 1));
  }
  await expect(replyBody(page)).toContainText("Last paragraph 1");
  await expect.poll(fromBottom).toBeLessThan(2);
  const recorded = await frames();
  const landed = recorded.findIndex((frame) => frame.height > recorded[0].height);
  // The block landed while the earlier glide was still under way.
  expect(recorded[landed - 1].fromBottom).toBeGreaterThan(2);
  const followed = recorded.findIndex((frame, index) => index >= landed && frame.fromBottom < 2);
  expect(followed - landed).toBeLessThanOrEqual(4);
  expect(movesEndAtBottom(recorded.slice(followed))).toBe(true);
});

// Waits until a glide is under way, with the view still well above the bottom and the given number of renders held in the page.
function midGlide(page, startTop, heldRenders = 0) {
  return page.waitForFunction(([top, held]) => {
    const scroller = document.querySelector("#conversation-scroll");
    return (window.heldRenders?.length ?? 0) === held && scroller.scrollTop > top + 4 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 40;
  }, [startTop, heldRenders], { polling: "raf" });
}

test("a wheel during a glide stops following", async ({ page, isMobile }) => {
  test.skip(isMobile, "A mouse wheel is a desktop interaction");
  const { box, addBlock, fromBottom, expectNotFollowing } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const startTop = await page.locator("#conversation-scroll").evaluate((element) => element.scrollTop);
  await addBlock(block("Gliding", 10));
  await midGlide(page, startTop);
  await page.mouse.wheel(0, -600);
  await expect.poll(fromBottom).toBeGreaterThan(120);
  await expectNotFollowing();
});

test("a block that lands between a wheel and its scroll does not pull the reader back", async ({ page, isMobile }) => {
  test.skip(isMobile, "A mouse wheel is a desktop interaction");
  const { box, addBlock, fromBottom, expectNotFollowing } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  await holdRendersInPage(page);
  // Registered after the page's own listener, so the render lands after the wheel's input and before its scroll.
  await page.evaluate(() => document.querySelector("#conversation-scroll").addEventListener("wheel", () => {
    window.stopHoldingRenders();
    window.heldRenders.shift()();
  }, { once: true, passive: true }));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const startTop = await page.locator("#conversation-scroll").evaluate((element) => element.scrollTop);
  await addBlock(block("Gliding", 10));
  await expect.poll(() => page.evaluate(() => window.heldRenders.length)).toBe(1);
  // The renderer asks for this text as soon as the held render lands.
  await addBlock(block("Landing"));
  await page.evaluate(() => window.heldRenders.shift()());
  await midGlide(page, startTop, 1);
  await page.mouse.wheel(0, -600);
  await expect(replyBody(page)).toContainText("Landing paragraph 3");
  await expect.poll(fromBottom).toBeGreaterThan(120);
  // Leave time for the follow scroll that must not happen.
  await page.waitForTimeout(800);
  expect(await fromBottom()).toBeGreaterThan(120);
  await expectNotFollowing();
});

test("a touch drag during a glide stops following", async ({ page, isMobile }) => {
  test.skip(!isMobile, "A touch drag is a phone interaction");
  const { box, addBlock, fromBottom, expectNotFollowing } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const startTop = await page.locator("#conversation-scroll").evaluate((element) => element.scrollTop);
  await addBlock(block("Gliding", 10));
  await midGlide(page, startTop);
  const touch = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: box.y + 100 }] });
  for (let step = 1; step <= 5; step += 1) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: box.y + 100 + step * 60 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect.poll(fromBottom).toBeGreaterThan(120);
  await expectNotFollowing();
});

test("a click just before a block lands does not stop following through its glide", async ({ page, isMobile }) => {
  test.skip(isMobile, "Clicking with a mouse is a desktop interaction");
  const { box, addBlock, fromBottom } = await streamingReplyAtBottom(page);
  await expect(revealing(page)).toHaveCount(0);
  const markdown = await holdMarkdown(page);
  await addBlock(block("Clicked", 5));
  await expect.poll(markdown.pending).toBe(1);
  // The renderer asks for this text as soon as the held render lands.
  await addBlock(block("Following", 5));
  const frames = await recordFrames(page);
  await page.evaluate(() => document.addEventListener("pointerdown", () => { window.clickedAt = performance.now(); }, { once: true }));
  await page.mouse.click(box.x + 60, box.y + box.height / 2);
  await markdown.release();
  // The second block lands while the view is still gliding to the first.
  await expect(replyBody(page)).toContainText("Clicked paragraph 5");
  await markdown.release();
  await page.unroute("**/markdown");
  await expect(replyBody(page)).toContainText("Following paragraph 5");
  await expect(revealing(page)).toHaveCount(0);
  await expect.poll(fromBottom).toBeLessThan(2);
  const recorded = await frames();
  // The first block landed within the window in which scrolling counts as the click's.
  const clickedAt = await page.evaluate(() => window.clickedAt);
  expect(recorded.find((frame) => frame.height > recorded[0].height).time - clickedAt).toBeLessThan(250);
  expect(recorded.some((frame) => frame.bottomButton)).toBe(false);
  await addBlock(block("After", 1));
  await expect(replyBody(page)).toContainText("After paragraph 1");
  await expect.poll(fromBottom).toBeLessThan(2);
});

test("the bottom jump button waits for the reader to scroll into a long answer", async ({ page, isMobile }) => {
  test.skip(isMobile, "Narrow screens only show the jump buttons while the reader scrolls");
  const deliver = await liveEvents(page);
  const scroller = page.locator("#conversation-scroll");
  const jump = page.locator(".jump-to-latest");
  const fromBottom = () => scroller.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  const paragraphs = (name) => Array.from({ length: 60 }, (_, index) => `${name} paragraph ${index + 1}.\n\n`).join("");
  await deliver({ type: "agent_start" }, { type: "message_end", message: assistant([{ type: "text", text: paragraphs("Earlier") }]) }, { type: "agent_end" });
  await expect(page.locator(".message--assistant").filter({ hasText: "Earlier paragraph 60." })).toBeVisible();
  await expect.poll(fromBottom).toBeLessThan(2);
  // The reader's last scroll is downwards, back to the latest output.
  const box = await scroller.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -600);
  await expect.poll(fromBottom).toBeGreaterThan(120);
  await page.mouse.wheel(0, 2000);
  await expect.poll(fromBottom).toBeLessThan(2);
  // Let that scroll finish, so the answer arrives with no scrolling under way.
  await page.waitForTimeout(300);
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) }, { type: "message_update", message: assistant([{ type: "text", text: paragraphs("Next") }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
  const card = page.locator(".message--assistant").filter({ hasText: "Next paragraph 60." });
  // The page stops at the start of the answer, with its end below the view.
  await expect.poll(() => card.evaluate((element) => Math.abs(element.getBoundingClientRect().top - document.querySelector("#conversation-scroll").getBoundingClientRect().top))).toBeLessThan(40);
  await expect(jump).toBeHidden();
  await page.mouse.wheel(0, 300);
  await expect(jump).toBeVisible();
});

test("a streaming reply keeps rendering while Markdown responses are slow", async ({ page }) => {
  const deliver = await liveEvents(page);
  await page.route("**/markdown", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([]) });
  const reply = page.locator(".message--assistant").filter({ hasText: "Point 1" });
  const renderedCounts = new Set();
  let text = "";
  // Updates arrive faster than the slow renders return.
  for (let index = 1; index <= 25; index += 1) {
    text += `**Point ${index}** keeps streaming.\n\n`;
    await deliver({ type: "message_update", message: assistant([{ type: "text", text }]), assistantMessageEvent: { type: "text_delta", contentIndex: 0 } });
    await page.waitForTimeout(100);
    const rendered = await reply.locator("strong").count();
    if (rendered) renderedCounts.add(rendered);
  }
  expect(renderedCounts.size).toBeGreaterThan(1);
});

test("active output and subagent prompts open on the first tap during updates", async ({ page }) => {
  const deliver = await liveEvents(page);
  const tool = call("touch-bash", "bash", { command: "npm test" });
  const output = Array.from({ length: 40 }, (_, index) => `Output line ${index + 1}`).join("\n");
  await deliver({ type: "agent_start" }, { type: "message_start", message: assistant([tool]) }, start(tool.id, tool.name, tool.arguments), { type: "tool_execution_update", toolCallId: tool.id, toolName: tool.name, partialResult: { content: [{ type: "text", text: output }] } }, start("touch-subagent", "subagent", { task: "Review activity visibility and touch behavior" }));
  const group = activeGroup(page);
  const prompt = group.locator(".subagent-prompt");
  await prompt.locator("summary").tap();
  await expect(prompt).toHaveAttribute("open", "");
  const expand = group.getByRole("button", { name: "Expand", exact: true });
  await expand.scrollIntoViewIfNeeded();
  const box = await expand.boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await deliver(end("touch-subagent", "subagent"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(group.locator('[data-tool-output-collapse][data-expanded="true"]')).toHaveCount(1);
  await expect(group.locator(".message")).toHaveCount(1);
  await expect(group).toContainText("Output line 1");
  await group.screenshot({ path: test.info().outputPath("active-now.png") });
});

test("reload restores only the still-running parallel subagent", async ({ page }) => {
  const mobile = page.viewportSize().width < 768;
  const scenario = mobile ? mobileSubagents : subagents;
  const title = mobile ? sessions.activeSubagentsMobile : sessions.activeSubagents;
  await page.goto(`/?session_search=${encodeURIComponent(title)}`);
  await page.goto(await page.getByRole("link", { name: new RegExp(title) }).getAttribute("href"));
  await sendPrompt(page, mobile ? prompts.parallelSubagentsMobile : prompts.parallelSubagents);
  await expect(page.locator(`article[data-tool-call-id="${scenario.firstCallId}"]`)).toContainText(scenario.firstResult);
  await expect(page.locator(`article[data-tool-call-id="${scenario.secondCallId}"]`)).toContainText(scenario.secondProgress);
  await page.reload();
  const group = activeGroup(page);
  await expect(group.locator(".message")).toHaveCount(1);
  await expect(group).toContainText(scenario.secondProgress);
  await expect(page.locator(`article[data-tool-call-id="${scenario.firstCallId}"]`)).toBeHidden();
  await page.getByRole("button", { name: "Abort running Pi" }).tap();
  await expectRunFinished(page);
  await expect(group).toHaveCount(0);
  const session = new URL(page.url()).searchParams.get("session");
  const deleted = await page.request.post("/sessions/delete", { form: { session } });
  expect(deleted.ok()).toBe(true);
});
