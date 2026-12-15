import { execFile } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import {
  SettingsManager,
  VERSION,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type SessionEntry,
  type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";

type RequestPayload = Record<string, unknown>;
type BridgeHandler = (payload: RequestPayload, ctx: ExtensionCommandContext) => Promise<RequestPayload> | RequestPayload;

const SUMMARY_MODES = new Set(["none", "default", "custom"]);
const TREE_FILTER_MODES = new Set(["default", "no-tools", "user-only", "labeled-only", "all"]);
const SETTINGS_ENTRY_TYPES = new Set(["label", "custom", "model_change", "thinking_level_change", "session_info"]);
const TREE_ENTRY_LIMIT = 1_000;
// Leave headroom below 1 MiB for settings and the bridge response envelope.
const TREE_ENTRIES_BYTES = 900 * 1024;
const TREE_PREVIEW_BYTES = 512;
const TREE_METADATA_BYTES = 1_024;
const ENTRY_ID_BYTES = 1024;
const LABEL_BYTES = 4096;
const CUSTOM_INSTRUCTIONS_BYTES = 64 * 1024;
// The history's reply crosses Pi's output as one line, which Gripi reads up to 65 MiB. Escaping it once more there at
// most triples 16 Mi characters.
const HISTORY_CHARACTERS = 16 * 1024 * 1024;
const HISTORY_ENTRY_CHARACTERS = 4 * 1024 * 1024;
const HISTORY_STRING_CHARACTERS = 1024 * 1024;
const HISTORY_SHORT_STRING_CHARACTERS = 1024;
const HISTORY_IMAGE_CHARACTERS = 48 * 1024 * 1024;
// What a tool of a Pi that finds sessions passes on of gripi's output.
const FIND_OUTPUT_CHARACTERS = 30_000;
// Gripi shows inline images of these types only, and numbers them among themselves.
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

type TreeFilterMode = "default" | "no-tools" | "user-only" | "labeled-only" | "all";

type ProjectedTreeEntry = {
  entryId: string;
  parentId: string | null;
  depth: number;
  type: string;
  role: string;
  text: string;
  timestamp: string;
  current: boolean;
  latest: boolean;
  label?: string;
  labelTimestamp?: string;
};

type TreeSnapshotPayload = {
  entries: ProjectedTreeEntry[];
  leafId: string | null;
  truncated: boolean;
  totalEntries: number;
};

function exceedsBytes(value: string, limit: number): boolean {
  return Buffer.byteLength(value, "utf8") > limit;
}

type NavigationPayload = RequestPayload & {
  entryId?: unknown;
  summary?: unknown;
  customInstructions?: unknown;
};

type LabelPayload = RequestPayload & {
  entryId?: unknown;
  label?: unknown;
};

function requestIdFrom(args: string): string | undefined {
  const requestId = args.trim().split(/\s+/, 1)[0];
  return requestId && /^[a-f0-9]+$/i.test(requestId) ? requestId : undefined;
}

function parsePayload(args: string): RequestPayload {
  const [, encodedPayload, ...extra] = args.trim().split(/\s+/);
  if (!encodedPayload || extra.length > 0) throw new Error("Invalid extension request payload");

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
    return payload as RequestPayload;
  } catch {
    throw new Error("Invalid extension request payload");
  }
}

function respond(ctx: ExtensionCommandContext, command: string, requestId: string, result: RequestPayload): void {
  ctx.ui.setStatus(`${command}:${requestId}`, JSON.stringify(result));
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Extension command failed";
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      !!part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function editorTextForEntry(entry: SessionEntry | undefined): string | undefined {
  if (entry?.type === "message" && entry.message.role === "user") return contentText(entry.message.content);
  if (entry?.type === "custom_message") return contentText(entry.content);
  return undefined;
}

function boundedText(value: unknown, byteLimit: number): string {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= byteLimit) return text;

  const omission = "…";
  const bytes = Buffer.from(text, "utf8");
  let end = byteLimit - Buffer.byteLength(omission, "utf8");
  while (end > 0) {
    try {
      return `${new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end))}${omission}`;
    } catch {
      end -= 1;
    }
  }
  return omission;
}

function boundedMetadata(value: unknown): string | null {
  return value === null || value === undefined ? null : boundedText(value, TREE_METADATA_BYTES);
}

function previewText(value: unknown): string {
  return boundedText(String(value ?? "").replace(/\s+/g, " ").trim(), TREE_PREVIEW_BYTES);
}

function entryRole(entry: SessionEntry): string {
  if (entry.type === "message") return entry.message.role || "message";
  if (entry.type === "custom_message") return "custom";
  if (entry.type === "branch_summary") return "summary";
  if (entry.type === "compaction") return "compact";
  return entry.type;
}

function entryText(entry: SessionEntry): string {
  if (entry.type === "message") return contentText(entry.message.content);
  if (entry.type === "custom_message") return contentText(entry.content);
  if (entry.type === "branch_summary" || entry.type === "compaction") return entry.summary;
  return "";
}

function visibleEntry(entry: SessionEntry, node: SessionTreeNode, leafId: string | null, filterMode: TreeFilterMode): boolean {
  if (entry.type === "message" && entry.message.role === "assistant" && entry.id !== leafId) {
    const hasText = contentText(entry.message.content).trim().length > 0;
    const stopReason = "stopReason" in entry.message ? entry.message.stopReason : undefined;
    const unusualStop = !!stopReason && stopReason !== "stop" && stopReason !== "toolUse";
    if (!hasText && !unusualStop) return false;
  }

  if (filterMode === "user-only") return entry.type === "message" && entry.message.role === "user";
  if (filterMode === "no-tools") {
    return !SETTINGS_ENTRY_TYPES.has(entry.type) && !(entry.type === "message" && entry.message.role === "toolResult");
  }
  if (filterMode === "labeled-only") return node.label !== undefined;
  if (filterMode === "all") return true;
  return !SETTINGS_ENTRY_TYPES.has(entry.type);
}

function activeSubtrees(roots: SessionTreeNode[], leafId: string | null): Map<SessionTreeNode, boolean> {
  const nodes: SessionTreeNode[] = [];
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    nodes.push(node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]);
  }

  const result = new Map<SessionTreeNode, boolean>();
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    result.set(node, leafId !== null && (node.entry.id === leafId || node.children.some((child) => result.get(child))));
  }
  return result;
}

function activeFirst(nodes: SessionTreeNode[], active: Map<SessionTreeNode, boolean>): SessionTreeNode[] {
  return [...nodes.filter((node) => active.get(node)), ...nodes.filter((node) => !active.get(node))];
}

function projectedEntry(entry: SessionEntry, node: SessionTreeNode, parentId: string | null, depth: number): ProjectedTreeEntry {
  const projected: ProjectedTreeEntry = {
    entryId: boundedMetadata(entry.id)!,
    parentId: boundedMetadata(parentId),
    depth,
    type: boundedMetadata(entry.type)!,
    role: boundedMetadata(entryRole(entry))!,
    text: previewText(entryText(entry)),
    timestamp: boundedMetadata(entry.timestamp)!,
    current: false,
    latest: false,
  };
  if (node.label !== undefined) projected.label = boundedText(node.label, TREE_PREVIEW_BYTES);
  if (node.labelTimestamp !== undefined) projected.labelTimestamp = boundedMetadata(node.labelTimestamp)!;
  return projected;
}

function serializedEntryBytes(entry: ProjectedTreeEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

function retainMarkedEntries(entries: ProjectedTreeEntry[], markedEntries: Array<ProjectedTreeEntry | null>): void {
  const marked = [...new Map(markedEntries.filter((entry): entry is ProjectedTreeEntry => entry !== null).map((entry) => [entry.entryId, entry])).values()];
  const markedIds = new Set(marked.map((entry) => entry.entryId));
  const retainedIds = new Set(entries.map((entry) => entry.entryId));
  const missing = marked.filter((entry) => !retainedIds.has(entry.entryId));
  const missingBytes = missing.reduce((total, entry) => total + serializedEntryBytes(entry), 0);
  let entriesBytes = entries.reduce((total, entry) => total + serializedEntryBytes(entry), 0);
  while (entries.length + missing.length > TREE_ENTRY_LIMIT || entriesBytes + missingBytes > TREE_ENTRIES_BYTES) {
    let removableIndex = entries.length - 1;
    while (removableIndex >= 0 && markedIds.has(entries[removableIndex].entryId)) removableIndex -= 1;
    if (removableIndex < 0) break;
    entriesBytes -= serializedEntryBytes(entries[removableIndex]);
    entries.splice(removableIndex, 1);
  }
  entries.push(...missing.map((entry) => ({ ...entry })));

  const finalIds = new Set(entries.map((entry) => entry.entryId));
  const depths = new Map<string, number>();
  for (const entry of entries) {
    if (entry.parentId === null || !finalIds.has(entry.parentId) || !depths.has(entry.parentId)) entry.parentId = null;
    entry.depth = entry.parentId === null ? 0 : depths.get(entry.parentId)! + 1;
    depths.set(entry.entryId, entry.depth);
  }
}

function projectTree(tree: SessionTreeNode[], leafId: string | null, filterMode: TreeFilterMode): TreeSnapshotPayload {
  const visible: ProjectedTreeEntry[] = [];
  let visibleBytes = 0;
  let totalEntries = 0;
  let currentProjection: ProjectedTreeEntry | null = null;
  let latestProjection: ProjectedTreeEntry | null = null;
  let latestTimestamp: string | null = null;
  const active = activeSubtrees(tree, leafId);
  const stack: Array<[SessionTreeNode, string | null, number, ProjectedTreeEntry | null]> = activeFirst(tree, active)
    .reverse()
    .map((node) => [node, null, 0, null]);

  while (stack.length > 0) {
    const [node, visibleParentId, visibleDepth, visibleAncestor] = stack.pop()!;
    const entry = node.entry;
    const isVisible = visibleEntry(entry, node, leafId, filterMode);
    const projection = isVisible ? projectedEntry(entry, node, visibleParentId, visibleDepth) : null;
    const nearestVisible = projection ?? visibleAncestor;
    if (entry.id === leafId) currentProjection = nearestVisible;
    if (entry.id && (latestTimestamp === null || entry.timestamp >= latestTimestamp)) {
      latestProjection = nearestVisible;
      latestTimestamp = entry.timestamp;
    }

    const childParentId = isVisible ? entry.id : visibleParentId;
    const childDepth = isVisible ? visibleDepth + 1 : visibleDepth;
    for (const child of activeFirst(node.children, active).reverse()) {
      stack.push([child, childParentId, childDepth, nearestVisible]);
    }
    if (!projection) continue;

    totalEntries += 1;
    const projectionBytes = serializedEntryBytes(projection);
    if (visible.length < TREE_ENTRY_LIMIT && visibleBytes + projectionBytes <= TREE_ENTRIES_BYTES) {
      visible.push(projection);
      visibleBytes += projectionBytes;
    }
  }

  retainMarkedEntries(visible, [currentProjection, latestProjection]);
  const currentId = currentProjection?.entryId;
  const latestId = latestProjection?.entryId;
  for (const entry of visible) {
    entry.current = entry.entryId === currentId;
    entry.latest = entry.entryId === latestId;
  }
  return {
    entries: visible,
    leafId: boundedMetadata(leafId),
    truncated: totalEntries > visible.length,
    totalEntries,
  };
}

function tooLargeNote(characters: number): string {
  return `Message too large to show (${(characters / (1024 * 1024)).toFixed(1)}MB)`;
}

// A copy of the entry in which image data becomes "-", as Gripi's withoutImageData does, so images keep their numbers,
// and strings over the limit become a note.
function historyJSON(entry: SessionEntry, stringLimit: number, note: (characters: number) => string): string {
  return JSON.stringify(entry, function (this: Record<string, unknown>, key: string, value: unknown) {
    if (key === "data" && this.type === "image" && typeof value === "string" && value) return "-";
    if (typeof value === "string" && value.length > stringLimit) return note(value.length);
    return value;
  });
}

function historyEntryJSON(entry: SessionEntry): string {
  const json = historyJSON(entry, HISTORY_STRING_CHARACTERS, tooLargeNote);
  return json.length <= HISTORY_ENTRY_CHARACTERS ? json : historyJSON(entry, HISTORY_SHORT_STRING_CHARACTERS, () => tooLargeNote(json.length));
}

// The newest entries of the current branch that fit the limit.
function history(branch: SessionEntry[]): unknown[] {
  const entries: unknown[] = [];
  let characters = 0;
  for (let index = branch.length - 1; index >= 0; index--) {
    const json = historyEntryJSON(branch[index]);
    characters += json.length;
    if (characters > HISTORY_CHARACTERS) break;
    entries.push(JSON.parse(json));
  }
  return entries.reverse();
}

function historyImage(entry: SessionEntry | undefined, index: unknown): { data: string; mimeType: string } {
  const content = entry?.type === "message" ? entry.message.content : entry?.type === "custom_message" ? entry.content : undefined;
  const images = (Array.isArray(content) ? content : []).filter((part): part is { type: "image"; data: string; mimeType: string } =>
    part?.type === "image" && IMAGE_MIME_TYPES.has(part.mimeType) && typeof part.data === "string" && part.data !== "");
  const image = typeof index === "number" ? images[index] : undefined;
  if (!image) throw new Error("Image not found");
  if (image.data.length > HISTORY_IMAGE_CHARACTERS) throw new Error("Image is too large");
  return { data: image.data, mimeType: image.mimeType };
}

function registerBridgeCommand(pi: ExtensionAPI, name: string, description: string, handler: BridgeHandler): void {
  pi.registerCommand(name, {
    description,
    handler: async (args, ctx) => {
      const requestId = requestIdFrom(args);
      if (!requestId) return;

      try {
        respond(ctx, name, requestId, { ok: true, ...await handler(parsePayload(args), ctx) });
      } catch (error) {
        respond(ctx, name, requestId, { ok: false, error: errorMessage(error) });
      }
    },
  });
}

// Gripi's sidebar asks a hidden Pi for the sessions about a search, with GRIPI_FIND_SESSIONS set to the gripi command.
// That Pi has only these tools, which search the user's sessions within the sidebar's filters and read any of them.
function registerFindTools(pi: ExtensionAPI, gripi: string): void {
  const filters = process.env.GRIPI_FIND_CWD ? ["--cwd", process.env.GRIPI_FIND_CWD] : [];
  const run = (args: string[], signal: AbortSignal | undefined, empty: string) => new Promise<{ content: { type: "text"; text: string }[]; details: Record<string, never> }>((resolve, reject) => {
    execFile(gripi, args, { signal, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      const text = stdout.length > FIND_OUTPUT_CHARACTERS ? `${stdout.slice(0, FIND_OUTPUT_CHARACTERS)}\n[cut]` : stdout;
      resolve({ content: [{ type: "text", text: text || empty }], details: {} });
    });
  });
  pi.registerTool({
    name: "search_sessions",
    label: "Search sessions",
    description: "Lists the user's sessions whose conversation holds a text, ignoring case: the 20 most recently active, each with its ID, state, age, project and name, and its latest matches.",
    parameters: { type: "object", properties: { text: { type: "string", description: "The literal text to find" } }, required: ["text"] },
    execute: (_toolCallId, params, signal) => run(["search", ...filters, "--", params.text], signal, "No session holds this text."),
  });
  pi.registerTool({
    name: "show_session",
    label: "Show session",
    description: "Prints the recent conversation of one of the user's sessions.",
    parameters: { type: "object", properties: { id: { type: "string", description: "The session's ID" } }, required: ["id"] },
    execute: (_toolCallId, params, signal) => run(["show", "--all", "--", params.id], signal, "The session has no messages."),
  });
}

function supportsExplicitModelDefault(version: string): boolean {
  // Before 0.84.3 Pi's session-level model change implicitly saved the global default.
  const match = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  return major > 0 || minor > 84 || (minor === 84 && (patch > 3 || (patch === 3 && !match[4])));
}

function globalSettingsManager(cwd: string): SettingsManager {
  // Ignore project overrides, even when Pi trusts the project for the active session.
  return SettingsManager.create(cwd, undefined, { projectTrusted: false });
}

export default function (pi: ExtensionAPI) {
  let settingsManager: SettingsManager;
  const canSaveDefault = supportsExplicitModelDefault(VERSION);
  if (process.env.GRIPI_FIND_SESSIONS) registerFindTools(pi, process.env.GRIPI_FIND_SESSIONS);

  pi.on("session_start", (_event, ctx) => {
    settingsManager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
  });

  pi.registerCommand("gripi_reload", {
    description: "Reload Pi resources from Gripi",
    handler: async (args, ctx) => {
      const requestId = requestIdFrom(args);
      if (!requestId) return;
      const ui = ctx.ui;

      try {
        parsePayload(args);
        if (!ctx.isIdle()) throw new Error("Session is busy");

        await ctx.reload();
        ui.setStatus(`gripi_reload:${requestId}`, JSON.stringify({ ok: true }));
      } catch (error) {
        ui.setStatus(`gripi_reload:${requestId}`, JSON.stringify({ ok: false, error: errorMessage(error) }));
      }
    },
  });

  registerBridgeCommand(pi, "gripi_tree_navigate", "Navigate the current session tree from Gripi", async (requestPayload, ctx) => {
    if (!ctx.isIdle()) throw new Error("Session is busy");
    const payload = requestPayload as NavigationPayload;
    if (typeof payload.entryId !== "string" || !payload.entryId) throw new Error("Tree entry id is required");
    if (exceedsBytes(payload.entryId, ENTRY_ID_BYTES)) throw new Error("Tree entry id is too long");
    if (typeof payload.summary !== "string" || !SUMMARY_MODES.has(payload.summary)) throw new Error("Invalid summary mode");
    if (payload.summary === "custom" && (typeof payload.customInstructions !== "string" || !payload.customInstructions.trim())) {
      throw new Error("Custom summary instructions are required");
    }
    const customInstructions = payload.summary === "custom" ? (payload.customInstructions as string).trim() : undefined;
    if (customInstructions && exceedsBytes(customInstructions, CUSTOM_INSTRUCTIONS_BYTES)) throw new Error("Custom summary instructions are too long");

    const editorText = payload.entryId === ctx.sessionManager.getLeafId()
      ? undefined
      : editorTextForEntry(ctx.sessionManager.getEntry(payload.entryId));
    const result = await ctx.navigateTree(payload.entryId, {
      summarize: payload.summary !== "none",
      customInstructions,
    });
    return { cancelled: result.cancelled, editorText: result.cancelled ? undefined : editorText };
  });

  registerBridgeCommand(pi, "gripi_tree_snapshot", "Report a bounded session tree snapshot to Gripi", (requestPayload, ctx) => {
    const requestedFilter = requestPayload.filter;
    if (requestedFilter !== undefined && (typeof requestedFilter !== "string" || !TREE_FILTER_MODES.has(requestedFilter))) {
      throw new Error("Invalid tree filter");
    }
    const effectiveFilter = (requestedFilter ?? settingsManager.getTreeFilterMode()) as TreeFilterMode;
    const snapshot = projectTree(ctx.sessionManager.getTree(), ctx.sessionManager.getLeafId(), effectiveFilter);
    return {
      ...snapshot,
      filter: effectiveFilter,
      settings: {
        treeFilterMode: settingsManager.getTreeFilterMode(),
        branchSummary: { skipPrompt: settingsManager.getBranchSummarySkipPrompt() },
      },
    };
  });

  registerBridgeCommand(pi, "gripi_tree_leaf", "Report the current session tree leaf to Gripi", (_requestPayload, ctx) => ({
    leafId: boundedMetadata(ctx.sessionManager.getLeafId()),
  }));

  // Pi resolves `enabledModels` and `--models` itself; reporting its result keeps Gripi from re-implementing the patterns.
  registerBridgeCommand(pi, "gripi_scoped_models", "Report the session's scoped models and Pi's global default to Gripi", (_requestPayload, ctx) => {
    const settings = globalSettingsManager(ctx.cwd);
    const provider = settings.getDefaultProvider();
    const id = settings.getDefaultModel();
    return {
      // Omit scope on older Pi releases that do not expose it; an empty list means no scoping.
      models: ctx.scopedModels?.map(({ model }) => ({ provider: model.provider, id: model.id })),
      defaultModel: typeof provider === "string" && provider && typeof id === "string" && id ? { provider, id } : null,
      canSaveDefault,
      contextTokens: ctx.getContextUsage()?.tokens ?? null,
    };
  });

  registerBridgeCommand(pi, "gripi_save_default", "Save the current model and thinking level as Pi's global defaults from Gripi", async (requestPayload, ctx) => {
    if (!canSaveDefault) throw new Error("Saving the default explicitly requires Pi 0.84.3 or later");
    const model = ctx.model;
    if (!model || requestPayload.provider !== model.provider || requestPayload.id !== model.id) {
      throw new Error("Only the current session model can be saved as the default");
    }

    const settings = globalSettingsManager(ctx.cwd);
    settings.setDefaultModelAndProvider(model.provider, model.id);
    settings.setDefaultThinkingLevel(pi.getThinkingLevel());
    // Like Pi's Ctrl+S, extend an existing scope or new sessions fall back to its first model.
    const scope = ctx.scopedModels;
    const enabled = settings.getEnabledModels();
    if (scope?.length && enabled?.length && !scope.some((entry) => entry.model.provider === model.provider && entry.model.id === model.id)) {
      const reference = `${model.provider}/${model.id}`;
      if (!enabled.some((pattern) => pattern.toLowerCase() === reference.toLowerCase())) {
        settings.setEnabledModels([...enabled, reference]);
      }
    }
    await settings.flush();
    const [failure] = settings.drainErrors();
    if (failure) throw failure.error;
    return {};
  });

  // A session that Pi keeps only in memory has no file that Gripi could read its history from.
  registerBridgeCommand(pi, "gripi_history", "Report the current branch's latest entries to Gripi", (_requestPayload, ctx) => ({
    entries: history(ctx.sessionManager.getBranch()),
  }));

  // Gripi continues a session that Pi keeps only in memory in a folder, as Pi's fork of this file there.
  registerBridgeCommand(pi, "gripi_save_session", "Write the session that Pi keeps in memory to a new file for Gripi", (requestPayload, ctx) => {
    if (!ctx.isIdle()) throw new Error("Session is busy");
    const path = requestPayload.path;
    const header = ctx.sessionManager.getHeader();
    if (typeof path !== "string" || !path) throw new Error("File path is required");
    if (!header) throw new Error("Session has no header");
    const file = openSync(path, "wx", 0o600);
    try {
      for (const record of [header, ...ctx.sessionManager.getEntries()]) writeFileSync(file, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(file);
    }
    return {};
  });

  registerBridgeCommand(pi, "gripi_history_image", "Report an image of a session entry to Gripi", (requestPayload, ctx) => {
    const entryId = requestPayload.entryId;
    if (typeof entryId !== "string" || exceedsBytes(entryId, ENTRY_ID_BYTES)) throw new Error("Image not found");
    return historyImage(ctx.sessionManager.getEntry(entryId), requestPayload.index);
  });

  registerBridgeCommand(pi, "gripi_tree_label", "Set or clear a native Pi tree label from Gripi", (requestPayload, ctx) => {
    if (!ctx.isIdle()) throw new Error("Session is busy");
    const payload = requestPayload as LabelPayload;
    if (typeof payload.entryId !== "string" || !payload.entryId) throw new Error("Tree entry id is required");
    if (exceedsBytes(payload.entryId, ENTRY_ID_BYTES)) throw new Error("Tree entry id is too long");
    if (!ctx.sessionManager.getEntry(payload.entryId)) throw new Error(`Tree entry not found: ${payload.entryId}`);
    if (payload.label !== null && typeof payload.label !== "string") throw new Error("Invalid label");
    const label = typeof payload.label === "string" ? payload.label.trim() || undefined : undefined;
    if (label && exceedsBytes(label, LABEL_BYTES)) throw new Error("Label is too long");
    pi.setLabel(payload.entryId, label);
    return { entryId: payload.entryId, label: label ?? null };
  });
}
