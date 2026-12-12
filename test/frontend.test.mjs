import assert from "node:assert/strict";
import { test } from "node:test";

import { parseNativeBash } from "../public/assets/bash.js";
import { applyComposerPathCompletion, composerPathContext } from "../public/assets/composer_autocomplete_controller.js";
import { downloadResponse } from "../public/assets/downloads.js";
import { githubBlock } from "../public/assets/environment_controller.js";
import { activateToolOutputRegion, deactivateToolOutputRegion } from "../public/assets/dom.js";
import {
  eventErrorText,
  eventTimestamp,
  extensionUiRequestNotice,
  formatTimestamp,
  formatWaitDuration,
  imageAttachmentLabel,
  messageFingerprint,
  messageRoleKey,
  messageRoleLabel,
  messageTimeLabel,
  messageTimestampKey,
  notificationReplyPreview,
  sessionAuthGuidanceSlashCommand,
  sessionExportSlashCommand,
  sessionNameFromEvent,
  sessionNameSlashCommand,
  sessionReloadSlashCommand,
} from "../public/assets/formatting.js";
import { LiveMessageParser } from "../public/assets/live_message_parser.js";
import { matchingPickerModels, scopedPickerModels, selectedThinkingLevel, sortedPickerModels, supportedThinkingLevels } from "../public/assets/model.js";
import { eventPollingDelay } from "../public/assets/polling.js";
import { keyboardScrollKey } from "../public/assets/shortcuts.js";
import { hasTerminalControls, renderTerminalOutput } from "../public/assets/terminal_output_renderer.js";
import { TREE_FILTERS, TREE_SUMMARY_CHOICES, TreeSessionModel } from "../public/assets/tree_session_controller.js";
import { newSessionModalUrl, sessionFragmentUrl, sessionUrl } from "../public/assets/urls.js";

test("notification previews preserve literal Markdown punctuation", () => {
  assert.equal(notificationReplyPreview("Branch: feat/my_branch_name"), "Branch: feat/my_branch_name");
  assert.equal(notificationReplyPreview("Use snake_case at https://example.test/a_b"), "Use snake_case at https://example.test/a_b");
  assert.equal(notificationReplyPreview("URLs: https://example.test/a(*b*) and <https://example.test/a_b>"), "URLs: https://example.test/a(*b*) and https://example.test/a_b");
  assert.equal(notificationReplyPreview("Calculate 3 * 4 and open ~/project"), "Calculate 3 * 4 and open ~/project");
  assert.equal(notificationReplyPreview("Keep unmatched *stars, _underscores, and ~tildes"), "Keep unmatched *stars, _underscores, and ~tildes");
  assert.equal(notificationReplyPreview("Use `code_with_*_markers` and ``more_`code`_*``"), "Use code_with_*_markers and more_`code`_*");
  assert.equal(notificationReplyPreview("See https://example.test`code`"), "See https://example.testcode");
  assert.equal(notificationReplyPreview("Pipe a | b into c"), "Pipe a | b into c");
  assert.equal(notificationReplyPreview("**Bold**, *italic*, __strong__, _emphasis_, and ~~strike~~"), "Bold, italic, strong, emphasis, and strike");
  assert.equal(notificationReplyPreview("***Bold italic***, **three *four***, and ~~**nested**~~"), "Bold italic, three four, and nested");
});

test("notification previews show only prose around tables and code blocks", () => {
  const reply = [
    "All five defaults are decided:",
    "",
    "| # | Topic | Decision |",
    "|---|:------|--------:|",
    "| 1 | How far back | last 12 months |",
    "",
    "Run this:",
    "```sh",
    "npm test | tee log",
    "```",
    "Ready to draft it?",
  ].join("\n");

  assert.equal(notificationReplyPreview(reply), "All five defaults are decided: Run this: Ready to draft it?");
  assert.equal(notificationReplyPreview("Topic | Decision\r\n--- | ---\r\nGift sets | skip\r\nDone."), "Done.");
  assert.equal(notificationReplyPreview("Only\n| --- |\n| table |"), "New reply.");
  assert.equal(notificationReplyPreview("> | A | B |\n> | --- | --- |\n> | x | y |\n\n> ```js\n> const foo = 1\n> ```\n\nDone."), "Done.");
  assert.equal(notificationReplyPreview("Before\n```js title=sample\nconst marker = \"```\";\n```\nAfter"), "Before After");
  assert.equal(notificationReplyPreview("Before\n~~~js\nconst foo_bar = 1\n~~~\nAfter"), "Before After");
  assert.equal(notificationReplyPreview("```js\nconst foo_bar = 1\n```"), "New reply.");
});

test("notification previews handle large malformed blocks quickly", () => {
  const started = performance.now();

  assert.equal(notificationReplyPreview(`Intro\n\`\`\`js\n${"foo_bar * ".repeat(10_000)}`), "Intro");
  assert.equal(notificationReplyPreview(`a|b\n|---${" ".repeat(100_000)}x`), "a|b |--- x");
  assert.ok(performance.now() - started < 1000);
});

test("notification preview placeholders cannot be created by cleanup", () => {
  const marker = "\uE000";

  assert.equal(notificationReplyPreview(`${marker}![](x)${marker}0${marker}![](y)${marker}`), `${marker}${marker}0${marker}${marker}`);
});

test("notification preview truncation preserves complete Unicode characters", () => {
  const reply = "🙂".repeat(180);

  assert.equal(notificationReplyPreview(reply), reply);
});

test("formatting and message helpers preserve browser-facing semantics", () => {
  assert.equal(formatWaitDuration(125000), "2m 05s");
  assert.equal(imageAttachmentLabel(1), "1 image attached");
  assert.equal(notificationReplyPreview("**Bold** and `code` [Label](https://example.com)"), "Bold and code Label");
  assert.match(messageFingerprint("toolResult", " Done\r\n", "123"), /^tool:123:[0-9a-f]+$/);
  assert.deepEqual([messageRoleKey("bashExecution"), messageRoleLabel("bashExecution")], ["tool", "shell"]);
  assert.equal(sessionNameSlashCommand("/name Useful name"), true);
  assert.equal(sessionNameSlashCommand("/rename Useful name"), false);
  assert.equal(sessionReloadSlashCommand(" /reload "), true);
  assert.equal(sessionReloadSlashCommand("/reload now"), false);
  assert.deepEqual(sessionExportSlashCommand(" /export Quarterly report "), { filename: "Quarterly report" });
  assert.deepEqual(sessionExportSlashCommand('/export "Quarterly report.html"'), { filename: "Quarterly report.html" });
  assert.deepEqual(sessionExportSlashCommand("/export"), { filename: "" });
  assert.equal(sessionExportSlashCommand("/export\nreport"), null);
  assert.equal(sessionAuthGuidanceSlashCommand("/login"), "login");
  assert.equal(sessionAuthGuidanceSlashCommand("/login anthropic"), "login");
  assert.equal(sessionAuthGuidanceSlashCommand("/login\tanthropic"), null);
  assert.equal(sessionAuthGuidanceSlashCommand("/logout"), "logout");
  assert.equal(sessionAuthGuidanceSlashCommand("/logout anthropic"), null);
  assert.equal(sessionNameFromEvent({ type: "session_info_changed", name: "Changed" }), "Changed");
  assert.equal(sessionNameFromEvent({ type: "custom_message", content: "Changed" }), null);
  assert.equal(eventTimestamp({ gatewayTimestamp: 1234, timestamp: "native" }), 1234);
  assert.equal(messageTimestampKey(0), "0");
  assert.equal(formatTimestamp(0, false), formatTimestamp(new Date(0), false));
  assert.notEqual(formatTimestamp(0, false), "");
});

test("message times match the server format in the browser's local time", () => {
  // Same cases as TestMessageTimeLabel in internal/server/views_test.go.
  const now = new Date(2026, 8, 28, 20, 30);
  assert.equal(messageTimeLabel(new Date(2026, 8, 28, 19, 4), now), "19:04");
  assert.equal(messageTimeLabel(new Date(2026, 8, 28, 0, 5).getTime(), now), "00:05");
  assert.equal(messageTimeLabel(new Date(2026, 8, 27, 23, 59), now), "Sep 27 23:59");
  assert.equal(messageTimeLabel(new Date(2026, 0, 7, 9, 3), now), "Jan 7 09:03");
  assert.equal(messageTimeLabel(new Date(2025, 8, 28, 19, 4), now), "Sep 28 2025 19:04");
  assert.equal(messageTimeLabel(new Date(2026, 8, 29, 8, 0), now), "Sep 29 08:00");
  assert.equal(messageTimeLabel("not a date", now), "");
  assert.equal(formatTimestamp(new Date(2026, 8, 28, 19, 4)), "2026-09-28 19:04");
});

test("extension notices and errors distinguish supported and terminal-only UI", () => {
  assert.equal(extensionUiRequestNotice({ type: "extension_ui_request", method: "select" }), null);
  assert.deepEqual(extensionUiRequestNotice({ type: "extension_ui_request", method: "notify", message: "Review", notifyType: "warning" }), { role: "status", text: "Warning: Review" });
  assert.equal(eventErrorText({ type: "extension_error", extensionPath: "command:sessions", event: "command", error: "Cannot read properties of undefined (reading 'action')" }), "This extension command requires terminal UI that Gripi does not support yet.");
  assert.equal(eventErrorText({ type: "compaction_end", result: null, errorMessage: "Compaction failed" }), "Compaction failed");
});

test("completed assistant failures expose the native error message", () => {
  const message = { role: "assistant", content: [], stopReason: "error", errorMessage: "Provided authentication token is expired." };
  assert.equal(eventErrorText({ type: "message_end", message }), message.errorMessage);
  assert.equal(eventErrorText({ type: "message_start", message }), "");
  assert.equal(eventErrorText({ type: "message_update", message }), "");
  assert.equal(eventErrorText({ type: "message_end", message: { ...message, role: "toolResult" } }), "");
  assert.equal(eventErrorText({ type: "message_end", message: { ...message, stopReason: "stop" } }), "");
});

test("native bash, polling, shortcut, and URL helpers remain directly importable", () => {
  assert.deepEqual(parseNativeBash("!  printf one\nprintf two  "), { command: "printf one\nprintf two", excludeFromContext: false });
  assert.deepEqual(parseNativeBash("!! git status"), { command: "git status", excludeFromContext: true });
  assert.equal(parseNativeBash(" !pwd"), null);
  assert.deepEqual(["PageDown", " ", "Spacebar", "Enter"].map((key) => keyboardScrollKey({ key })), [true, true, true, false]);
  assert.deepEqual([
    eventPollingDelay(false, "running", 0),
    eventPollingDelay(true, "running", 0),
    eventPollingDelay(false, "done", 2),
    eventPollingDelay(false, "running", 0, true),
  ], [250, 10000, 2000, 2000]);

  const location = { href: "https://example.test/?project=demo&session=old", origin: "https://example.test", search: "?project=demo&session=old" };
  assert.equal(sessionUrl("new path", location), "/?session=new+path&project=demo");
  assert.equal(sessionFragmentUrl("/?session=next&project=demo", location).href, "https://example.test/session_fragment?session=next&project=demo");
  assert.equal(newSessionModalUrl(undefined, location).href, "https://example.test/new_session_modal?project=demo&session=old");
});

test("download responses use the server filename and release temporary browser URLs", async () => {
  const clicked = [];
  const revoked = [];
  const anchor = { click() { clicked.push([this.href, this.download]); }, remove() {} };
  const document = {
    body: { append(element) { assert.equal(element, anchor); } },
    createElement(tag) { assert.equal(tag, "a"); return anchor; },
  };
  const urls = {
    createObjectURL(blob) { assert.equal(blob, "export contents"); return "blob:export"; },
    revokeObjectURL(url) { revoked.push(url); },
  };
  const response = {
    blob: async () => "export contents",
    headers: { get: () => "attachment; filename*=utf-8''Quarterly%20report.html" },
  };

  const options = { document, urls };
  const filename = await downloadResponse(response, "session.html", options);
  response.headers.get = () => "attachment; filename=report.html";
  const unquotedFilename = await downloadResponse(response, "report", options);
  response.headers.get = () => 'attachment; filename="a\\\"b.html"';
  const escapedFilename = await downloadResponse(response, "session.html", options);
  let cancelled = false;
  const cancelledFilename = await downloadResponse({
    blob: async () => { cancelled = true; return "cancelled contents"; },
    headers: { get: () => "attachment; filename=cancelled.html" },
  }, "session.html", { ...options, cancelled: () => cancelled });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(filename, "Quarterly report.html");
  assert.equal(unquotedFilename, "report.html");
  assert.equal(escapedFilename, 'a"b.html');
  assert.equal(cancelledFilename, null);
  assert.deepEqual(clicked, [["blob:export", "Quarterly report.html"], ["blob:export", "report.html"], ["blob:export", 'a"b.html']]);
  assert.deepEqual(revoked, ["blob:export", "blob:export", "blob:export"]);
});

test("tool output keyboard helpers apply and remove accessible region state", () => {
  const attributes = {};
  let focusOptions;
  const body = {
    setAttribute(name, value) { attributes[name] = value; },
    removeAttribute(name) { delete attributes[name]; },
    focus(options) { focusOptions = options; },
  };
  activateToolOutputRegion(body, { focus: true });
  assert.equal(body.tabIndex, 0);
  assert.deepEqual(attributes, { role: "region", "aria-label": "Expanded tool output" });
  assert.deepEqual(focusOptions, { preventScroll: true });
  deactivateToolOutputRegion(body);
  assert.equal(body.tabIndex, -1);
  assert.deepEqual(attributes, {});
});

test("model thinking levels follow capabilities and provide supported fallbacks", () => {
  assert.deepEqual(supportedThinkingLevels({ reasoning: false, thinkingLevelMap: { off: null } }), ["off"]);
  assert.deepEqual(supportedThinkingLevels({ reasoning: true }), ["off", "minimal", "low", "medium", "high"]);
  assert.deepEqual(supportedThinkingLevels({ reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: null } }), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual([
    selectedThinkingLevel({ reasoning: true }, "max"),
    selectedThinkingLevel({ reasoning: true, thinkingLevelMap: { minimal: null } }, "minimal"),
    selectedThinkingLevel({ reasoning: false }, "high"),
  ], ["high", "low", "off"]);
});

test("model picker lists follow Pi CLI's scope, order, and search", () => {
  const models = [
    { provider: "openai-codex", id: "gpt-6-astra", name: "GPT-6 Astra" },
    { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { provider: "openai-codex", id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  ];
  const ids = (list) => list.map(({ id }) => id);

  // Scoped models keep Pi's order and skip models that are no longer available.
  assert.deepEqual(ids(scopedPickerModels(models, [{ provider: "openai-codex", id: "gpt-6.1-sol" }, { provider: "openai-codex", id: "retired" }, { provider: "anthropic", id: "claude-opus-5-5" }])), ["gpt-6.1-sol", "claude-opus-5-5"]);
  assert.deepEqual(ids(sortedPickerModels(models, { provider: "openai-codex", id: "gpt-6.1-sol" })), ["gpt-6.1-sol", "claude-opus-5-5", "gpt-6-astra"]);
  assert.deepEqual(ids(sortedPickerModels(models, null)), ["claude-opus-5-5", "gpt-6-astra", "gpt-6.1-sol"]);
  assert.deepEqual(ids(matchingPickerModels(models, " CODEX/gpt  sol ")), ["gpt-6.1-sol"]);
  assert.deepEqual(ids(matchingPickerModels(models, "opus 5.5")), ["claude-opus-5-5"]);
  assert.deepEqual(ids(sortedPickerModels(models, models[2], models[0])), ["gpt-6.1-sol", "gpt-6-astra", "claude-opus-5-5"]);
  assert.deepEqual(ids(matchingPickerModels(models, "default", models[1])), ["claude-opus-5-5"]);
  assert.deepEqual(ids(matchingPickerModels(models, "cdx gp61")), ["gpt-6.1-sol"]);
  const proxy = { provider: "openrouter", id: "openai/gpt-5" };
  const direct = { provider: "openai", id: "gpt-5" };
  assert.deepEqual(matchingPickerModels([proxy, direct], "OpenAI/GPT-5"), [direct, proxy]);
  assert.deepEqual(ids(matchingPickerModels([...models, { id: "op5", provider: "local" }], "op5")), ["op5", "claude-opus-5-5"]);
});

test("the GitHub block keeps the lines that are not saved yet and the comments of their groups", () => {
  // The commit identity is complete and the push settings are saved in part.
  const saved = ["SENTRY_API_KEY", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_1"];
  assert.equal(githubBlock(saved), [
    "# gh: pull requests, issues, API",
    "GH_TOKEN=",
    "# git push over HTTPS with your token, also for SSH remotes; leave as is",
    "GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf",
    "GIT_CONFIG_VALUE_0=git@github.com:",
    "GIT_CONFIG_VALUE_1=!gh auth git-credential",
  ].join("\n"));
  // A saved name hides only its own line, not the lines it is the start of.
  assert.match(githubBlock(["GIT_CONFIG_KEY", "GH"]), /^# gh: pull requests, issues, API\nGH_TOKEN=\n[^]*\nGIT_CONFIG_KEY_0=/);
});

test("composer path completion uses caret-local Pi-style contexts", () => {
  const value = "first line\nopen @src/uti suffix";
  const caret = value.indexOf(" suffix");
  const context = composerPathContext(value, caret);
  assert.deepEqual(context, { mode: "fuzzy", query: "src/uti", token: "@src/uti", start: 16, quoted: false });
  assert.deepEqual(applyComposerPathCompletion(value, caret, context, { path: "src/user interface.js", directory: false }), {
    value: "first line\nopen @\"src/user interface.js\"  suffix",
    selectionStart: 41,
  });
  assert.equal(composerPathContext("email@example", 13), null);
  assert.equal(composerPathContext("look src/ma", 11, { natural: true }).mode, "path");
});

test("live parser preserves reasoning, final answers, images, and tool identity", () => {
  const parser = new LiveMessageParser("/home/alice");
  const segments = parser.contentSegments([
    { type: "thinking", thinking: "**Reasoning**\n\nInspect files" },
    { type: "text", text: "Commentary", textSignature: JSON.stringify({ v: 1, id: "one", phase: "commentary" }) },
    { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "/home/alice/project/app.js", offset: 2, limit: 3 } },
    { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
    { type: "text", text: "Final answer", textSignature: JSON.stringify({ v: 1, id: "two", phase: "final_answer" }) },
  ], { role: "assistant" });
  assert.equal(segments[0].thinking, true);
  assert.equal(segments[0].text, "Inspect files");
  assert.equal(segments[1].finalAssistantResponse, false);
  assert.equal(segments[2].toolCallId, "tool-1");
  assert.deepEqual(segments[2].summaryParts, { name: "read", path: "~/project/app.js", range: "2-4" });
  assert.equal(segments[2].images[0].src, "data:image/png;base64,aGVsbG8=");
  assert.equal(segments[3].finalAssistantResponse, true);
  assert.equal(parser.finalAssistantReplyText({ content: [
    { type: "text", text: "Working", textSignature: JSON.stringify({ v: 1, id: "one", phase: "commentary" }) },
    { type: "text", text: "Done" },
  ] }), "Done");
});

test("tree model searches, folds, reparents, and follows practical navigation", () => {
  assert.deepEqual(TREE_FILTERS.map(({ value }) => value), ["default", "no-tools", "user-only", "labeled-only", "all"]);
  assert.deepEqual(TREE_SUMMARY_CHOICES.map(({ value }) => value), ["none", "default", "custom"]);
  const model = new TreeSessionModel([
    { entryId: "root", parentId: null, role: "user", text: "Start release", current: false },
    { entryId: "left", parentId: "root", role: "assistant", text: "Inspect API", current: true },
    { entryId: "left-child", parentId: "left", role: "user", text: "Ship Linux build", label: "checkpoint" },
    { entryId: "right", parentId: "root", role: "assistant", text: "Inspect docs" },
  ]);
  assert.equal(model.selectedId, "left");
  assert.equal(model.move("left"), "left");
  assert.deepEqual(model.visibleEntries().map(({ entryId }) => entryId), ["root", "left", "right"]);
  assert.equal(model.move("left"), "root");
  assert.equal(model.move("right"), "left");
  model.select("root");
  assert.equal(model.move("left"), "root");
  assert.deepEqual(model.visibleEntries().map(({ entryId }) => entryId), ["root"]);
  assert.equal(model.move("right"), "root");
  model.select("left");
  assert.equal(model.move("right"), "left");
  assert.deepEqual(model.visibleEntries().map(({ entryId }) => entryId), ["root", "left", "left-child", "right"]);
  model.setSearch("linux checkpoint");
  assert.deepEqual(model.visibleEntries().map(({ entryId }) => entryId), ["left-child"]);
  const structure = model.visibleStructure();
  assert.deepEqual(structure.roots.map(({ entryId }) => entryId), ["left-child"]);
  assert.equal(model.selectedId, "left-child");
});

test("terminal renderer handles controls, screen replacement, styling, and safety", async () => {
  assert.deepEqual([
    hasTerminalControls("one\r\ntwo"),
    hasTerminalControls("10%\r20%"),
    hasTerminalControls("\x1b[31mred"),
  ], [false, true, true]);

  const progress = await renderTerminalOutput("Progress 10%\rProgress 90%");
  assert.deepEqual(progress.lines.map(({ text }) => text), ["Progress 90%"]);
  const cleared = await renderTerminalOutput("old one\nold two\x1b[2J\x1b[Hnew one\nnew two");
  assert.deepEqual(cleared.lines.map(({ text }) => text), ["new one", "new two"]);
  const styled = await renderTerminalOutput("界 \x1b[1;3;4;31;44mred\x1b[0m \x1b[38;2;1;2;3mtrue\x1b[0m");
  const red = styled.lines[0].runs.find(({ text }) => text === "red");
  assert.deepEqual(red.style.foreground, { mode: "palette", value: 1 });
  assert.equal(red.style.bold, true);
  const unsafe = await renderTerminalOutput("\x1b]0;title\x07\x1b]52;c;Y2xpcA==\x07\x1b]8;;javascript:alert(1)\x07Safe\x1b]8;;\x07");
  assert.equal(unsafe.lines[0].text, "Safe");
  assert.equal(unsafe.lines[0].runs[0].style.link, undefined);
});

test("terminal renderer bounds input and geometry while retaining the latest screen", async () => {
  const rendered = await renderTerminalOutput(`${"x".repeat(200)}\x1b[2J\x1b[Hfinal`, { maxInputChars: 40, maxColumns: 20, maxRows: 10 });
  assert.equal(rendered.truncated, true);
  assert.ok(rendered.columns <= 20);
  assert.ok(rendered.rows <= 10);
  assert.equal(rendered.lines.at(-1).text, "final");
});
