import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { paginatedSubagent, replies, sessions } from "../support/contract.mjs";

const BASE_TIME = Date.parse("2026-07-20T12:00:00.000Z");

function message(role, content, timestampMs, extra = {}) {
  return { role, content, timestamp: timestampMs, ...extra };
}

function assistant(text, timestampMs) {
  return message("assistant", [{ type: "text", text }], timestampMs, {
    api: "openai-responses",
    provider: "e2e",
    model: "fixture-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: "stop"
  });
}

async function writeSession(root, project, slug, title, index, history = {}) {
  const sessionDirectory = path.join(root, "sessions", "e2e");
  await mkdir(sessionDirectory, { recursive: true });
  const sessionPath = path.join(sessionDirectory, `${slug}.jsonl`);
  const startedAt = BASE_TIME + index * 60_000;
  let parentId = null;
  let sequence = 0;
  const nextEntry = (type, fields) => {
    sequence += 1;
    const id = `${String(index).padStart(2, "0")}${String(sequence).padStart(6, "0")}`;
    const entry = { type, id, parentId, timestamp: new Date(startedAt + sequence * 1000).toISOString(), ...fields };
    parentId = id;
    return entry;
  };
  const entries = [
    {
      type: "session",
      version: 3,
      id: `e2e-${slug}`,
      timestamp: new Date(startedAt).toISOString(),
      cwd: project
    },
    nextEntry("model_change", { provider: "e2e", modelId: "fixture-model" }),
    nextEntry("thinking_level_change", { thinkingLevel: "medium" }),
    nextEntry("message", {
      message: message("user", [{ type: "text", text: history.question || `Fixture question for ${title}` }], startedAt + 3000)
    }),
    nextEntry("message", {
      message: assistant(history.answer || `Fixture answer for ${title}`, startedAt + 4000)
    }),
    nextEntry("session_info", { name: title })
  ];
  await writeFile(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return sessionPath;
}

async function writePaginatedSubagentSession(root, project, index) {
  const sessionDirectory = path.join(root, "sessions", "e2e");
  await mkdir(sessionDirectory, { recursive: true });
  const sessionPath = path.join(sessionDirectory, "paginated-subagent.jsonl");
  const startedAt = BASE_TIME + index * 60_000;
  let parentId = null;
  let sequence = 0;
  const nextEntry = (type, fields) => {
    sequence += 1;
    const id = `paginated-${String(sequence).padStart(4, "0")}`;
    const entry = { type, id, parentId, timestamp: new Date(startedAt + sequence * 1000).toISOString(), ...fields };
    parentId = id;
    return entry;
  };
  const entries = [
    { type: "session", version: 3, id: "e2e-paginated-subagent", timestamp: new Date(startedAt).toISOString(), cwd: project },
    nextEntry("message", {
      message: assistantMessageWithSubagentCall(paginatedSubagent.matchingCallId, startedAt + 1000)
    }),
    nextEntry("message", {
      message: message("toolResult", [{ type: "text", text: paginatedSubagent.persistedResult }], startedAt + 2000, {
        toolCallId: paginatedSubagent.matchingCallId,
        toolName: "subagent",
        details: { task: "Persisted paginated task", status: "done", tools: [], textItems: [paginatedSubagent.persistedResult], usage: { turns: 1 } },
        isError: false
      })
    })
  ];
  for (let position = 1; position <= 180; position += 1) {
    entries.push(nextEntry("message", {
      message: message("user", [{ type: "text", text: `Paginated filler ${position}` }], startedAt + (position + 2) * 1000)
    }));
  }
  entries.push(nextEntry("session_info", { name: sessions.paginatedSubagent }));
  await writeFile(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return sessionPath;
}

function assistantMessageWithSubagentCall(toolCallId, timestampMs) {
  return message("assistant", [{ type: "toolCall", id: toolCallId, name: "subagent", arguments: { task: "Persisted paginated task" } }], timestampMs, {
    api: "openai-responses",
    provider: "e2e",
    model: "fixture-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse"
  });
}

export async function seedFixtures(root) {
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const projectsRoot = path.join(root, "projects");
  const sessionsRoot = path.join(root, "sessions");
  const attachmentsRoot = path.join(root, "attachments");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(state, { recursive: true }),
    mkdir(projectsRoot, { recursive: true }),
    mkdir(sessionsRoot, { recursive: true }),
    mkdir(attachmentsRoot, { recursive: true })
  ]);

  const projectNames = [
    "contract-project",
    "history-project",
    "prompt-project",
    "controls-project",
    "settings-project",
    "extension-project",
    "bash-project",
    "mobile-project",
    "mobile-bash-project",
    "new-session-desktop",
    "new-session-mobile"
  ];
  const projects = Object.fromEntries(projectNames.map((name) => [name, path.join(projectsRoot, name)]));
  await Promise.all(Object.values(projects).map((project) => mkdir(project, { recursive: true })));

  const definitions = [
    ["prompt-project", "idle-client", sessions.idleClient],
    ["history-project", "history", sessions.history, { question: "Persisted browser question", answer: "Persisted browser answer" }],
    ["prompt-project", "prompt", sessions.prompt],
    ["prompt-project", "mark-read", sessions.markRead],
    ["controls-project", "steer", sessions.controlsSteer],
    ["controls-project", "follow-up", sessions.controlsFollowUp],
    ["controls-project", "abort", sessions.controlsAbort],
    ["controls-project", "terminal", sessions.terminal],
    ["settings-project", "settings", sessions.settings],
    ["extension-project", "extension", sessions.extension],
    ["bash-project", "bash-included", sessions.bashIncluded],
    ["bash-project", "bash-excluded", sessions.bashExcluded],
    ["bash-project", "bash-cancel", sessions.bashCancel],
    ["bash-project", "bash-overlap", sessions.bashOverlap],
    ["mobile-project", "mobile", sessions.mobile],
    ["mobile-bash-project", "bash-mobile", sessions.bashMobile],
    ["prompt-project", "prompt-retry", sessions.promptRetry],
    ["prompt-project", "prompt-retry-stop", sessions.promptRetryStop],
    ["prompt-project", "prompt-retry-exhausted", sessions.promptRetryExhausted],
    ["prompt-project", "prompt-retry-compact", sessions.promptRetryCompact],
    ["contract-project", "contract", sessions.marker, { question: "Contract fixture marker", answer: "The external E2E target is disposable." }],
    ["bash-project", "bash-retry", sessions.bashRetry],
    ["extension-project", "extension-race", sessions.extensionRace],
    ["prompt-project", "markdown-table", sessions.markdownTable],
    ["prompt-project", "tool-summary", sessions.toolSummary],
    ["prompt-project", "tool-reload", sessions.toolReload],
    ["controls-project", "parallel-subagents", sessions.parallelSubagents],
    ["mobile-project", "wrapped-tool-output", sessions.wrappedToolOutput],
    ["controls-project", "compaction-follow-up", sessions.compactionFollowUp],
    ["controls-project", "sleep-recovery", sessions.sleepRecovery],
    ["bash-project", "bash-reload", sessions.bashReload],
    ["controls-project", "write-output", sessions.writeOutput],
    ["prompt-project", "delta-streaming", sessions.deltaStreaming],
    ["mobile-project", "image-viewer", sessions.imageViewer],
    ["prompt-project", "image-hover", sessions.imageHover],
    ["prompt-project", "image-read", sessions.imageRead]
  ];
  for (const [index, [projectName, slug, title, history]] of definitions.entries()) {
    await writeSession(root, projects[projectName], slug, title, index + 1, history);
  }
  await writeSession(root, projects["settings-project"], "footer", sessions.footer, 0);
  await writeSession(root, projects["settings-project"], "footer-mobile", sessions.footerMobile, 0);
  await writeSession(root, projects["controls-project"], "clear-queue", sessions.clearQueue, 0);
  await writeSession(root, projects["controls-project"], "compaction-refusal", sessions.compactionRefusal, 0);
  await writeSession(root, projects["controls-project"], "compaction-refusal-lost-image", sessions.compactionRefusalLostImage, 0);
  await writeSession(root, projects["mobile-project"], "clear-queue-mobile", sessions.clearQueueMobile, 0);
  await writeSession(root, projects["prompt-project"], "assistant-error", sessions.assistantError, 0);
  await writeSession(root, projects["prompt-project"], "idle-typing", sessions.idleTyping, 0);
  await writeSession(root, projects["prompt-project"], "unfocused-read", sessions.unfocusedRead, 0);
  await writeSession(root, projects["mobile-project"], "parallel-subagents-mobile", sessions.parallelSubagentsMobile, 0);
  await writeSession(root, projects["controls-project"], "active-subagents", sessions.activeSubagents, 0);
  await writeSession(root, projects["mobile-project"], "active-subagents-mobile", sessions.activeSubagentsMobile, 0);
  await writePaginatedSubagentSession(root, projects["controls-project"], 0);
  await writeSession(root, projects["prompt-project"], "markdown-raw-desktop", sessions.markdownRawDesktop, 0);
  await writeSession(root, projects["mobile-project"], "markdown-raw-mobile", sessions.markdownRawMobile, 0);
  await writeSession(root, projects["prompt-project"], "markdown-fence-desktop", sessions.markdownFenceDesktop, 0);
  await writeSession(root, projects["mobile-project"], "markdown-fence-mobile", sessions.markdownFenceMobile, 0);
  await writeSession(root, projects["prompt-project"], "markdown-headings", sessions.markdownHeadings, 0);
  await writeSession(root, projects["prompt-project"], "answers", sessions.answers, 0);

  await writeSession(root, projects["prompt-project"], "quote-history", sessions.quoteHistory, 0);
  await writeSession(root, projects["prompt-project"], "fork", sessions.fork, 0);
  await writeSession(root, projects["prompt-project"], "tree", sessions.tree, 0);
  await writeSession(root, projects["bash-project"], "environment", sessions.environment, 0);
  await writeSession(root, projects["prompt-project"], "quote-live", sessions.quoteLive, 0);
  await writeSession(root, projects["mobile-project"], "quote-mobile-history", sessions.quoteMobileHistory, 0);
  await writeSession(root, projects["mobile-project"], "quote-mobile-live", sessions.quoteMobileLive, 0);
  await writeSession(root, projects["mobile-project"], "quote-iphone-history", sessions.quoteIphoneHistory, 0);
  await writeSession(root, projects["mobile-project"], "quote-iphone-live", sessions.quoteIphoneLive, 0);
  await writeSession(root, projects["prompt-project"], "live-tool-results", sessions.liveToolResults, 0);
  await writeSession(root, projects["prompt-project"], "live-errors", sessions.liveErrors, 0);
  await writeSession(root, projects["extension-project"], "live-custom-messages", sessions.liveCustomMessages, 0);
  await writeSession(root, projects["bash-project"], "live-shell", sessions.liveShell, 0);
  await writeSession(root, projects["extension-project"], "live-extension-ui", sessions.liveExtensionUi, 0);
  await writeSession(root, projects["settings-project"], "live-footer", sessions.liveFooter, 0);
  await writeSession(root, projects["controls-project"], "live-compaction", sessions.liveCompaction, 0);
  await writeSession(root, projects["prompt-project"], "live-thinking", sessions.liveThinking, 0);
  await writeSession(root, projects["prompt-project"], "palette-commands", sessions.paletteCommands, 0);
  await writeSession(root, projects["prompt-project"], "session-link", sessions.sessionLink, 0, { answer: replies.sessionLink });
  await writeSession(root, projects["prompt-project"], "sudo", sessions.sudo, 0);
  await writeSession(root, projects["mobile-project"], "sudo-mobile", sessions.sudoMobile, 0);
  await writeSession(root, projects["prompt-project"], "worker", sessions.worker, 0);
  await writeSession(root, projects["mobile-project"], "worker-mobile", sessions.workerMobile, 0);
  // A worker that `gripi worker add` saved, so that sessions can move to it. It doesn't exist, and the worker specs
  // answer for it.
  await mkdir(path.join(home, ".pi", "gripi"), { recursive: true });
  await writeFile(path.join(home, ".pi", "gripi", "workers.json"), `${JSON.stringify([{ name: "beelink", destination: "e2e@worker.invalid" }])}\n`);

  const configuredCwdsPath = path.join(state, "configured-cwds");
  await writeFile(configuredCwdsPath, `${projects["new-session-desktop"]}\n${projects["new-session-mobile"]}\n`);
  const manifestPath = path.join(root, "fixture.json");
  await writeFile(manifestPath, `${JSON.stringify({ root, projects, marker: sessions.marker }, null, 2)}\n`);

  return {
    root,
    home,
    state,
    projects,
    sessionsRoot,
    attachmentsRoot,
    configuredCwdsPath,
    manifestPath
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(process.argv[2] || ".e2e-fixture");
  console.log(JSON.stringify(await seedFixtures(root), null, 2));
}
