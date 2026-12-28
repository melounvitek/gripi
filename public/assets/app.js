import { ESCAPE_STOP_CONFIRMATION_WINDOW_MS, SESSION_PRELOAD_MAX_AGE_MS, SESSION_SWITCH_TIMEOUT_MS, STALE_SESSION_REFRESH_AFTER_MS } from "./constants.js";
import { AsyncGeneration } from "./async_generation.js";
import { parseNativeBash } from "./bash.js";
import { downloadResponse } from "./downloads.js";
import {
  eventErrorText,
  eventStatusText,
  eventTimestamp,
  extensionUiRequestNotice,
  formatWaitDuration,
  imageAttachmentLabel,
  notificationReplyPreview,
  sessionAuthGuidanceSlashCommand,
  sessionCloneSlashCommand,
  sessionCompactSlashCommand,
  sessionExportSlashCommand,
  sessionForkSlashCommand,
  sessionModelSlashCommand,
  sessionNameFromEvent,
  sessionNameSlashCommand,
  sessionNewSlashCommand,
  sessionReloadSlashCommand,
  sessionTreeSlashCommand,
  stableTextHash
} from "./formatting.js";
import { matchingPickerModels, modelSettingsKey, scopedPickerModels, selectedThinkingLevel, sortedPickerModels, supportedThinkingLevels } from "./model.js";
import {
  currentSessionFindNavigationShortcut,
  isCtrlOrMetaShortcut,
  keyboardScrollKey,
  recentSessionShortcutFromEvent,
  sessionSearchShortcut
} from "./shortcuts.js";
import { sessionFragmentUrl, sessionUrl, withReadState } from "./urls.js";
import { GatewayUpdateController } from "./gateway_update_controller.js";
import { ResourceUsageController } from "./resource_usage_controller.js";
import { BrowserAccessRequestController, WorkspaceAccessRequestController } from "./access_request_controllers.js";
import { ProjectSelectController } from "./project_select_controller.js";
import { NewSessionFormController } from "./new_session_form_controller.js";
import { SessionActionsController } from "./session_actions_controller.js";
import { SidebarController } from "./sidebar_controller.js";
import { ConversationController } from "./conversation_controller.js";
import { CommandPaletteController } from "./command_palette_controller.js";
import { EnvironmentController } from "./environment_controller.js";
import { ComposerAutocompleteController } from "./composer_autocomplete_controller.js";
import { CurrentSessionFindController } from "./current_session_find_controller.js";
import { LiveMessageParser } from "./live_message_parser.js";
import { LiveMessageRenderer } from "./live_message_renderer.js";
import { ServerMarkdownRenderer } from "./server_markdown_renderer.js";
import { activateToolOutputRegion, enhanceMarkdown, enhanceMessageLinks, movePickerCursor } from "./dom.js";
import { eventPollCurrent, eventPollingDelay } from "./polling.js";
import { extensionUiRequestExpired, extensionUiResponseDisposition } from "./extension_ui.js";
import { TreeSessionController } from "./tree_session_controller.js";
import { ImageViewerController } from "./image_viewer_controller.js";
import { NotificationPresenceController } from "./notification_presence.js";
import { WebPushController } from "./web_push.js";
import { VoiceCallController } from "./voice_call_controller.js";
import { HermesPanelController } from "./hermes_panel_controller.js";
import { ScratchController } from "./scratch_controller.js";
import { SudoPromptController } from "./sudo_prompt_controller.js";
import { PcApprovalsController } from "./pc_approvals_controller.js";
import { WorkerController } from "./worker_controller.js";
import { WorkerPickerController } from "./worker_picker_controller.js";

const gatewayUpdateController = new GatewayUpdateController(document, window, { closeModal, copyText });
const resourceUsageController = new ResourceUsageController(document, window);
const hermesPanelController = new HermesPanelController(document, window, currentSessionPath, () => commandPaletteController.toggle(), focusConversation, (action) => voiceCallController.shortcut(action), () => {
  notificationPresenceController.reportCurrent();
  markCurrentSessionRead();
});
const scratchController = new ScratchController(document, window, focusConversation, openSessionLink, (path) => openNewSessionModal({ path, scratch: true }), takeBackHeldSubmission);
// The Hermes panel's page and the scratch overlay's share sessionStorage with the page around them, so they keep their
// notification identity apart. Gripi notifies of nothing in a scratch session, so its page reports none.
const notificationPresenceController = new NotificationPresenceController(document, window, scratchController.page ? () => "" : currentSessionPath, undefined, undefined, hermesPanelController.panelPage ? ":hermes-panel" : scratchController.page ? ":scratch" : "", () => hermesPanelController.lookedAt());
const webPushController = new WebPushController(window, navigator, undefined, updateNotificationToggle);
const notifyAccessRequest = (title, body, tag) =>
  showGripiNotification(title, body, window.location.href, tag).catch(() => {});
const browserAccessController = new BrowserAccessRequestController(document, notifyAccessRequest);
const workspaceAccessController = new WorkspaceAccessRequestController(document, notifyAccessRequest);
const projectSelectController = new ProjectSelectController(document, window);
const newSessionFormController = new NewSessionFormController(document, window);
const sidebarController = new SidebarController(
  document,
  window,
  projectSelectController,
  gatewayUpdateController,
  (name, body, url, tag, sessionPath) => {
    if (webPushController.enabled() || sessionIsActivelyViewed(sessionPath)) return;
    showGripiNotification(name, body, url, tag).catch(() => {});
  }
);
const sessionActionsController = new SessionActionsController(document, window, {
  currentSessionPath: () => currentSessionPath(),
  detachSession: (paths) => detachSession(paths).catch(() => {}),
  openModal: (modal) => openModal(modal),
  closeModal: (modal) => closeModal(modal),
  refresh: () => sidebarController.refresh({ force: true }),
  renamed: ({ session, name }) => sidebarController.updateSessionName(session, name),
  showStatus: (message) => showStatus(message, true)
});

let conversationPanel = null;
let liveOutput = null;
let promptForm = null;
let abortForm = null;
let promptTextarea = null;
let promptSessionInput = null;
let sendButton = null;
let sendControl = null;
let sendMenuToggle = null;
let sendMenu = null;
let streamingBehaviorSelection = "steer";
let keyboardStreamingBehaviorOverride = null;
let composerStopButton = null;
let attachButton = null;
let attachmentTray = null;
let imageInput = null;
let composerState = null;
let abortButton = null;
let commandList = null;
let highlightedCommandIndex = 0;
let conversationScroll = null;
let sessionStatusBar = null;
let reconnectBanner = null;
let liveAgentRunning = false;
let liveBash = null;
let liveBusySince = null;
let liveErrorText = "";
let liveStatusModel = null;
let liveStatusThinking = null;
let modelSettingsModels = [];
let modelSettingsScopedModels = [];
let modelSettingsVisibleModels = [];
let modelSettingsScope = "all";
let modelSettingsActiveIndex = 0;
let modelSettingsPending = false;
let modelSettingsCurrentModel = null;
let modelSettingsDefaultModel = null;
let modelSettingsCurrentThinking = "off";
let modelSettingsPreferredThinking = "off";
let modelSettingsContextTokens = null;
let modelSettingsOperationGeneration = 0;
let thinkingCyclePending = false;
let pendingImages = [];
let escapeStopConfirmationExpiresAt = 0;
let escapeStopConfirmationTimer = null;
const stoppingSessionPaths = new Set();
let eventPollTimer = null;
let eventPollInFlight = false;
let lastEventPollFailed = false;
let eventPollAbortController = null;
let eventPollResumeTimer = null;
let markReadInFlight = false;
const markReadQueued = new Map();
let markReadAfterVisible = null;
let hiddenAt = null;
let lastSessionSyncAt = Date.now();
let lastEventSeq = 0;
let lastQueueSeq = 0;
let queueViewGeneration = 0;
const BLOCKED_SYNC_MODES = ["external_follow", "conflict", "folder_missing"];
// Match Pi CLI's working indicator: default label and pi-tui Loader frames.
const WORKING_LABEL = "Working";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let waitingForOutputSince = null;
let waitingForOutputTimer = null;
let waitingForOutputLabel = WORKING_LABEL;
let spinnerTimer = null;
let spinnerFrame = 0;
let extensionUiModal = null;
let extensionUiForm = null;
let extensionUiTitle = null;
let extensionUiMessage = null;
let extensionUiError = null;
let extensionUiOptions = null;
let extensionUiInput = null;
let extensionUiEditor = null;
let extensionUiSubmit = null;
let extensionUiHint = null;
let extensionWidgetsAboveContainer = null;
let extensionWidgetsBelowContainer = null;
let activeExtensionUiRequest = null;
let extensionUiRequestQueue = [];
let extensionUiTimeoutTimer = null;
let extensionUiDeliveryPending = false;
let extensionUiControlsBound = false;
let extensionWidgets = new Map();
let baseDocumentTitle = document.title;
let extensionDocumentTitle = null;
let lastBoundSessionPath = null;
let emptyEventPollCount = 0;
let sessionViewGeneration = 0;
const sessionSwitchGeneration = new AsyncGeneration();
let sessionSwitchAbortController = null;
let sessionPreload = null;
// Where each session was scrolled to when this tab last left it, so returning to it keeps the place.
const sessionScrollSnapshots = new Map();
let sessionNavigationPending = false;
let promptSubmissionGeneration = 0;
// The start of a new quick session's Pi, which the page's view waits for, and the message that the page holds for it.
let scratchPiStart = null;
let heldSubmission = null;
let sessionStatusRequestVersion = 0;
let notificationRegistration = null;
const notifiedFinalReplyKeys = new Set();
let pendingFinalAssistantReply = null;
const MAIN_SESSION_HISTORY_KEY = "gripi-main-session-history";
const conversationController = new ConversationController(document, window);
const currentSessionFindController = new CurrentSessionFindController(document, conversationController);
const composerAutocompleteController = new ComposerAutocompleteController(document, {
  currentSessionPath: () => currentSessionPath()
});
const liveMessageParser = new LiveMessageParser(document.body.dataset.homeDir || "");
const serverMarkdownRenderer = new ServerMarkdownRenderer(document, conversationController);
const imageViewerController = new ImageViewerController(document, window);
const liveMessageRenderer = new LiveMessageRenderer(document, conversationController, liveMessageParser, serverMarkdownRenderer, imageViewerController);
imageViewerController.bind();
conversationController.historyEnhancer = (root) => liveMessageRenderer.hydrateTerminalOutputs(root, { notify: false });
conversationController.historyReconciler = (root) => liveMessageRenderer.reconcilePersistedToolResults(root);
const commandPaletteController = new CommandPaletteController(document, {
  openModal,
  closeModal,
  modalIsOpen,
  currentSessionPath,
  previousSessionPath: () => readMainSessionHistory().previous,
  openSession: (path) => switchSession(sessionUrl(path), { push: true, focus: true, used: true }),
  // What the sidebar's row menu calls, for a row the palette lists instead.
  deleteSession: (session) => {
    sessionActionsController.target = null;
    sessionActionsController.openDelete(session);
  },
  syncSpinners,
  commands: commandPaletteCommands,
  piCommands: piPaletteCommands
});
const environmentController = new EnvironmentController(document, window, { openModal });
// What takes the editor's place gets the focus from it, unless the editor holds a message, whose typing would go on there.
const editorPlaceCanFocus = () => automaticComposerFocusEnabled() && !modalIsOpen() &&
  (document.activeElement === promptTextarea ? !promptTextarea.value : !editableElement(document.activeElement));
// Unlike a dialog, the prompt leaves polling on, which notices its request answered elsewhere.
const sudoPromptController = new SudoPromptController(window, { canFocus: editorPlaceCanFocus });
const pcApprovalsController = new PcApprovalsController(document, window);
// Polling brings the worker's state, which its block in the editor's place shows.
const workerController = new WorkerController(document, window, {
  sessionPath: () => currentSessionPath(),
  canFocus: editorPlaceCanFocus,
  refresh: () => scheduleNextEventPoll(0),
  stateChanged: () => sidebarController.requestRefresh(),
  homePath: (path) => liveMessageParser.displayHomePath(path),
  failed: (message) => showCurrentActiveTask("error", message)
});
const workerPickerController = new WorkerPickerController(document, window, {
  openModal,
  closeModal,
  sessionPath: () => currentSessionPath(),
  homePath: (path) => liveMessageParser.displayHomePath(path),
  move: (worker, repository) => workerController.move(worker, repository),
  forward: (port) => workerController.forward(port),
  refresh: () => scheduleNextEventPoll(0)
});
const voiceCallController = new VoiceCallController(window, {
  // Like the palette's commands, without the composer's draft and attachments.
  send: async (text) => {
    const sent = await sendPrompt(text, null, { composer: false });
    if (sent !== true) throw new Error(sent || "The message was not sent");
  },
  stop: () => abortForm?.requestSubmit(),
  busy: () => liveAgentRunning,
  messages: () => [...conversationScroll.querySelectorAll("article.message")],
  failed: (message) => showCurrentActiveTask("error", message),
  callChanged: (calling) => notificationPresenceController.callChanged(calling)
});
const treeSessionController = new TreeSessionController(document, window, {
  currentSessionPath: () => currentSessionPath(),
  addSessionViewFormParams: (formData) => addSessionViewFormParams(formData),
  openModal: (modal) => openModal(modal),
  closeModal: (modal) => closeModal(modal),
  showSessionSwitching: () => showSessionSwitching(),
  hideSessionSwitching: () => hideSessionSwitching(),
  restoreEditorText: (text) => {
    if (promptTextarea && !promptTextarea.value) {
      promptTextarea.value = text;
      resizePromptTextarea();
    }
  },
  navigate: async (payload) => {
    if (promptTextarea && !promptTextarea.value && payload?.editorText !== undefined) {
      promptTextarea.value = payload.editorText;
      resizePromptTextarea();
    }
    await refreshCurrentSessionPreservingComposer();
    setComposerState("idle", "", { focus: false });
    syncComposerFocus();
    showStatus("Tree position selected", true);
    scheduleNextEventPoll(0);
  }
});

function bindSessionDom() {
  conversationPanel = document.querySelector(".conversation-panel");
  sidebarController.syncVisibilityToggle();
  liveOutput = document.getElementById("live-output");
  promptForm = document.querySelector(".prompt-form");
  abortForm = document.getElementById("abort-form");
  promptTextarea = promptForm?.querySelector("textarea") || null;
  extensionUiModal = document.querySelector('[data-modal="extension-ui-modal"]');
  extensionUiForm = extensionUiModal?.querySelector("[data-extension-ui-form]") || null;
  extensionUiTitle = extensionUiModal?.querySelector("[data-extension-ui-title]") || null;
  extensionUiMessage = extensionUiModal?.querySelector("[data-extension-ui-message]") || null;
  extensionUiError = extensionUiModal?.querySelector("[data-extension-ui-error]") || null;
  extensionUiOptions = extensionUiModal?.querySelector("[data-extension-ui-options]") || null;
  extensionUiInput = extensionUiModal?.querySelector("[data-extension-ui-input]") || null;
  extensionUiEditor = extensionUiModal?.querySelector("[data-extension-ui-editor]") || null;
  extensionUiSubmit = extensionUiModal?.querySelector("[data-extension-ui-submit]") || null;
  extensionUiHint = extensionUiModal?.querySelector("[data-extension-ui-hint]") || null;
  extensionWidgetsAboveContainer = document.querySelector("[data-extension-widgets-above]");
  extensionWidgetsBelowContainer = document.querySelector("[data-extension-widgets-below]");
  promptSessionInput = promptForm?.querySelector('input[name="session"]') || null;
  sendButton = promptForm?.querySelector(".send-button") || null;
  sendControl = promptForm?.querySelector(".send-control") || null;
  sendMenuToggle = promptForm?.querySelector("[data-send-menu-toggle]") || null;
  sendMenu = promptForm?.querySelector("[data-send-menu]") || null;
  streamingBehaviorSelection = "steer";
  keyboardStreamingBehaviorOverride = null;
  composerStopButton = document.querySelector(".session-header .composer-stop-button") || null;
  attachButton = promptForm?.querySelector(".attach-button") || null;
  attachmentTray = promptForm?.querySelector(".attachment-tray") || null;
  imageInput = promptForm?.querySelector(".image-input") || null;
  composerState = document.querySelector(".composer-state");
  abortButton = document.querySelector(".abort-button");
  commandList = document.getElementById("command-list");
  highlightedCommandIndex = 0;
  projectSelectController.initialize(conversationPanel);
  conversationController.bind(promptTextarea);
  composerAutocompleteController.bind(promptTextarea, document.getElementById("composer-path-list"));
  conversationScroll = conversationController.element;
  liveMessageRenderer.bind();
  currentSessionFindController.bind();
  voiceCallController.bind(promptForm);
  sudoPromptController.bind(document.querySelector("[data-sudo-prompt]"), promptForm);
  pcApprovalsController.bind(document.querySelector("[data-pc-waiting]"));
  sessionStatusBar = document.getElementById("session-status-bar");
  workerController.bind({
    badge: document.querySelector("[data-worker-badge]"),
    prompt: document.querySelector("[data-worker-prompt]"),
    form: promptForm,
    statusBar: sessionStatusBar,
    notice: promptForm?.querySelector("[data-worker-notice]")
  });
  const boundSessionPath = currentSessionPath();
  if (boundSessionPath !== lastBoundSessionPath) {
    lastBoundSessionPath = boundSessionPath;
    extensionWidgets.clear();
    baseDocumentTitle = document.title;
    extensionDocumentTitle = null;
  }
  renderExtensionWidgets();
  const existingModelStatus = sessionStatusBar?.querySelector('[data-status-key="model"] .session-status-value')?.textContent || "";
  const existingModelMatch = existingModelStatus.match(/^(.*?)(?:\s+\(([^)]*)\))?$/);
  liveStatusModel = existingModelMatch?.[1] || null;
  liveStatusThinking = existingModelMatch?.[2] || null;
  reconnectBanner = document.querySelector(".session-reconnect");
  updateNotificationToggle();
  gatewayUpdateController.apply();
}

function editableElement(element) {
  return element?.closest?.("input, textarea, select, [contenteditable]");
}

function sessionSwitching() {
  return document.body.classList.contains("session-switching");
}

function blockSessionSwitchingKeyboard(event) {
  if (!sessionSwitching()) return;

  event.preventDefault();
  event.stopImmediatePropagation();
}

function currentSessionFindShortcut(event) {
  if (!currentSessionFindController.available || String(event.key || "").toLowerCase() !== "f") return false;
  if (event.altKey || event.shiftKey) return false;
  return !!(event.ctrlKey || event.metaKey);
}

function requestSessionSearch() {
  if (sessionSwitching() || modalIsOpen() || scratchController.blocksPageShortcuts()) return false;
  return sidebarController.openSearch();
}

function handleSessionSearchShortcut(event) {
  if (!sessionSearchShortcut(event) || !requestSessionSearch()) return false;
  event.preventDefault();
  return true;
}

// Each command calls what its own control calls. Those that Pi runs through the composer are sent as the composer sends them, but without its draft and attachments.
function commandPaletteCommands() {
  const row = sidebarController.element?.querySelector('.session-row[data-current="true"]');
  const target = row && sessionActionsController.targetFor(row);
  const writable = canSubmitPrompt();
  const running = composerState?.dataset.state === "running";
  const working = ["running", "bash", "sending", "stopping"].includes(composerState?.dataset.state);
  // Hermes has none of Pi's session commands, and Gripi cannot rename its sessions.
  const pi = !hermesSession();
  const sidebarHidden = document.body.classList.contains("desktop-sidebar-hidden");
  const projectFilter = document.querySelector("[data-sidebar-project-filter]");
  const notificationToggle = document.querySelector("[data-notification-toggle]");
  const updates = document.querySelector("[data-updates-available]:not([hidden])");
  const gatewayRetry = document.querySelector("[data-gateway-update]:not([hidden]) [data-gateway-update-retry]:not([hidden])");
  const hermesPanel = hermesPanelController.panel;
  const worker = pi && workerController.location;
  const workerState = workerController.indicator();
  return [
    // Typing its name finds Hermes before the sessions.
    hermesPanel && ["Hermes", [{ label: `${hermesPanel.hidden ? "Show" : "Hide"} Hermes`, run: () => hermesPanelController.toggle() }], { lead: true }],
    // What runs on the worker, under its name and state.
    worker && [`${worker.worker} · ${workerState}`, [
      !worker.copying && !worker.returning && !workerController.pending && { label: "Continue on main", run: () => workerController.continueOnMain() },
      workerState === "connected" && { label: "Forward a port…", run: () => workerPickerController.openForward(worker.worker) },
      ...(worker.ports || []).map(({ port }) => ({ label: `Stop forwarding ${port}`, run: () => workerController.unforward(port) }))
    ]],
    ["This session", [
      writable && pi && { label: "Choose model and thinking", detail: "/model", run: openModelSettingsModal },
      // The gateway says why a session can't move, unless the page knows: it is moving, Pi works or sending is paused.
      writable && pi && !working && !worker && !workerController.pending && liveOutput && "workersAdded" in liveOutput.dataset && { label: "Run on worker…", run: () => workerPickerController.openMove() },
      writable && pi && { label: "Session tree", detail: "/tree", run: openTreeSessionModal },
      writable && pi && { label: "Fork from a message", detail: "/fork", run: openForkSessionModal },
      writable && pi && { label: "Compact context", detail: "/compact", run: () => runPaletteCommand("/compact") },
      writable && pi && { label: "Clone session", detail: "/clone", run: () => runPaletteCommand("/clone") },
      writable && pi && { label: "Download as HTML", detail: "/export", run: () => runPaletteCommand("/export") },
      // Like Pi CLI, which refuses to reload while it works.
      writable && pi && !running && { label: "Reload Pi resources", detail: "/reload", run: () => runPaletteCommand("/reload") },
      target && pi && {
        label: "Rename…",
        run: () => {
          // No row menu opened this, so closing it has no menu button to return the focus to.
          sessionActionsController.target = null;
          sessionActionsController.openRename(target);
        }
      },
      target && { label: target.pinned ? "Unpin" : "Pin", run: () => sessionActionsController.togglePin(target).catch(() => {}) },
      currentSessionFindController.available && { label: "Find in session", keys: "ctrl+f", run: requestCurrentSessionFind }
    ]],
    ["Gripi", [
      { label: "New session…", keys: "ctrl+n", run: openNewSessionModal },
      { label: "Quick session", keys: "ctrl+shift+n", run: () => scratchController.toggle() },
      { label: "Environment…", run: () => environmentController.open() },
      // On narrow screens the sidebar is a drawer instead.
      window.matchMedia("(min-width: 761px)").matches && { label: sidebarHidden ? "Show sidebar" : "Hide sidebar", run: () => sidebarController.setDesktopVisibility(!sidebarHidden, true) },
      projectFilter && { label: "Show only a project…", run: () => sidebarController.openProjectFilter() },
      notificationToggle && { label: notificationsEnabled() ? "Turn off notifications" : "Turn on notifications", run: () => notificationToggle.click() },
      updates && { label: "Updates…", run: () => updates.click() },
      gatewayRetry && { label: "Retry gateway update…", run: () => gatewayRetry.click() }
    ]]
  ];
}

// Pi's skills, prompt templates and extension commands, from the list the composer shows under "/".
async function piPaletteCommands() {
  const url = commandList?.dataset.commandsUrl;
  if (!url || !canSubmitPrompt()) return [];
  const response = await fetch(url);
  if (!response.ok) return [];
  const list = document.createElement("template");
  list.innerHTML = await response.text();
  // The gateway's own commands have rows of their own.
  return [...list.content.querySelectorAll('.command:not([data-command-source="other"])')].map(({ dataset }) => ({
    label: `/${dataset.commandName}`,
    detail: dataset.commandDescription,
    run: () => runPaletteCommand(`/${dataset.commandName}`)
  }));
}

// As Pi CLI runs a command entered on its own: with no arguments, steered in while Pi works.
function runPaletteCommand(command) {
  if (!canSubmitPrompt()) return;
  sendPrompt(command, composerState?.dataset.state === "running" ? "steer" : null, { composer: false });
}

function requestCurrentSessionFindNavigation(direction) {
  if (sessionSwitching() || modalIsOpen() || !currentSessionFindController.open) return false;
  currentSessionFindController.move(direction === -1 ? -1 : 1);
  return true;
}

function handleCurrentSessionFindNavigationShortcut(event) {
  const direction = currentSessionFindNavigationShortcut(event);
  if (direction === null || !requestCurrentSessionFindNavigation(direction)) return false;
  event.preventDefault();
  return true;
}

function requestCurrentSessionFind() {
  if (sessionSwitching() || modalIsOpen() || !currentSessionFindController.available) return false;
  currentSessionFindController.show().catch(() => {});
  return true;
}

function handleCurrentSessionFindShortcut(event) {
  if (!currentSessionFindShortcut(event)) return false;
  event.preventDefault();
  requestCurrentSessionFind();
  return true;
}

function automaticComposerFocusEnabled() {
  return window.matchMedia?.("(pointer: fine)").matches !== false;
}

function syncComposerFocus(state = composerState?.dataset.state) {
  if (!automaticComposerFocusEnabled() || modalIsOpen() || sudoPromptController.shown || sudoPromptController.dismissed || workerController.shown) return;
  // The Hermes panel's page and the page around it keep the focus each has, but don't take it from each other, such as
  // while you type to Pi or to Hermes.
  if (window.parent !== window ? !document.hasFocus() : hermesPanelController.keepsFocus() || scratchController.shown()) return;
  if (document.activeElement?.matches?.('[data-tool-output-body][role="region"]')) return;

  const agentBusy = ["running", "sending", "exporting"].includes(state);
  if (!agentBusy && !conversationController.nearBottom()) return;

  const target = agentBusy ? conversationScroll : promptTextarea;
  target?.focus({ preventScroll: true });
}

// Showing or hiding the Hermes panel puts the cursor in the conversation you're left in: in a dialog it asks in, or in its
// composer, unless typing is off there or it would open a touch screen's keyboard.
function focusConversation() {
  const modal = document.querySelector("[data-modal]:not([hidden])");
  if (modal) return modalFocusables(modal)[0]?.focus();
  // A voice call hides the composer and covers the conversation, so its controls take the cursor.
  const call = promptForm?.hasAttribute("data-voice-call") && promptForm.querySelector("[data-voice-call-mute]");
  const composer = automaticComposerFocusEnabled() && promptTextarea && !promptTextarea.disabled;
  (call || (composer ? promptTextarea : conversationScroll))?.focus({ preventScroll: true });
}

// The last stop on each side of the Hermes panel: the conversation, or the end of Hermes's voice call.
function focusOtherSideOfHermesPanel(event) {
  if (event.key !== "Tab" || event.shiftKey || event.target !== event.currentTarget) return;
  if (hermesPanelController.focusOtherSide()) event.preventDefault();
}

function toggleConversationPromptFocus(event, nextElement) {
  if (!nextElement || window.matchMedia?.("(pointer: fine)").matches === false) return false;
  event.preventDefault();
  nextElement.focus({ preventScroll: true });
  return true;
}

function selectedStreamingBehavior() {
  return streamingBehaviorSelection;
}

function submittedStreamingBehavior() {
  const override = keyboardStreamingBehaviorOverride;
  keyboardStreamingBehaviorOverride = null;
  if (composerState?.dataset.state !== "running") return null;
  return override || selectedStreamingBehavior();
}

function closeSendMenu(focusTarget = undefined) {
  const activeElementWillBeHidden = sendMenu?.contains(document.activeElement) || (sendMenuToggle?.hidden && document.activeElement === sendMenuToggle);
  if (sendMenu) sendMenu.hidden = true;
  sendMenuToggle?.setAttribute("aria-expanded", "false");
  const defaultFocusTarget = activeElementWillBeHidden ? (composerState?.dataset.state === "running" ? sendButton : promptTextarea) : null;
  (focusTarget === undefined ? defaultFocusTarget : focusTarget)?.focus();
}

function selectStreamingBehavior(behavior, { focus = true } = {}) {
  if (!["steer", "follow_up"].includes(behavior)) return;
  streamingBehaviorSelection = behavior;
  closeSendMenu(focus ? promptTextarea : null);
  updateStreamingSendControl();
  updatePromptPlaceholder();
}

// A Hermes session takes no messages while Hermes works; the user stops it instead.
function hermesSession() {
  return liveOutput?.dataset.agent === "hermes";
}

function agentLabel() {
  return hermesSession() ? "Hermes" : "Pi";
}

function updateStreamingSendControl(state = composerState?.dataset.state) {
  const running = state === "running";
  const behavior = selectedStreamingBehavior();
  if (sendControl) sendControl.classList.toggle("is-streaming", running);
  if (sendMenuToggle) sendMenuToggle.hidden = !running || hermesSession();
  sendMenu?.querySelectorAll("[data-streaming-behavior]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.streamingBehavior === behavior)));
  if (sendButton && running) {
    sendButton.textContent = behavior === "follow_up" ? "Queue" : "Steer";
    sendButton.setAttribute("aria-label", behavior === "follow_up" ? "Queue follow-up" : "Send steer");
  }
  if (!running) closeSendMenu();
}

function updatePromptPlaceholder() {
  if (!promptTextarea) return;
  if (sessionSyncBlocked()) {
    promptTextarea.placeholder = "Sending is paused.";
    return;
  }
  if (composerState?.dataset.state === "running") {
    if (hermesSession()) promptTextarea.placeholder = "Hermes is working…";
    else promptTextarea.placeholder = selectedStreamingBehavior() === "follow_up" ? "Queue follow-up…" : "Steer Pi…";
    return;
  }
  if (promptTextarea.disabled) {
    promptTextarea.placeholder = composerState?.dataset.state === "exporting" ? "Exporting…" : "Sending…";
    return;
  }
  promptTextarea.placeholder = `Ask ${agentLabel()}…`;
}

function setStatusItem(key, label, value) {
  if (!sessionStatusBar || value === null || value === undefined || value === "") return;

  let item = sessionStatusBar.querySelector(`[data-status-key="${key}"]`);
  if (!item) {
    item = document.createElement(key === "model" ? "button" : "span");
    item.className = `session-status-item${key === "model" ? " model-settings-chip" : ""}`;
    item.dataset.statusKey = key;
    if (key === "model") {
      item.type = "button";
      item.dataset.modalOpen = "model-settings-modal";
      item.setAttribute("aria-label", "Open model and thinking settings");
      item.disabled = ["running", "sending", "exporting"].includes(composerState?.dataset.state);
    }
    const labelElement = document.createElement("span");
    labelElement.className = "session-status-label";
    labelElement.textContent = label;
    const valueElement = document.createElement("span");
    valueElement.className = "session-status-value";
    item.append(labelElement, " ", valueElement);
    sessionStatusBar.append(item);
  }

  item.querySelector(".session-status-value").textContent = value;
}

function removeStatusItem(key) {
  sessionStatusBar?.querySelector(`[data-status-key="${key}"]`)?.remove();
}

function renderModelStatus() {
  promptForm?.setAttribute("data-thinking-level", liveStatusThinking || "");
  if (!liveStatusModel) {
    removeStatusItem("thinking");
    return;
  }

  setStatusItem("model", "Model", [liveStatusModel, liveStatusThinking ? `(${liveStatusThinking})` : null].filter(Boolean).join(" "));
  removeStatusItem("thinking");
}

function syncModelSettingsControls() {
  const controls = document.querySelector("[data-model-picker-controls]");
  if (!controls) return;
  controls.disabled = modelSettingsPending || ["sending", "exporting", "stopping"].includes(composerState?.dataset.state);
  // Allow typing while the initial list loads, but freeze the preview during a save.
  const applying = modelSettingsPending && modelSettingsVisibleModels.length > 0;
  document.querySelector("[data-model-search]").readOnly = applying;
  for (const scope of document.querySelectorAll("[data-model-scope-option]")) scope.disabled = applying;
}

function setModelSettingsStatus(message, error = false) {
  const status = document.querySelector("[data-model-settings-status]");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("is-error", error);
}

const contextNumber = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });

function renderModelPreview(model) {
  document.querySelector("[data-model-inputs]").textContent = (model?.input || []).map((type) => type === "image" ? "images" : type).join(" + ");
  const context = document.querySelector("[data-model-context]");
  const limit = model?.contextWindow;
  context.hidden = !(limit > 0);
  if (!context.hidden) {
    const format = (value) => contextNumber.format(value).replace("K", "k");
    const tokens = modelSettingsContextTokens;
    const known = Number.isFinite(tokens);
    const meter = context.querySelector("progress");
    meter.hidden = !known;
    if (known) {
      meter.max = limit;
      meter.value = tokens;
    }
    context.classList.toggle("is-over", known && tokens > limit);
    context.querySelector("[data-model-usage]").textContent = known ? `~${format(tokens)} / ${format(limit)}` : `${format(limit)} context`;
    context.querySelector("[data-model-remaining]").textContent = !known ? "" : tokens > limit ? `~${format(tokens - limit)} over limit` : `~${format(limit - tokens)} left`;
  }

  const container = document.querySelector("[data-thinking-levels]");
  container.replaceChildren();
  document.querySelector("[data-thinking-options]").hidden = !model?.reasoning;
  document.querySelector("[data-model-actions]").hidden = !model;
  if (!model?.reasoning) return;
  // Previewing a less capable model must not forget the user's preferred level.
  const thinking = selectedThinkingLevel(model, modelSettingsPreferredThinking);
  supportedThinkingLevels(model).forEach((level) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = level;
    button.dataset.thinkingLevel = level;
    button.setAttribute("aria-pressed", String(level === thinking));
    button.addEventListener("click", () => {
      modelSettingsPreferredThinking = level;
      for (const option of container.children) option.setAttribute("aria-pressed", String(option === button));
    });
    container.append(button);
  });
}

function setModelSettingsCursor(index) {
  const list = document.querySelector("[data-model-list]");
  const model = modelSettingsVisibleModels[index];
  if (!list || !model) return;
  modelSettingsActiveIndex = index;
  [...list.children].forEach((row, rowIndex) => row.setAttribute("aria-selected", String(rowIndex === index)));
  list.children[index].scrollIntoView({ block: "nearest" });
  document.querySelector("[data-model-search]")?.setAttribute("aria-activedescendant", list.children[index].id);
  const count = modelSettingsVisibleModels.length;
  // Like Pi CLI, show the position only once the list is too long to see at a glance.
  setModelSettingsStatus(`${model.name || model.id}${count > 10 ? ` (${index + 1}/${count})` : ""}`);
  renderModelPreview(model);
}

function markCurrentModel(list) {
  list.querySelector("[aria-current]")?.removeAttribute("aria-current");
  const key = modelSettingsKey(modelSettingsCurrentModel || {});
  const index = modelSettingsVisibleModels.findIndex((model) => modelSettingsKey(model) === key);
  list.children[index]?.setAttribute("aria-current", "true");
  return index;
}

function renderModelSettingsModels() {
  const list = document.querySelector("[data-model-list]");
  const search = document.querySelector("[data-model-search]");
  if (!list) return;
  const query = search?.value.trim() || "";
  const defaultKey = modelSettingsKey(modelSettingsDefaultModel || {});
  const models = modelSettingsScope === "scoped" ? modelSettingsScopedModels : modelSettingsModels;
  modelSettingsVisibleModels = matchingPickerModels(models, query, modelSettingsDefaultModel);
  list.replaceChildren(...modelSettingsVisibleModels.map((model, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "picker-row model-picker-row";
    row.id = `model-picker-option-${index}`;
    row.tabIndex = -1;
    row.setAttribute("role", "option");
    const cursor = document.createElement("span");
    cursor.className = "picker-cursor";
    cursor.textContent = "→";
    const check = document.createElement("span");
    check.className = "picker-check";
    check.textContent = "✓";
    cursor.setAttribute("aria-hidden", "true");
    check.setAttribute("aria-hidden", "true");
    const provider = document.createElement("span");
    provider.className = "model-picker-provider";
    provider.textContent = `[${model.provider || "unknown"}]`;
    const label = document.createElement("span");
    label.append(model.id || "Unknown model", " ", provider);
    row.append(cursor, check, label);
    if (modelSettingsKey(model) === defaultKey) {
      const marker = document.createElement("span");
      marker.className = "model-picker-default";
      marker.textContent = "default";
      row.append(marker);
    }
    row.addEventListener("click", () => setModelSettingsCursor(index));
    return row;
  }));
  search?.removeAttribute("aria-activedescendant");
  if (!modelSettingsVisibleModels.length) {
    renderModelPreview(null);
    setModelSettingsStatus("No matching models");
    return;
  }
  // Like Pi CLI: a search starts at its first match, otherwise the cursor rests on the current model.
  const current = markCurrentModel(list);
  setModelSettingsCursor(query ? 0 : Math.max(0, current));
}

function setModelSettingsScope(scope) {
  modelSettingsScope = scope;
  const line = document.querySelector("[data-model-scope]");
  if (line) line.hidden = !modelSettingsScopedModels.length;
  document.querySelectorAll("[data-model-scope-option]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.modelScopeOption === scope));
  });
  renderModelSettingsModels();
}

async function loadModelSettings(modal, operation) {
  const sessionPath = currentSessionPath();
  if (!modal || !sessionPath) return;
  modelSettingsModels = [];
  modelSettingsScopedModels = [];
  modelSettingsCurrentModel = null;
  setModelSettingsScope("all");
  modelSettingsPending = true;
  syncModelSettingsControls();
  setModelSettingsStatus("Loading models…");
  try {
    const response = await scratchPiTurn().then((endTurn) => fetch(`/sessions/model_settings?session=${encodeURIComponent(sessionPath)}`, { headers: { "Accept": "application/json" } }).finally(endTurn));
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) throw new Error(payload?.error || "Could not load models.");
    if (operation !== modelSettingsOperationGeneration || modal.hidden || sessionPath !== currentSessionPath()) return;
    const models = Array.isArray(payload.models) ? payload.models : [];
    modelSettingsCurrentModel = payload.state?.model || null;
    modelSettingsCurrentThinking = payload.state?.thinkingLevel || "off";
    modelSettingsPreferredThinking = modelSettingsCurrentThinking;
    modelSettingsContextTokens = payload.contextTokens;
    document.querySelector("[data-model-save]").hidden = !payload.canSaveDefault;
    modelSettingsDefaultModel = payload.defaultModel;
    modelSettingsModels = sortedPickerModels(models, modelSettingsCurrentModel, modelSettingsDefaultModel);
    modelSettingsScopedModels = scopedPickerModels(models, payload.scopedModels);
    modelSettingsPending = false;
    syncModelSettingsControls();
    // A model picked from All may not be in the user's scope. Open on it so a thinking change keeps the model.
    const currentKey = modelSettingsKey(modelSettingsCurrentModel || {});
    const scoped = modelSettingsScopedModels.some((model) => modelSettingsKey(model) === currentKey);
    setModelSettingsScope(scoped ? "scoped" : "all");
  } catch (error) {
    if (operation === modelSettingsOperationGeneration && !modal.hidden && sessionPath === currentSessionPath()) {
      setModelSettingsStatus(error.message || "Could not load models.", true);
    }
  }
}

// A phone keyboard can cover a bottom sheet without resizing the layout viewport.
function fitModelPicker() {
  const modal = document.querySelector('[data-modal="model-settings-modal"]:not([hidden])');
  const viewport = window.visualViewport;
  if (!modal || !viewport) return;
  modal.style.top = `${viewport.offsetTop}px`;
  modal.style.height = `${viewport.height}px`;
}

window.visualViewport?.addEventListener("resize", fitModelPicker);
window.visualViewport?.addEventListener("scroll", fitModelPicker);

function openModelSettingsModal() {
  if (["sending", "exporting", "stopping"].includes(composerState?.dataset.state)) return false;
  const modal = document.querySelector('[data-modal="model-settings-modal"]');
  const search = modal?.querySelector("[data-model-search]");
  if (search) search.value = "";
  const operation = ++modelSettingsOperationGeneration;
  openModal(modal);
  fitModelPicker();
  // On touch screens focusing the search would open the keyboard over the list.
  if (automaticComposerFocusEnabled()) search?.focus();
  loadModelSettings(modal, operation).catch(() => {});
  return !!modal;
}

async function applyModelSettings(saveDefault) {
  const model = modelSettingsVisibleModels[modelSettingsActiveIndex];
  if (!model || modelSettingsPending) return;
  const thinking = selectedThinkingLevel(model, modelSettingsPreferredThinking);
  const modal = document.querySelector('[data-modal="model-settings-modal"]');
  const sessionPath = currentSessionPath();
  if (!modal || !sessionPath) return;
  if (!saveDefault && modelSettingsKey(model) === modelSettingsKey(modelSettingsCurrentModel || {}) && thinking === modelSettingsCurrentThinking) {
    closeModal(modal);
    return;
  }
  const operation = ++modelSettingsOperationGeneration;
  const formData = new FormData();
  formData.set("session", sessionPath);
  formData.set("provider", model.provider || "");
  formData.set("model", model.id || "");
  formData.set("thinking", thinking);
  if (saveDefault) formData.set("saveDefault", "true");
  modelSettingsPending = true;
  syncModelSettingsControls();
  setModelSettingsStatus("Applying settings…");
  try {
    const response = await scratchPiTurn().then((endTurn) => fetch("/sessions/model_settings", { method: "POST", body: formData, headers: { "Accept": "application/json" } }).finally(endTurn));
    const payload = await response.json().catch(() => null);
    if (operation !== modelSettingsOperationGeneration || modal.hidden || sessionPath !== currentSessionPath()) return;
    // Pi may have applied the session change before the global save failed.
    if (payload?.model) {
      modelSettingsCurrentModel = payload.model;
      modelSettingsCurrentThinking = payload.thinking;
      liveStatusModel = [payload.model.provider, payload.model.id].join("/");
      liveStatusThinking = payload.thinking;
      renderModelStatus();
      if (!response.ok) markCurrentModel(modal.querySelector("[data-model-list]"));
    }
    if (!response.ok || !payload?.model) throw new Error(payload?.error || "Could not apply model settings.");
    closeModal(modal);
  } catch (error) {
    if (operation === modelSettingsOperationGeneration && !modal.hidden && sessionPath === currentSessionPath()) {
      modelSettingsPending = false;
      syncModelSettingsControls();
      setModelSettingsStatus(error.message || "Could not apply model settings.", true);
    }
  }
}

function handleModelSettingsKey(event) {
  if (document.querySelector('[data-modal="model-settings-modal"]')?.hidden !== false) return;
  if (event.defaultPrevented || event.isComposing) return;
  if (isCtrlOrMetaShortcut(event, "s") && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) document.querySelector("[data-model-save]:not([hidden])")?.click();
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const inSearch = event.target.matches?.("[data-model-search]");
  const count = modelSettingsVisibleModels.length;
  if (modelSettingsPending) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!inSearch) document.querySelector("[data-model-search]").focus({ preventScroll: true });
    if (count) setModelSettingsCursor((modelSettingsActiveIndex + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
  } else if (event.key === "Enter" && (inSearch || event.target.closest("[data-model-list]"))) {
    event.preventDefault();
    document.querySelector("[data-model-apply]").click();
  } else if (event.key === "Tab" && !event.shiftKey && inSearch && modelSettingsScopedModels.length) {
    // Pi CLI's /model switches scope with Tab; Shift+Tab still moves focus.
    event.preventDefault();
    setModelSettingsScope(modelSettingsScope === "scoped" ? "all" : "scoped");
  }
}

function updateStatusFromMessage(message) {
  if (message?.provider || message?.model) {
    liveStatusModel = [message.provider, message.model].filter(Boolean).join("/");
    renderModelStatus();
  }
}

function desktopNotificationAvailable() {
  return Boolean(window.gripiElectron?.showNotification);
}

function notificationAvailable() {
  return desktopNotificationAvailable() || ("Notification" in window && "serviceWorker" in navigator);
}

function notificationsDisabled() {
  return localStorage.getItem("gripi:notifications-disabled") === "true";
}

function notificationsEnabled() {
  if (notificationsDisabled()) return false;
  if (desktopNotificationAvailable()) return true;
  if (webPushController.available()) return webPushController.enabled();
  return ("Notification" in window) && Notification.permission === "granted";
}

function notificationToggleState() {
  if (notificationsDisabled()) return { name: "off", title: "Notifications off — click to enable" };
  if (notificationsEnabled()) return { name: "enabled", title: "Notifications on — click to disable" };
  if (webPushController.blocked || (!desktopNotificationAvailable() && ("Notification" in window) && Notification.permission === "denied")) return { name: "blocked", title: "Notifications blocked — click for setup help" };
  return { name: "enable", title: "Enable notifications" };
}

function updateNotificationToggle() {
  const toggle = document.querySelector("[data-notification-toggle]");
  if (!toggle) return;

  const state = notificationToggleState();
  toggle.classList.toggle("is-enabled", state.name === "enabled");
  toggle.classList.toggle("is-blocked", state.name === "blocked");
  toggle.title = state.title;
  toggle.setAttribute("aria-label", state.title);
}

async function toggleNotifications() {
  if (notificationsEnabled()) {
    localStorage.setItem("gripi:notifications-disabled", "true");
    updateNotificationToggle();
    if (webPushController.available()) await webPushController.disable();
    return;
  }

  localStorage.removeItem("gripi:notifications-disabled");
  if (desktopNotificationAvailable()) {
    updateNotificationToggle();
    return;
  }

  if (!webPushController.bridge && (!notificationAvailable() || Notification.permission === "denied")) {
    window.location.href = "/notification-test";
    return;
  }

  if (webPushController.available()) {
    await webPushController.enable();
  } else if (Notification.permission === "default") {
    await Notification.requestPermission();
  }
  updateNotificationToggle();
}

async function ensureNotificationWorker() {
  if (desktopNotificationAvailable() || !notificationAvailable() || Notification.permission !== "granted") return null;
  notificationRegistration ||= await navigator.serviceWorker.register("/service-worker.js");
  await navigator.serviceWorker.ready;
  return notificationRegistration;
}

async function showGripiNotification(title, body, url, tag) {
  if (notificationsDisabled()) return;

  if (desktopNotificationAvailable()) {
    await window.gripiElectron.showNotification({ type: "gripi-notification", title, body, url, tag });
    return;
  }

  const worker = await ensureNotificationWorker();
  if (!worker) return;
  if (worker.active) {
    // Each body here is plain text already, such as a reply's preview or a sudo command, which Markdown mustn't change.
    worker.active.postMessage({ type: "gripi-notification", title, body, url, tag, plain: true });
  } else {
    await worker.showNotification(title, { body, tag, renotify: true, icon: "/app-icon.svg", badge: "/assets/notification-badge.png", data: { url } });
  }
}

// Like Web Push, which the server leaves out for a session a page reports.
function sessionIsActivelyViewed(sessionPath) {
  return sessionPath && sessionPath === notificationPresenceController.current().session;
}

function finalAssistantReplyKey(sessionPath, message) {
  const text = liveMessageParser.messageText(message);
  return [sessionPath, message.id || message.messageId || message.responseId || message.timestamp, stableTextHash(text)].join(":");
}

function notifyFinalAssistantReply(message) {
  if (scratchController.page || liveOutput?.dataset.sessionSyncMode === "external_follow" || liveOutput?.dataset.subSession === "true" || webPushController.enabled()) return;
  if (!message || (typeof message.stopReason === "string" && !["", "stop", "length"].includes(message.stopReason))) return;
  if (!liveMessageParser.finalAssistantReplySegments(message).length) return;

  const sessionPath = currentSessionPath();
  if (!sessionPath) return;
  if (sessionIsActivelyViewed(sessionPath)) return;

  const key = finalAssistantReplyKey(sessionPath, message);
  if (notifiedFinalReplyKeys.has(key)) return;
  notifiedFinalReplyKeys.add(key);
  // A session's heading also holds its project's name. The Hermes panel's names Hermes rather than the conversation.
  const name = (document.querySelector(".session-header-name") || document.querySelector(".session-header h1"))?.textContent.trim() || "current session";
  const body = notificationReplyPreview(liveMessageParser.finalAssistantReplyText(message));
  // A Hermes reply opens the current conversation, which a new one may have replaced by then.
  const url = hermesPanelController.panelPage ? "/hermes" : window.location.href;
  showGripiNotification(name, body, url, `gripi-final-reply:${sessionPath}`).catch(() => {});
}

function updateStatusFromEvent(event) {
  if (event.type === "model_change" || event.type === "model_select") {
    const provider = event.provider || event.model?.provider;
    const model = event.modelId || event.model?.id || event.model;
    if (provider || model) {
      liveStatusModel = [provider, model].filter(Boolean).join("/");
      renderModelStatus();
    }
  }
  if (["thinking_level_change", "thinking_level_changed", "thinking_level_select"].includes(event.type)) {
    liveStatusThinking = event.thinkingLevel || event.level;
    renderModelStatus();
  }
  updateStatusFromMessage(event.message);
}

async function refreshSessionStatus(generation = sessionViewGeneration) {
  const statusBar = sessionStatusBar;
  const statusUrl = statusBar?.dataset.statusUrl;
  if (!statusBar || !statusUrl) return;

  const requestVersion = ++sessionStatusRequestVersion;
  const response = await fetch(statusUrl);
  if (!response.ok || requestVersion !== sessionStatusRequestVersion || generation !== sessionViewGeneration || statusBar !== sessionStatusBar) return;
  const status = await response.json();
  if (requestVersion !== sessionStatusRequestVersion || generation !== sessionViewGeneration || statusBar !== sessionStatusBar) return;
  setStatusItem("ctx", "CTX", status.context);
  liveStatusModel = status.model;
  liveStatusThinking = status.thinking;
  renderModelStatus();
}

function updateWaitingForOutputStatus() {
  if (!composerState) return;
  if (["running", "bash"].includes(composerState.dataset.state) && Date.now() <= escapeStopConfirmationExpiresAt) {
    composerState.textContent = "Press ESC again to stop current task";
    return;
  }
  if (composerState.dataset.state === "bash") {
    composerState.textContent = "Shell command running…";
    return;
  }
  if (composerState.dataset.state !== "running" || !waitingForOutputSince) return;

  const elapsed = Date.now() - waitingForOutputSince;
  composerState.textContent = `${waitingForOutputLabel} ${formatWaitDuration(elapsed)}`;
}

function startWaitingForOutput(since = Date.now()) {
  waitingForOutputSince = since || Date.now();
  clearInterval(waitingForOutputTimer);
  updateWaitingForOutputStatus();
  waitingForOutputTimer = setInterval(updateWaitingForOutputStatus, 1000);
}

// The editor's spinner and those of working sessions elsewhere share one frame, so they turn together. Those in a closed
// dialog, such as the Ctrl+K palette's last rows, keep no timer running.
function syncSpinners() {
  const spinners = [...document.querySelectorAll(":is(.session-running-indicator, .session-compacting-indicator):not([hidden] *)")];
  if (["running", "bash", "sending", "exporting"].includes(composerState?.dataset.state)) spinners.push(composerState);
  else delete composerState?.dataset.spinner;
  if (!spinners.length) {
    clearInterval(spinnerTimer);
    spinnerTimer = null;
    return;
  }
  for (const spinner of spinners) spinner.dataset.spinner = SPINNER_FRAMES[spinnerFrame];
  if (spinnerTimer || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  spinnerTimer = setInterval(() => {
    spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
    syncSpinners();
  }, 80);
}

function stopWaitingForOutput() {
  waitingForOutputSince = null;
  clearInterval(waitingForOutputTimer);
  waitingForOutputTimer = null;
}

function sessionSyncBlocked() {
  return BLOCKED_SYNC_MODES.includes(liveOutput?.dataset.sessionSyncMode);
}

function showCurrentActiveTask(idleState = "done", idleLabel = "Done") {
  const compacting = liveOutput?.dataset.composerCompacting === "true";
  if (liveAgentRunning || compacting) {
    setComposerState("running", compacting ? "Compacting…" : WORKING_LABEL, { since: liveBusySince });
  } else if (liveBash) {
    setComposerState("bash", "Shell command running…");
  } else {
    setComposerState(idleState, idleLabel);
  }
}

function setComposerState(state, label = "", { since = null, focus = true, keepDraftEditable = false } = {}) {
  // A message that waits for a new quick session's Pi keeps the editor as it is, with Stop to take it back, such as while
  // another tab's run starts and ends. Taking it back, or sending it, ends the wait first.
  if (heldSubmission?.view === sessionViewGeneration) return;
  const previousState = composerState?.dataset.state;
  const sessionPath = currentSessionPath();
  if (state === "stopping") stoppingSessionPaths.add(sessionPath);
  if (state === "running" && stoppingSessionPaths.has(sessionPath)) return;
  if (!["running", "stopping"].includes(state)) stoppingSessionPaths.delete(sessionPath);
  if (state === "running") waitingForOutputLabel = label || WORKING_LABEL;
  if (state === "running" && (since || !waitingForOutputSince)) startWaitingForOutput(since || Date.now());
  if (!["running", "bash"].includes(state)) {
    escapeStopConfirmationExpiresAt = 0;
    clearTimeout(escapeStopConfirmationTimer);
    escapeStopConfirmationTimer = null;
  }
  if (!["running", "sending"].includes(state)) stopWaitingForOutput();
  if (composerState) {
    composerState.dataset.state = state;
    composerState.textContent = ["running", "bash", "sending", "exporting", "stopping", "error", "success"].includes(state) ? label : "";
    if (state === "running") updateWaitingForOutputStatus();
    syncSpinners();
  }
  const activeTask = liveAgentRunning || liveOutput?.dataset.composerCompacting === "true";
  const taskBusy = ["running", "bash", "sending", "stopping"].includes(state) || (state === "exporting" && activeTask);
  const submitting = ["sending", "exporting"].includes(state);
  const stopping = state === "stopping";
  if (!["running", "sending"].includes(state)) streamingBehaviorSelection = "steer";
  updateStreamingSendControl(state);
  if (abortButton) abortButton.disabled = !taskBusy || stopping;
  const waitingForHermes = state === "running" && hermesSession();
  if (sendButton) {
    sendButton.hidden = submitting || stopping || waitingForHermes;
    sendButton.disabled = stopping || sessionSyncBlocked();
    if (state !== "running") {
      sendButton.textContent = state === "sending" ? "Sending…" : "Send";
      sendButton.setAttribute("aria-label", "Send message");
    }
  }
  if (composerStopButton) {
    composerStopButton.hidden = !taskBusy;
    composerStopButton.disabled = !taskBusy || stopping;
    composerStopButton.classList.toggle("is-visible", taskBusy);
  }
  scratchController.reportWorking(taskBusy);
  if (promptTextarea) promptTextarea.disabled = (submitting && !keepDraftEditable) || stopping || waitingForHermes || sessionSyncBlocked();
  if (focus && state !== previousState) syncComposerFocus(state);
  const modelButton = sessionStatusBar?.querySelector('[data-status-key="model"]');
  // Gripi doesn't choose Hermes's model yet.
  if (modelButton) modelButton.disabled = submitting || stopping || sessionSyncBlocked() || hermesSession();
  syncModelSettingsControls();
  if (composerState && state === "running" && previousState !== "running") {
    resetEventPollBackoff();
    scheduleNextEventPoll(0);
    sidebarController.requestRefresh();
  }
  const attachmentsDisabled = submitting || stopping || waitingForHermes || sessionSyncBlocked();
  if (imageInput) imageInput.disabled = attachmentsDisabled;
  if (attachButton) {
    attachButton.classList.toggle("is-disabled", attachmentsDisabled);
    attachButton.setAttribute("aria-disabled", attachmentsDisabled ? "true" : "false");
  }
  updatePromptPlaceholder();
  updateCommandListForPrompt();
}

function resizePromptTextarea() {
  if (!promptTextarea) return;

  // Like Pi CLI's editor, switch to bash mode as soon as the text starts with "!".
  promptForm?.toggleAttribute("data-bash-mode", promptTextarea.value.trimStart().startsWith("!"));
  promptTextarea.style.height = "auto";
  const maxHeight = parseFloat(getComputedStyle(promptTextarea).maxHeight);
  const hasMaxHeight = Number.isFinite(maxHeight) && maxHeight > 0;
  const nextHeight = hasMaxHeight ? Math.min(promptTextarea.scrollHeight, maxHeight) : promptTextarea.scrollHeight;

  promptTextarea.style.height = `${nextHeight}px`;
  promptTextarea.style.overflowY = hasMaxHeight && promptTextarea.scrollHeight > maxHeight ? "auto" : "hidden";
}

function cycleThinkingShortcut(event) {
  return event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
    document.activeElement === promptTextarea && composerState?.dataset.state === "idle" && !modalIsOpen();
}

async function cycleThinking() {
  const sessionPath = currentSessionPath();
  const generation = sessionViewGeneration;
  if (!sessionPath || thinkingCyclePending) return;
  thinkingCyclePending = true;
  const formData = new FormData();
  formData.set("session", sessionPath);
  try {
    const response = await scratchPiTurn().then((endTurn) => fetch("/sessions/cycle_thinking", { method: "POST", body: formData, headers: { "Accept": "application/json" } }).finally(endTurn));
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error || "Could not change thinking level.");
    if (generation !== sessionViewGeneration || sessionPath !== currentSessionPath()) return;
    if (payload?.thinking) {
      liveStatusThinking = payload.thinking;
      renderModelStatus();
    }
  } catch (_error) {
  } finally {
    thinkingCyclePending = false;
  }
}

function appendSessionNameFeedback(payload) {
  if (payload.current) return;
  const backtickRuns = String(payload.name).match(/`+/g) || [];
  const delimiter = "`".repeat(Math.max(1, ...backtickRuns.map((run) => run.length + 1)));
  liveMessageRenderer.appendMessage("status", `Session renamed to: ${delimiter}${payload.name}${delimiter}`, true, true, new Date(), { markdown: true });
}

function updateSessionHeaderName(name) {
  if (!name) return;
  const headerName = document.querySelector(".session-header-name");
  if (!headerName) return;
  headerName.textContent = name;
  headerName.title = name;
  if (typeof baseDocumentTitle !== "undefined") {
    baseDocumentTitle = `${name} · Gripi`;
    renderDocumentTitle();
  } else {
    document.title = `${name} · Gripi`;
  }
}

function renderAttachments() {
  if (!attachmentTray) return;
  attachmentTray.replaceChildren();
  attachmentTray.classList.toggle("has-attachments", pendingImages.length > 0);

  pendingImages.forEach((entry, index) => {
    const wrapper = document.createElement("span");
    wrapper.className = "attachment";

    const image = document.createElement("img");
    image.src = entry.url;
    image.alt = "Attached image preview";

    const label = document.createElement("span");
    label.textContent = entry.file.name || `Image ${index + 1}`;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      URL.revokeObjectURL(entry.url);
      pendingImages.splice(index, 1);
      renderAttachments();
    });

    wrapper.append(image, label, remove);
    attachmentTray.append(wrapper);
  });
}

function addImageFiles(files, { restore = false } = {}) {
  if (!restore && promptTextarea?.disabled) return false;

  const imageFiles = [...files].filter((file) => file.type.startsWith("image/"));
  if (imageFiles.length === 0) return false;

  imageFiles.forEach((file) => {
    pendingImages.push({ file, url: URL.createObjectURL(file) });
  });
  renderAttachments();
  return true;
}

function clearAttachments() {
  pendingImages.forEach((entry) => URL.revokeObjectURL(entry.url));
  pendingImages = [];
  renderAttachments();
}

function showStatus(_text, _forceScroll = false) {}

function extensionUiResponseBody(request, extra = {}) {
  if (!request?.id || !request.session || request.generation !== sessionViewGeneration || request.session !== currentSessionPath()) return null;
  const body = new URLSearchParams({ session: request.session, id: request.id, ...extra });
  addSessionViewFormParams(body);
  return body;
}

function setExtensionUiDeliveryPending(pending) {
  extensionUiDeliveryPending = pending;
  extensionUiModal?.querySelectorAll("button, input, textarea").forEach((control) => { control.disabled = pending; });
}

function showExtensionUiError(message) {
  if (!extensionUiError) return;
  extensionUiError.textContent = message;
  extensionUiError.hidden = false;
}

async function sendExtensionUiResponse(extra = {}) {
  const request = activeExtensionUiRequest;
  if (!request || extensionUiDeliveryPending) return false;
  if (extensionUiRequestExpired(request)) {
    finishExtensionUiRequest(request);
    return false;
  }

  const body = extensionUiResponseBody(request, extra);
  if (!body) return false;
  setExtensionUiDeliveryPending(true);
  if (extensionUiError) extensionUiError.hidden = true;
  try {
    const response = await fetch("/extension_ui_response", { method: "POST", body, headers: { "Accept": "application/json" } });
    const disposition = extensionUiResponseDisposition(response);
    if (disposition === "definitive-rejection") {
      if (activeExtensionUiRequest === request) finishExtensionUiRequest(request);
      return false;
    }
    if (disposition === "retry") throw new Error("Extension UI response was rejected");
    if (activeExtensionUiRequest === request) finishExtensionUiRequest(request);
    return true;
  } catch (_error) {
    if (activeExtensionUiRequest === request && !extensionUiRequestExpired(request)) {
      setExtensionUiDeliveryPending(false);
      showExtensionUiError("Could not answer extension request. Please try again.");
      showStatus("Could not answer extension request", true);
    }
    return false;
  }
}

function resetExtensionUiModal() {
  if (!extensionUiModal) return;
  if (extensionUiTitle) extensionUiTitle.textContent = "Extension request";
  if (extensionUiMessage) {
    extensionUiMessage.textContent = "";
    extensionUiMessage.hidden = true;
  }
  if (extensionUiError) {
    extensionUiError.textContent = "";
    extensionUiError.hidden = true;
  }
  if (extensionUiOptions) {
    extensionUiOptions.replaceChildren();
    extensionUiOptions.hidden = true;
  }
  [extensionUiInput, extensionUiEditor].forEach((field) => {
    if (!field) return;
    field.hidden = true;
    field.value = "";
  });
  if (extensionUiSubmit) extensionUiSubmit.hidden = false;
  setExtensionUiDeliveryPending(false);
}

function finishExtensionUiRequest(request) {
  if (activeExtensionUiRequest !== request) return;
  clearTimeout(extensionUiTimeoutTimer);
  extensionUiTimeoutTimer = null;
  closeModal(extensionUiModal);
  activeExtensionUiRequest = null;
  resetExtensionUiModal();
  showNextExtensionUiDialog();
}

async function cancelExtensionUiRequest() {
  if (!activeExtensionUiRequest) return;
  await sendExtensionUiResponse({ cancelled: "true" });
}

function showNextExtensionUiDialog() {
  if (activeExtensionUiRequest) return;
  while (extensionUiRequestQueue.length > 0 && extensionUiRequestExpired(extensionUiRequestQueue[0])) extensionUiRequestQueue.shift();
  const request = extensionUiRequestQueue.shift();
  if (!request) return;
  activeExtensionUiRequest = request;
  openExtensionUiDialog(request);
  if (request.expiresAt) {
    extensionUiTimeoutTimer = setTimeout(() => finishExtensionUiRequest(request), Math.max(0, request.expiresAt - Date.now()));
  }
}

function enqueueExtensionUiDialog(event) {
  if (!extensionUiModal || !event.id || !["select", "confirm", "input", "editor"].includes(event.method)) return false;
  if (activeExtensionUiRequest?.id === event.id || extensionUiRequestQueue.some((request) => request.id === event.id)) return true;
  const timeout = Number(event.timeout);
  const request = {
    ...event,
    session: currentSessionPath(),
    generation: sessionViewGeneration,
    expiresAt: Number.isFinite(timeout) && timeout > 0 ? Date.now() + timeout : null
  };
  if (!extensionUiRequestExpired(request)) extensionUiRequestQueue.push(request);
  showNextExtensionUiDialog();
  return true;
}

function openExtensionUiDialog(event) {
  resetExtensionUiModal();
  const title = event.title || "Extension request";
  if (extensionUiTitle) extensionUiTitle.textContent = title;
  if (extensionUiMessage && event.message) {
    extensionUiMessage.textContent = event.message;
    extensionUiMessage.hidden = false;
  }

  // Like Pi CLI, a confirmation is a Yes/No selector.
  const choices = event.method === "select"
    ? (Array.isArray(event.options) ? event.options : []).map((option) => ({ label: String(option), response: { value: String(option) } }))
    : event.method === "confirm"
      ? [{ label: "Yes", response: { confirmed: "true" } }, { label: "No", response: { confirmed: "false" } }]
      : null;
  const field = event.method === "input" ? extensionUiInput : extensionUiEditor;
  if (choices) {
    choices.forEach(({ label, response }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "picker-row picker-option";
      button.setAttribute("role", "option");
      const cursor = document.createElement("span");
      cursor.className = "picker-cursor";
      cursor.setAttribute("aria-hidden", "true");
      cursor.textContent = "→";
      const text = document.createElement("span");
      text.textContent = label;
      button.append(cursor, text);
      button.addEventListener("click", () => { sendExtensionUiResponse(response); });
      extensionUiOptions.append(button);
    });
    extensionUiOptions.hidden = false;
    extensionUiSubmit.hidden = true;
  } else {
    field.hidden = false;
    field.placeholder = event.placeholder || "";
    field.value = event.value || event.prefill || "";
  }
  extensionUiHint.textContent = choices
    ? "↑↓ navigate · enter select · esc cancel"
    : `enter submit${event.method === "editor" ? " · shift+enter newline" : ""} · esc cancel`;

  openModal(extensionUiModal);
  if (choices) movePickerCursor(extensionUiOptions, 0);
  else field.focus();
}

async function submitExtensionUiDialog(event) {
  event.preventDefault();
  const method = activeExtensionUiRequest?.method;
  if (method === "input") await sendExtensionUiResponse({ value: extensionUiInput.value });
  else if (method === "editor") await sendExtensionUiResponse({ value: extensionUiEditor.value });
}

function handleExtensionEditorText(event) {
  if (!promptTextarea) return;
  const text = event.text || "";
  if (!promptTextarea.value) {
    promptTextarea.value = text;
    resizePromptTextarea();
    syncComposerFocus();
    showStatus("Extension updated the editor");
    return;
  }
  if (window.confirm("Extension wants to replace your draft. Apply it?")) {
    promptTextarea.value = text;
    resizePromptTextarea();
    syncComposerFocus();
    showStatus("Extension updated the editor");
  } else {
    showStatus("Kept existing draft");
  }
}

function renderDocumentTitle() {
  document.title = extensionDocumentTitle ?? baseDocumentTitle;
}

function updateExtensionWidget(event) {
  if (!event.widgetKey) return;
  if (!Array.isArray(event.widgetLines)) extensionWidgets.delete(event.widgetKey);
  else extensionWidgets.set(event.widgetKey, { lines: event.widgetLines.map((line) => String(line)), placement: event.widgetPlacement || "aboveEditor" });
  renderExtensionWidgets();
}

function resetExtensionUiState() {
  clearTimeout(extensionUiTimeoutTimer);
  extensionUiTimeoutTimer = null;
  extensionUiRequestQueue = [];
  activeExtensionUiRequest = null;
  closeModal(extensionUiModal);
  resetExtensionUiModal();
  extensionWidgets.clear();
  extensionDocumentTitle = null;
  renderExtensionWidgets();
  renderDocumentTitle();
}

function hydrateExtensionUiState() {
  extensionWidgets.clear();
  extensionDocumentTitle = null;
  let state = {};
  try {
    state = JSON.parse(liveOutput?.dataset.extensionUiState || "{}");
  } catch (_error) {
  }
  (Array.isArray(state.widgets) ? state.widgets : []).forEach(updateExtensionWidget);
  renderExtensionWidgets();
  extensionDocumentTitle = state.title?.title == null ? null : state.title.title;
  renderDocumentTitle();
  (Array.isArray(state.pending_dialogs) ? state.pending_dialogs : []).forEach(enqueueExtensionUiDialog);
}

function renderExtensionWidgets() {
  if (!extensionWidgetsAboveContainer || !extensionWidgetsBelowContainer) return;
  extensionWidgetsAboveContainer.replaceChildren();
  extensionWidgetsBelowContainer.replaceChildren();
  extensionWidgets.forEach((widget, key) => {
    const block = document.createElement("div");
    block.className = "extension-widget";
    block.dataset.extensionWidgetKey = key;
    const title = document.createElement("span");
    title.className = "extension-widget-title";
    title.textContent = key;
    const body = document.createElement("div");
    body.textContent = widget.lines.join("\n");
    block.append(title, body);
    (widget.placement === "belowEditor" ? extensionWidgetsBelowContainer : extensionWidgetsAboveContainer).append(block);
  });
  extensionWidgetsAboveContainer.hidden = extensionWidgetsAboveContainer.children.length === 0;
  extensionWidgetsBelowContainer.hidden = extensionWidgetsBelowContainer.children.length === 0;
}

function eventTimeMilliseconds(event) {
  const value = eventTimestamp(event);
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function renderErrorEvent(event) {
  const errorText = eventErrorText(event);
  if (!errorText) return false;
  liveMessageRenderer.clearActiveActivity();
  liveErrorText = errorText;
  liveMessageRenderer.appendMessage("error", errorText, true, true, eventTimestamp(event));
  showStatus(errorText, true);
  showCurrentActiveTask("error", errorText);
  return true;
}

function startLiveBash(event) {
  if (liveMessageRenderer.bashExecutionCompleted(event.bashId)) return;
  const startedAt = eventTimeMilliseconds(event);
  liveBash = {
    id: event.bashId,
    command: event.command,
    excludeFromContext: event.excludeFromContext === true,
    startedAt
  };
  liveMessageRenderer.renderBashEvent(event);
  if (!liveAgentRunning && liveOutput?.dataset.composerCompacting !== "true" && !["sending", "exporting", "stopping"].includes(composerState?.dataset.state)) {
    setComposerState("bash", "Shell command running…");
  }
  resetEventPollBackoff();
}

function finishLiveBash(event) {
  if (liveMessageRenderer.bashExecutionCompleted(event.bashId)) return;
  liveMessageRenderer.renderBashEvent(event);
  stoppingSessionPaths.delete(currentSessionPath());
  if (liveBash?.id === event.bashId) liveBash = null;
  if (!["sending", "exporting"].includes(composerState?.dataset.state)) {
    showCurrentActiveTask("done", event.type === "bash_error" ? "Shell command failed" : "Done");
  }
}

function renderEvent(event) {
  if (["agent_start", "turn_start"].includes(event.type)) conversationController.setActivityRunning(true);
  if (["agent_end", "agent_settled"].includes(event.type)) conversationController.setActivityRunning(false);
  if (["agent_start", "agent_end", "agent_settled", "turn_end", "compaction_start"].includes(event.type)) liveMessageRenderer.clearActiveActivity();
  const preparingToolCall = event.type === "message_update" && ["toolcall_start", "toolcall_delta"].includes(event.assistantMessageEvent?.type);
  if (["agent_start", "turn_start", "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_update", "tool_execution_end", "turn_end", "agent_end", "agent_settled", "compaction_start"].includes(event.type) || eventErrorText(event)) {
    if (!preparingToolCall) liveMessageRenderer.setToolPreparation(false);
  }

  if (event.type === "bash_start") {
    startLiveBash(event);
    return;
  }

  if (event.type === "bash_update") {
    liveMessageRenderer.renderBashEvent(event);
    return;
  }

  if (["bash_end", "bash_error"].includes(event.type)) {
    finishLiveBash(event);
    return;
  }

  if (event.type === "agent_start") {
    pendingFinalAssistantReply = null;
    liveAgentRunning = true;
    liveBusySince = eventTimeMilliseconds(event);
    liveErrorText = "";
    setComposerState("running", WORKING_LABEL, { since: liveBusySince });
    showStatus(`${agentLabel()} is thinking…`);
    return;
  }

  if (event.type === "agent_end") {
    pendingFinalAssistantReply = Array.isArray(event.messages) ? event.messages.findLast((message) => message?.role === "assistant") : null;
  }

  if (event.type === "turn_start") {
    liveBusySince ||= eventTimeMilliseconds(event);
    liveErrorText = "";
    setComposerState("running", WORKING_LABEL, { since: liveBusySince });
    showStatus(`${agentLabel()} is thinking…`);
    return;
  }

  if (["message_start", "message_update", "message_end"].includes(event.type)) {
    const outcome = liveMessageRenderer.renderMessageEvent(event);
    if (liveMessageParser.eventMessage(event)?.role === "user") scratchController.userMessageShown();
    // Render first: a coalesced tool delta can also carry previously unseen text.
    if (["toolcall_start", "toolcall_delta", "toolcall_end"].includes(event.assistantMessageEvent?.type)) {
      liveMessageRenderer.clearLiveAssistantStreaming();
    }
    if (preparingToolCall) {
      const currentPart = liveMessageParser.eventMessage(event)?.content?.[event.assistantMessageEvent?.contentIndex];
      // Subagent calls are hidden by the parser until tool execution starts.
      const toolCardVisible = currentPart?.type === "toolCall" && currentPart.name !== "subagent";
      liveMessageRenderer.setToolPreparation(!toolCardVisible, eventTimestamp(event));
    }
    if (outcome.finalAssistantEnded) {
      liveOutput.dataset.assistantResponseCount = String(Number(liveOutput.dataset.assistantResponseCount) + 1);
      markCurrentSessionRead();
    }
    if (event.type === "message_end") {
      renderErrorEvent(event);
      refreshSessionStatus().catch(() => {});
    }
    return;
  }

  if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type)) {
    liveMessageRenderer.clearLiveAssistantStreaming();
    liveMessageRenderer.renderToolExecutionEvent(event);
    return;
  }

  if (event.type === "compaction") {
    if (liveOutput) liveOutput.dataset.composerCompacting = "false";
    liveMessageRenderer.renderCompactionEvent(event);
    showStatus("Compaction finished");
    if (!liveAgentRunning) liveBusySince = null;
    showCurrentActiveTask();
    refreshSessionStatus().catch(() => {});
    sidebarController.refresh().catch(() => {});
    return;
  }

  if (event.type === "extension_ui_reset") {
    resetExtensionUiState();
    return;
  }

  if (event.type === "extension_ui_request") {
    if (["select", "confirm", "input", "editor"].includes(event.method)) {
      enqueueExtensionUiDialog(event);
      return;
    }
    if (event.method === "set_editor_text") {
      handleExtensionEditorText(event);
      return;
    }
    // Keep the footer provider-independent; extension statuses may contain raw data.
    if (event.method === "setStatus") return;
    if (event.method === "setTitle") {
      extensionDocumentTitle = event.title == null ? null : event.title;
      renderDocumentTitle();
      return;
    }
    if (event.method === "setWidget") {
      updateExtensionWidget(event);
      return;
    }

    const notice = extensionUiRequestNotice(event);
    if (notice) {
      liveMessageRenderer.appendMessage(notice.role, notice.text, true, true, eventTimestamp(event));
      return;
    }
  }

  if (["custom", "custom_message", "session_info", "session_info_changed", "compaction_start", "compaction_end"].includes(event.type)) {
    updateSessionHeaderName(sessionNameFromEvent(event));
    if (event.type === "custom_message") liveMessageRenderer.renderCustomMessageEvent(event);
    if (["session_info", "session_info_changed"].includes(event.type)) sidebarController.refresh().catch(() => {});
    showStatus(eventStatusText(event));
    if (event.type === "compaction_start") {
      if (liveOutput) liveOutput.dataset.composerCompacting = "true";
      liveMessageRenderer.resetLiveCompactionTracking();
      liveMessageRenderer.removePendingCompactionMessage();
      liveMessageRenderer.appendPendingCompactionMessage(eventTimestamp(event));
      setComposerState("running", "Compacting…", { since: eventTimeMilliseconds(event) });
    }
    if (event.type === "compaction_end") {
      if (liveOutput) liveOutput.dataset.composerCompacting = "false";
      liveMessageRenderer.removePendingCompactionMessage();
      const compactionFailed = !event.aborted && !event.result && event.errorMessage;
      if (compactionFailed) renderErrorEvent(event);
      else if (!event.aborted) liveMessageRenderer.renderCompactionEvent(event);
      if (!compactionFailed) {
        if (!liveAgentRunning) liveBusySince = null;
        showCurrentActiveTask("done", event.aborted ? "Compaction aborted" : "Done");
      }
      if (!event.aborted && !compactionFailed) refreshSessionStatus().catch(() => {});
      sidebarController.refresh().catch(() => {});
    }
    return;
  }

  if (event.type === "turn_end") {
    if (!liveAgentRunning) liveBusySince = null;
    if (!liveErrorText) {
      if (liveMessageRenderer.liveAssistantSeen) showStatus("Done");
      if (!liveAgentRunning) showCurrentActiveTask();
    } else if (!liveAgentRunning) {
      showCurrentActiveTask("error", liveErrorText);
    }
    liveMessageRenderer.clearLiveAssistantStreaming();
    liveMessageRenderer.resetLiveAssistantTracking();
    return;
  }

  if (event.type === "prompt_refused") {
    // The prompt's run never started, though the page may have taken it for started.
    liveAgentRunning = event.agentRunning === true;
    liveMessageRenderer.markOptimisticUserMessageFailed(event.editorText);
    renderErrorEvent(event);
    if (!event.keepDraft) handBackToComposer(event.editorText, event.images);
    return;
  }

  if (event.type === "agent_settled") {
    liveMessageRenderer.settleUnfinishedTools();
    const reply = pendingFinalAssistantReply;
    pendingFinalAssistantReply = null;
    notifyFinalAssistantReply(reply);
    if (reply) hermesPanelController.replied();
    liveAgentRunning = false;
    liveBusySince = null;
    if (!renderErrorEvent(event)) {
      if (!liveErrorText) {
        if (liveMessageRenderer.liveAssistantSeen) showStatus("Done");
        showCurrentActiveTask();
      } else {
        showCurrentActiveTask("error", liveErrorText);
      }
    }
    liveMessageRenderer.clearLiveAssistantStreaming();
    liveMessageRenderer.resetLiveAssistantTracking();
    // Last, because a voice call may send at once what was said over the run, which needs the page to show it ended.
    voiceCallController.replyFinished(reply ? liveMessageParser.finalAssistantReplyText(reply) : "");
    return;
  }

  renderErrorEvent(event);
}

function nextEventPollDelay(failed = false) {
  // A voice call waiting for Hermes's reply polls at the usual pace even while hidden, such as in a window behind others.
  const delay = eventPollingDelay(document.hidden && !voiceCallController.waiting, composerState?.dataset.state, emptyEventPollCount, failed);
  return !document.hidden && sessionSyncBlocked() ? Math.min(delay, 1000) : delay;
}

function resetEventPollBackoff() {
  emptyEventPollCount = 0;
  lastEventPollFailed = false;
}

function resetEventCursor() {
  lastEventSeq = Number(liveOutput?.dataset.eventsAfter || 0);
  lastQueueSeq = lastEventSeq;
  queueViewGeneration += 1;
}

function reconcileQueuedMessages(queues, sequence) {
  if (!queues || !Number.isInteger(sequence) || sequence < lastQueueSeq) return false;
  liveMessageRenderer.renderQueuedMessages(queues);
  lastQueueSeq = sequence;
  return true;
}

function scheduleNextEventPoll(delay = nextEventPollDelay()) {
  if (!liveOutput) return;
  clearTimeout(eventPollTimer);
  eventPollTimer = null;
  if (eventPollingPaused()) return;
  eventPollTimer = setTimeout(() => pollEvents().catch(() => {}), delay);
}

// Polling waits while a dialog of Pi's is open, and while a new quick session's page waits for its Pi to start: a poll
// would take Pi's operation lane between the requests that the page sends one at a time, and another tab's run would
// free the editor of a message that the page holds. The page then catches up from the same cursor.
function eventPollingPaused() {
  return piModalIsOpen() || (liveOutput?.dataset.scratchPending !== undefined && scratchPiStart?.view === sessionViewGeneration);
}

function showReconnectBanner() {
  reconnectBanner?.classList.add("is-visible");
}

function hideReconnectBanner() {
  reconnectBanner?.classList.remove("is-visible");
}

function abortEventPoll() {
  if (eventPollAbortController) {
    eventPollAbortController.piSuppressedAbort = true;
    eventPollAbortController.abort();
  }
  eventPollAbortController = null;
  eventPollInFlight = false;
}

function composerDraftStorageKey(session = promptSessionInput?.value || "") {
  // Gripi keeps nothing of a scratch session, not even a draft.
  return session && !scratchController.page ? `gripi:composer-draft:${session}` : null;
}

function loadStoredComposerDraft() {
  const key = composerDraftStorageKey();
  if (!key || !promptTextarea) return;

  try {
    const message = localStorage.getItem(key);
    if (message === null || promptTextarea.value) return;
    promptTextarea.value = message;
    resizePromptTextarea();
  } catch (_error) {
  }
}

function persistStoredComposerDraft() {
  const key = composerDraftStorageKey();
  if (!key || !promptTextarea) return;

  try {
    if (promptTextarea.value) localStorage.setItem(key, promptTextarea.value);
    else localStorage.removeItem(key);
  } catch (_error) {
  }
}

function clearStoredComposerDraft(session = promptSessionInput?.value || "") {
  const key = composerDraftStorageKey(session);
  if (!key) return;

  try {
    localStorage.removeItem(key);
  } catch (_error) {
  }
}

function composerDraft() {
  return {
    session: promptSessionInput?.value || "",
    message: promptTextarea?.value || "",
    images: pendingImages.map((entry) => entry.file)
  };
}

function restoreComposerDraft(draft) {
  if (!draft || promptSessionInput?.value !== draft.session) return;
  if (promptTextarea && draft.message) {
    promptTextarea.value = draft.message;
    resizePromptTextarea();
    persistStoredComposerDraft();
  }
  if (draft.images.length > 0) addImageFiles(draft.images, { restore: true });
}

async function refreshCurrentSessionPreservingComposer(url = window.location.href) {
  const draft = composerDraft();

  const refreshed = await switchSession(url, { push: false, focus: false, preserveScroll: true });

  if (refreshed) restoreComposerDraft(draft);
  return refreshed;
}

function resumeEventPolling(hiddenDuration = 0) {
  if (!liveOutput) return;

  const resumeStartedAt = Date.now();
  clearTimeout(eventPollTimer);
  clearTimeout(eventPollResumeTimer);
  abortEventPoll();
  resetEventPollBackoff();
  // Polls slow down while the page is hidden, so after a long absence the next poll refreshes the session.
  if (hiddenDuration >= STALE_SESSION_REFRESH_AFTER_MS) lastSessionSyncAt = 0;
  scheduleNextEventPoll(0);
  eventPollResumeTimer = setTimeout(() => {
    // An open modal pauses polling, so a missing sync says nothing about the connection.
    if (!document.hidden && !eventPollingPaused() && lastSessionSyncAt < resumeStartedAt) showReconnectBanner();
  }, 5000);
}

function sessionSyncRefreshRequired(sync) {
  if (!sync || !liveOutput) return false;

  const renderedMode = liveOutput.dataset.sessionSyncMode;
  const incomingBlocked = BLOCKED_SYNC_MODES.includes(sync.mode);
  const renderedBlocked = BLOCKED_SYNC_MODES.includes(renderedMode);
  return (incomingBlocked && (sync.mode !== renderedMode || sync.revision !== liveOutput.dataset.sessionSyncRevision)) ||
    (renderedBlocked && !incomingBlocked) ||
    (renderedBlocked && composerState?.dataset.state === "running" && sync.gateway_busy === false) ||
    (renderedMode === "managed" && sync.mode === "available");
}

// Unlike switching sessions, this leaves the composer alone, so typing carries on while the conversation catches up.
async function refreshSessionInBackground(controller, generation) {
  const session = currentSessionPath();
  const switchGeneration = sessionSwitchGeneration.capture();
  const current = () => !controller.signal.aborted && generation === sessionViewGeneration &&
    sessionSwitchGeneration.current(switchGeneration) && session === currentSessionPath();
  const response = await fetch(withReadState(sessionFragmentUrl(window.location.href), document, hermesPanelController.lookedAt()), {
    headers: { "Accept": "application/json" }, signal: controller.signal
  });
  if (!response.ok) throw new Error("Session refresh failed");
  const payload = await response.json();
  // Whatever supersedes the refresh also aborts its poll, so failing here stays silent unless the poll timed out.
  if (!current()) throw new Error("Session refresh superseded");
  // A new session gets its own path once Pi saves it, which only a full refresh picks up.
  if (payload.session !== session) return refreshCurrentSessionPreservingComposer(withReadState(new URL(window.location.href), document, hermesPanelController.lookedAt()).href);
  const template = document.createElement("template");
  template.innerHTML = payload.conversation_html;
  const snapshot = template.content.querySelector("#conversation-scroll");
  const incomingOutput = snapshot?.querySelector("#live-output");
  if (!incomingOutput) throw new Error("Missing conversation snapshot");
  conversationController.rememberMessageSources(snapshot);
  enhanceMarkdown(snapshot);
  enhanceMessageLinks(snapshot);
  await liveMessageRenderer.hydrateTerminalOutputs(snapshot, { notify: false });
  if (!current()) throw new Error("Session refresh superseded");

  // Capture interaction at apply time, not when the background request started.
  const scrollSnapshot = conversationScrollSnapshot();
  const removed = conversationController.reconcileSnapshot(snapshot);
  removed.forEach((message) => liveMessageRenderer.releaseMessageImageObjectURLs(message));
  liveOutput.replaceChildren();
  Object.assign(liveOutput.dataset, incomingOutput.dataset);
  const banner = template.content.querySelector("[data-session-sync-banner]");
  const previousBanner = promptForm.querySelector("[data-session-sync-banner]");
  const comparableBanner = previousBanner?.cloneNode(true);
  const localError = comparableBanner?.querySelector("[data-session-sync-error]");
  if (localError) {
    localError.textContent = "";
    localError.hidden = true;
  }
  if (comparableBanner?.outerHTML !== banner?.outerHTML) {
    previousBanner?.remove();
    if (banner) promptForm.prepend(banner);
  }
  commandList?.classList.toggle("is-disabled", sessionSyncBlocked());
  if (commandList) {
    if (sessionSyncBlocked()) commandList.dataset.sessionSyncBlocked = "true";
    else delete commandList.dataset.sessionSyncBlocked;
  }
  const clearQueue = document.querySelector("[data-clear-queue]");
  if (clearQueue) clearQueue.disabled = sessionSyncBlocked();
  liveMessageRenderer.bind();
  restoreSessionLiveState({ resetIdleState: true });
  // The refresh skipped the events that would end a voice call's wait, so the reply comes from the page.
  if (!liveAgentRunning) voiceCallController.replyFinishedOnPage();
  resetEventCursor();
  updateSessionHeaderName(payload.title);
  // The refresh skipped the events of the messages that Pi took, which the conversation shows instead.
  if (document.querySelector('#conversation-scroll article[data-role="user"]:not([data-optimistic])')) scratchController.userMessageShown();
  refreshSessionStatus(generation).catch(() => {});
  if (!restorePreservedConversationScroll(scrollSnapshot)) conversationController.scrollToBottom("auto", { force: true });
  conversationController.updateJumpControls();
  currentSessionFindController.historyChanged();
  sidebarController.requestRefresh();
}

async function pollEvents() {
  if (!liveOutput) return;
  if (sessionSwitching()) {
    scheduleNextEventPoll(250);
    return;
  }
  if (eventPollingPaused()) return;
  if (eventPollInFlight) return;

  const generation = sessionViewGeneration;
  const controller = new AbortController();
  const pollTimeout = setTimeout(() => controller.abort(), 12000);
  let pollSucceeded = false;
  eventPollInFlight = true;
  eventPollAbortController = controller;
  try {
    const eventsUrl = new URL(liveOutput.dataset.eventsUrl, window.location.origin);
    eventsUrl.searchParams.set("after", lastEventSeq);
    const response = await fetch(eventsUrl, { signal: controller.signal });
    // A server error, such as a proxy's 502 while the gateway is down, fails the poll like no answer; a 4xx is the gateway's answer.
    if (response.status >= 500) throw new Error(`Event poll failed with HTTP ${response.status}`);
    // A scratch session ended elsewhere, such as in another tab or with the gateway, is no longer there.
    if (response.status === 404) scratchController.gone();
    if (!response.ok || !eventPollCurrent(generation, sessionViewGeneration)) return;

    const payload = await response.json();
    if (!eventPollCurrent(generation, sessionViewGeneration)) return;
    if (payload.gone) {
      scratchController.gone();
      return;
    }
    // Polling can resume after sleep without a wake event, and an empty batch then hides what the gap missed.
    const stale = !document.hidden && Date.now() - lastSessionSyncAt >= STALE_SESSION_REFRESH_AFTER_MS;
    const refreshRequired = stale || sessionSyncRefreshRequired(payload.session_sync) || payload.missed;
    if (refreshRequired) {
      pendingFinalAssistantReply = null;
      // Unlike a failed poll, a failed refresh warns at once: the view may be missing what the refresh was for.
      await refreshSessionInBackground(controller, generation).catch((error) => {
        if (!controller.piSuppressedAbort) showReconnectBanner();
        throw error;
      });
    }
    lastSessionSyncAt = Date.now();
    pollSucceeded = true;
    hideReconnectBanner();
    if (refreshRequired) {
      // The refreshed page doesn't have the messages that Pi refused, which only their events put back in the composer.
      payload.events.filter((event) => event.type === "prompt_refused").forEach(renderEvent);
      return;
    }
    sudoPromptController.update(payload.sudo_requests);
    pcApprovalsController.update(payload.pc_approvals);
    workerController.update(payload.worker, payload.worker_notices);
    if (Number.isInteger(payload.last_seq)) {
      lastEventSeq = payload.last_seq;
    }
    emptyEventPollCount = payload.events.length > 0 ? 0 : emptyEventPollCount + 1;
    if (payload.events.length > 0 && composerState?.dataset.state === "running" && !waitingForOutputSince) startWaitingForOutput();
    updateWaitingForOutputStatus();
    // Only the batch's final queue matters; last_seq orders it against a clear-queue response.
    const queueEvent = payload.events.findLast((event) => event.type === "queue_update");
    if (queueEvent && reconcileQueuedMessages(queueEvent, payload.last_seq)) showStatus(eventStatusText(queueEvent));
    payload.events.forEach((event) => {
      if (event.type === "queue_update") return;
      // The cursor is already past this batch, so one event that fails must not take the rest with it.
      try {
        updateStatusFromEvent(event);
        renderEvent(event);
      } catch (error) {
        console.error("Could not render event", event, error);
      }
    });
  } catch (_error) {
    pollSucceeded = false;
    if (!controller.piSuppressedAbort && eventPollCurrent(generation, sessionViewGeneration)) {
      // A single failed poll is usually a blip that the next poll recovers from.
      if (lastEventPollFailed && !document.hidden) showReconnectBanner();
      lastEventPollFailed = true;
    }
  } finally {
    clearTimeout(pollTimeout);
    if (pollSucceeded) lastEventPollFailed = false;
    if (eventPollAbortController === controller) {
      eventPollAbortController = null;
      eventPollInFlight = false;
      if (eventPollCurrent(generation, sessionViewGeneration) && !controller.piSuppressedAbort) scheduleNextEventPoll(nextEventPollDelay(!pollSucceeded));
    }
  }
}

function restoreSubmittedComposerInput(message, imageFiles) {
  if (promptTextarea && message) {
    promptTextarea.value = promptTextarea.value ? `${message}\n${promptTextarea.value}` : message;
    persistStoredComposerDraft();
  }
  imageFiles.forEach((file) => pendingImages.push({ file, url: URL.createObjectURL(file) }));
  renderAttachments();
  resizePromptTextarea();
}

// A new quick session's Pi starts as its page opens, and the page asks for its status once Pi is up. Until then, the
// page holds what it would send to Pi, and then sends it one request at a time, as the gateway takes Pi's operation lane
// for each, and not all of them try again. The page stays pending until they have gone.
function scratchPiStarted() {
  const view = sessionViewGeneration;
  if (scratchPiStart?.view !== view) {
    const start = { view, waiting: 0, turns: Promise.resolve() };
    start.ready = fetch("/scratch/ready", { method: "POST", body: new URLSearchParams({ session: currentSessionPath() }), headers: { Accept: "application/json" } })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || payload?.ready !== true) throw new Error(payload?.error || "Pi could not start");
      });
    start.ready.catch(() => {
      if (scratchPiStart !== start) return;
      scratchPiStart = null;
      // Live updates go on, such as of another tab's use of the session, until something here starts Pi again.
      scheduleNextEventPoll();
    });
    scratchPiStart = start;
    scratchPiTurn().then((endTurn) => refreshSessionStatus(view).finally(endTurn)).catch(() => {});
  }
  return scratchPiStart;
}

// Waits until a request may reach a new quick session's Pi: once Pi is up and what waited before it has its answer.
// Resolves to the function that ends the request's turn, once it has its answer too, and the last one resumes polling.
// A message, a shell command or an export ends its turn as it goes, as its answer can wait for what only events show,
// such as the command's output or an extension's dialog, and the editor takes nothing more meanwhile. Rejects with Pi's error when Pi couldn't start, after which the next call asks again and so starts Pi again, and when
// the page shows another session by then, whose requests these aren't.
async function scratchPiTurn() {
  if (liveOutput?.dataset.scratchPending === undefined) return () => {};
  const start = scratchPiStarted();
  const previous = start.turns;
  let next;
  start.turns = new Promise((resolve) => { next = resolve; });
  start.waiting += 1;
  const leave = () => {
    start.waiting -= 1;
    next();
  };
  try {
    await start.ready;
    await previous;
    if (start.view !== sessionViewGeneration) throw new Error("The page shows another session");
  } catch (error) {
    leave();
    throw error;
  }
  return () => {
    leave();
    if (start.waiting === 0 && start.view === sessionViewGeneration) {
      delete liveOutput.dataset.scratchPending;
      // The events since the cursor bring what happened meanwhile, so a long wait doesn't count as a stale page. Not at
      // once, as a poll would take Pi's operation lane from a message that goes just now.
      lastSessionSyncAt = Date.now();
      scheduleNextEventPoll();
    }
  };
}

// Holds what the page would send to a new quick session until its Pi is up. Resolves to whether it may go: not once Stop
// took it back with takeBack, nor in another view. Throws Pi's error when Pi couldn't start and it may still go.
async function holdForScratchPi(takeBack) {
  if (liveOutput?.dataset.scratchPending === undefined) return true;
  const held = { takeBack, view: sessionViewGeneration, takenBack: false };
  const current = () => !held.takenBack && held.view === sessionViewGeneration;
  heldSubmission = held;
  try {
    (await scratchPiTurn())();
  } catch (error) {
    if (current()) throw error;
  } finally {
    if (heldSubmission === held) heldSubmission = null;
  }
  return current();
}

// Takes back the message that the page holds for a new quick session's Pi, which never reached the gateway.
function takeBackHeldSubmission() {
  const held = heldSubmission;
  if (held?.view !== sessionViewGeneration) return false;
  heldSubmission = null;
  held.takenBack = true;
  // Esc twice may have taken it back, which a third Esc doesn't confirm for stopping Pi.
  escapeStopConfirmationExpiresAt = 0;
  held.takeBack();
  return true;
}

async function submitBashPrompt(rawMessage, bashCommand) {
  const generation = sessionViewGeneration;
  const switchGeneration = sessionSwitchGeneration.capture();
  const submittedSession = promptSessionInput?.value;
  const submittedImageFiles = pendingImages.map((entry) => entry.file);
  const submissionGeneration = ++promptSubmissionGeneration;
  const submittedViewChanged = () => generation !== sessionViewGeneration || !sessionSwitchGeneration.current(switchGeneration) || submittedSession !== promptSessionInput?.value;
  const retryCancelled = () => submittedViewChanged() || submissionGeneration !== promptSubmissionGeneration;
  const formData = new FormData(promptForm);
  addSessionViewFormParams(formData);
  formData.set("message", rawMessage);
  formData.set("bash_mode", "bash");
  submittedImageFiles.forEach((file) => formData.append("images[]", file, file.name || "image"));

  promptTextarea.value = "";
  clearStoredComposerDraft(submittedSession);
  clearAttachments();
  commandList?.classList.remove("is-visible");
  commandList?.removeAttribute("open");
  resetCommandSelection();
  resizePromptTextarea();
  // Like Pi CLI, show the command running at once; the running state also polls fast enough to bring its card soon. A new
  // quick session's page sends it once Pi is up.
  const held = liveOutput?.dataset.scratchPending !== undefined;
  if (held) setComposerState("sending", "Sending…");
  else if (composerState?.dataset.state !== "running") setComposerState("bash", "Shell command running…");
  resetEventPollBackoff();
  scheduleNextEventPoll(0);

  const restoreSubmittedBashInput = (errorMessage) => {
    showStatus(errorMessage, true);
    if (submittedViewChanged()) return;
    restoreSubmittedComposerInput(rawMessage, submittedImageFiles);
    // A prompt sent meanwhile owns the composer state.
    if (!["sending", "exporting"].includes(composerState?.dataset.state)) showCurrentActiveTask("error", errorMessage);
  };

  try {
    const go = await holdForScratchPi(() => {
      restoreSubmittedComposerInput(rawMessage, submittedImageFiles);
      showCurrentActiveTask("idle", "");
    });
    if (!go) return;
  } catch (error) {
    setComposerState("idle");
    restoreSubmittedBashInput(error.message);
    return;
  }
  if (held) setComposerState("bash", "Shell command running…");

  try {
    const result = await sendPromptRequest(promptForm.action, formData, {
      retryCancelled,
      onRetry: () => showStatus("Waiting to send…", true)
    });
    if (result.cancelled) return;
    const { response, payload } = result;
    if (submittedViewChanged()) {
      sidebarController.requestRefresh();
      return;
    }
    if (!response.ok || !payload?.bash_id) {
      restoreSubmittedBashInput(payload?.error || (payload?.code === "session_operation_pending" ? "Another session operation is pending. Please retry." : "Shell command failed to start"));
      return;
    }

    const completionEvent = {
      type: payload.error ? "bash_error" : "bash_end",
      bashId: payload.bash_id,
      command: bashCommand.command,
      excludeFromContext: bashCommand.excludeFromContext,
      result: payload.data || {},
      error: payload.error,
      gatewayTimestamp: Date.now()
    };
    finishLiveBash(completionEvent);
  } catch (_error) {
    restoreSubmittedBashInput("Shell command failed to start");
  } finally {
    scheduleNextEventPoll(0);
  }
}

async function submitExportPrompt(rawMessage, exportCommand, { composer = true } = {}) {
  const activeRun = composerState?.dataset.state === "running";
  const generation = sessionViewGeneration;
  const switchGeneration = sessionSwitchGeneration.capture();
  const submittedSession = promptSessionInput?.value;
  const submittedImageFiles = pendingImages.map((entry) => entry.file);
  const submissionGeneration = ++promptSubmissionGeneration;
  const submittedViewChanged = () => generation !== sessionViewGeneration || !sessionSwitchGeneration.current(switchGeneration) || submittedSession !== promptSessionInput?.value;
  const retryCancelled = () => submittedViewChanged() || submissionGeneration !== promptSubmissionGeneration;
  const formData = new FormData();
  formData.set("session", submittedSession);
  formData.set("filename", exportCommand.filename);

  if (composer) {
    promptTextarea.value = "";
    clearStoredComposerDraft(submittedSession);
    clearAttachments();
    commandList?.classList.remove("is-visible");
    commandList?.removeAttribute("open");
    resetCommandSelection();
    resizePromptTextarea();
  }
  setComposerState("exporting", "Exporting…");
  showStatus("Exporting session…", true);

  try {
    const result = await sendExportRequest(formData, {
      retryCancelled,
      onRetry: () => {
        setComposerState("exporting", "Waiting to export…");
        showStatus("Waiting to export…", true);
      }
    });
    if (result.cancelled || retryCancelled()) return;
    if (!result.response.ok) throw new Error(result.payload?.error || "Session could not be exported");

    const filename = await downloadResponse(result.response, exportCommand.filename || "pi-session.html", { cancelled: retryCancelled });
    if (!filename || retryCancelled()) return;

    if (composerState?.dataset.state === "exporting") {
      if (activeRun) showCurrentActiveTask();
      else setComposerState("done", "Exported");
    }
    showStatus(`Downloaded ${filename}`, true);
  } catch (error) {
    if (submittedViewChanged()) return;

    if (composer) restoreSubmittedComposerInput(rawMessage, submittedImageFiles);
    if (composerState?.dataset.state === "exporting") {
      if (activeRun) showCurrentActiveTask();
      else setComposerState("error", error.message || "Session could not be exported");
    }
    showStatus(error.message || "Session could not be exported", true);
  }
}

const PROMPT_RETRY_DELAYS = [250, 500, 1_000];

async function sendExportRequest(formData, { retryCancelled, onRetry }) {
  (await scratchPiTurn())();
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch("/sessions/export", { method: "POST", body: formData, headers: { "Accept": "application/json" } });
    if (response.ok) return { response, payload: null };

    const payload = await response.json().catch(() => null);
    const retryDelay = PROMPT_RETRY_DELAYS[attempt];
    const retryable = response.status === 409 && payload?.code === "session_operation_pending" && payload?.retryable !== false && retryDelay !== undefined;
    if (!retryable) return { response, payload };
    if (retryCancelled()) return { cancelled: true };

    onRetry();
    await new Promise((resolve) => setTimeout(resolve, retryDelay));
    if (retryCancelled()) return { cancelled: true };
  }
}

async function sendPromptRequest(action, formData, { retryCancelled, onRetry }) {
  for (let attempt = 0; ; attempt += 1) {
    // The first attempt told the gateway where the user sent the message, which a late retry mustn't repeat.
    if (attempt > 0) formData.set("retry", "1");
    const response = await fetch(action, { method: "POST", body: formData, headers: { "Accept": "application/json" }, redirect: "manual" });
    if (response.type === "opaqueredirect") return { response, payload: null };

    const payload = await response.json().catch(() => null);
    if (response.ok) return { response, payload };
    const retryDelay = PROMPT_RETRY_DELAYS[attempt];
    const retryable = response.status === 409 && payload?.code === "session_operation_pending" && payload?.retryable !== false && retryDelay !== undefined;
    if (!retryable) return { response, payload };
    if (retryCancelled()) return { cancelled: true };

    onRetry();
    await new Promise((resolve) => setTimeout(resolve, retryDelay));
    if (retryCancelled()) return { cancelled: true };
  }
}

function canSubmitPrompt() {
  return promptTextarea && !promptTextarea.disabled && composerState?.dataset.state !== "sending";
}

async function submitPrompt(event) {
  event.preventDefault();

  if (!canSubmitPrompt()) return;

  const rawMessage = promptTextarea.value;
  // Hermes reads ! and / itself.
  const bashCommand = !hermesSession() && parseNativeBash(rawMessage);
  if (bashCommand) return submitBashPrompt(rawMessage, bashCommand);
  return sendPrompt(rawMessage, submittedStreamingBehavior());
}

// Without the composer, the message goes alone: the draft and attachments are neither sent, cleared nor restored.
// It resolves to true once the gateway takes the message, to the error it shows when the gateway refuses it, and to
// nothing when the message is abandoned, such as for another view.
async function sendPrompt(rawMessage, streamingBehavior, { composer = true, keepDraftEditable = false } = {}) {
  const handleBuiltinCommand = streamingBehavior !== "follow_up" && !hermesSession();
  const exportCommand = handleBuiltinCommand ? sessionExportSlashCommand(rawMessage) : null;
  if (exportCommand) return submitExportPrompt(rawMessage, exportCommand, { composer });

  const queuedPrompt = !!streamingBehavior;
  const followUp = streamingBehavior === "follow_up";
  const steer = streamingBehavior === "steer";
  const compactingQueuedPrompt = queuedPrompt && liveOutput?.dataset.composerCompacting === "true";
  const previousWaitingForOutputSince = waitingForOutputSince;

  const generation = sessionViewGeneration;
  const switchGeneration = sessionSwitchGeneration.capture();
  const submittedSession = promptSessionInput?.value;
  const submittedViewChanged = () => generation !== sessionViewGeneration || !sessionSwitchGeneration.current(switchGeneration) || submittedSession !== promptSessionInput?.value;
  const stopHandlingChangedSubmittedView = () => {
    if (!submittedViewChanged()) return false;

    sidebarController.requestRefresh();
    return true;
  };
  const message = rawMessage.trim();
  const held = liveOutput?.dataset.scratchPending !== undefined;
  const submittedImageFiles = composer ? pendingImages.map((entry) => entry.file) : [];
  if (!message && submittedImageFiles.length === 0) return;
  const submissionGeneration = ++promptSubmissionGeneration;
  const submittedPromptSuperseded = () => submissionGeneration !== promptSubmissionGeneration;
  if (streamingBehavior && composer) selectStreamingBehavior("steer", { focus: false });

  const formData = new FormData(promptForm);
  addSessionViewFormParams(formData);
  formData.set("message", message);
  if (keepDraftEditable) formData.set("keep_draft", "1");
  formData.set("bash_mode", "prompt");
  formData.delete("streaming_behavior");
  submittedImageFiles.forEach((file) => formData.append("images[]", file, file.name || "image"));
  if (streamingBehavior) formData.set("streaming_behavior", streamingBehavior);

  const nameCommand = handleBuiltinCommand && sessionNameSlashCommand(message);
  const compactCommand = handleBuiltinCommand && sessionCompactSlashCommand(message);
  const forkCommand = handleBuiltinCommand && sessionForkSlashCommand(message);
  const treeCommand = handleBuiltinCommand && sessionTreeSlashCommand(message);
  const cloneCommand = handleBuiltinCommand && sessionCloneSlashCommand(message);
  const newCommand = handleBuiltinCommand && sessionNewSlashCommand(message);
  const modelCommand = handleBuiltinCommand && sessionModelSlashCommand(message);
  const reloadCommand = handleBuiltinCommand && sessionReloadSlashCommand(message);
  const authGuidanceCommand = handleBuiltinCommand ? sessionAuthGuidanceSlashCommand(message) : null;
  if (!nameCommand && !compactCommand && !forkCommand && !treeCommand && !cloneCommand && !newCommand && !modelCommand && !reloadCommand && !authGuidanceCommand) {
    if (!queuedPrompt) {
      liveMessageRenderer.resetLiveAssistantTracking();
      document.querySelectorAll(".tree-position-banner").forEach((banner) => banner.remove());
      const optimisticImages = submittedImageFiles.map((file) => ({ src: URL.createObjectURL(file), alt: file.name || "Attached image" }));
      liveMessageRenderer.appendMessage("user", message || `[${imageAttachmentLabel(submittedImageFiles.length)}]`, true, true, new Date(), { optimistic: true, optimisticText: message, images: optimisticImages });
    }
    resetEventPollBackoff();
    scheduleNextEventPoll(0);
  } else if (compactCommand) {
    liveMessageRenderer.resetLiveAssistantTracking();
    liveMessageRenderer.resetLiveCompactionTracking();
    resetEventPollBackoff();
    scheduleNextEventPoll(0);
    liveMessageRenderer.appendPendingCompactionMessage(new Date());
    sidebarController.markSessionCompacting(submittedSession);
  }
  if (composer) {
    promptTextarea.value = "";
    clearStoredComposerDraft(submittedSession);
    clearAttachments();
    commandList?.classList.remove("is-visible");
    commandList?.removeAttribute("open");
    resetCommandSelection();
    resizePromptTextarea();
  }
  setComposerState("sending", nameCommand ? "Naming…" : compactCommand ? "Compacting…" : reloadCommand ? "Reloading…" : cloneCommand ? "Cloning…" : newCommand ? "Starting…" : forkCommand ? "Opening fork…" : treeCommand ? "Opening tree…" : modelCommand ? "Opening model settings…" : authGuidanceCommand ? "Opening instructions…" : compactingQueuedPrompt ? "Queueing for after compaction…" : followUp ? "Queueing follow-up…" : steer ? "Steering…" : "Sending…", { keepDraftEditable });
  showStatus(nameCommand ? "Setting session name…" : compactCommand ? "Compacting session…" : reloadCommand ? "Reloading Pi resources…" : cloneCommand ? "Cloning session…" : newCommand ? "Starting new session…" : forkCommand ? "Opening fork picker…" : treeCommand ? "Opening session tree…" : modelCommand ? "Opening model settings…" : authGuidanceCommand ? "Opening authentication instructions…" : compactingQueuedPrompt ? "Queueing for after compaction…" : followUp ? "Queueing follow-up…" : steer ? "Steering Pi…" : "Sending…", true);

  const restoreSubmittedPromptInput = (text = message) => {
    if (composer) restoreSubmittedComposerInput(text, submittedImageFiles);
    if (cloneCommand || newCommand) hideSessionSwitching();
  };

  const clearPendingCompaction = () => {
    if (!compactCommand) return;

    liveMessageRenderer.removePendingCompactionMessage();
    sidebarController.refresh({ force: true }).catch(() => {});
  };

  const showControlCommandFailure = (message) => {
    restoreSubmittedPromptInput();
    if (reloadCommand && liveBash) setComposerState("bash", "Shell command running…");
    else if (queuedPrompt) showCurrentActiveTask("error", message);
    else setComposerState("error", message);
    showStatus(message, true);
  };

  let refusal = null;
  const showPromptFailure = (errorMessage, { retryableContention = false } = {}) => {
    refusal = errorMessage;
    restoreSubmittedPromptInput();
    clearPendingCompaction();
    if (queuedPrompt) {
      const currentState = composerState?.dataset.state;
      if (composer && ["running", "sending"].includes(currentState)) selectStreamingBehavior(streamingBehavior, { focus: false });
      if (currentState === "sending") setComposerState("running", compactingQueuedPrompt ? "Compacting…" : WORKING_LABEL, { since: previousWaitingForOutputSince });
      showStatus(errorMessage, true);
      return;
    }
    if (retryableContention) liveMessageRenderer.removeOptimisticUserMessage(message);
    else liveMessageRenderer.markOptimisticUserMessageFailed(message);
    // A message that waited for a new quick session's Pi may meet a run that started meanwhile, such as another tab's.
    if (liveBash || held) showCurrentActiveTask("error", errorMessage);
    else setComposerState("error", errorMessage);
    showStatus(errorMessage, true);
    liveMessageRenderer.appendMessage("assistant", `Prompt failed to send:\n\n${errorMessage}`, true, true, new Date(), { finalAssistantResponse: true, error: true });
  };

  try {
    const go = await holdForScratchPi(() => {
      liveMessageRenderer.removeOptimisticUserMessage(message);
      // As typed, since it never left.
      restoreSubmittedPromptInput(rawMessage);
      clearPendingCompaction();
      // Such as another tab's run, which goes on.
      showCurrentActiveTask("idle", "");
    });
    if (!go) return;
  } catch (error) {
    showPromptFailure(error.message);
    return refusal;
  }
  // Not while the message waits for a new quick session's Pi, as Stop takes it back meanwhile.
  if (cloneCommand || newCommand) showSessionSwitching();

  let response;
  let responsePayload;
  try {
    const result = await sendPromptRequest(promptForm.action, formData, {
      retryCancelled: () => stopHandlingChangedSubmittedView() || submittedPromptSuperseded(),
      onRetry: () => {
        setComposerState("sending", "Waiting to send…", { keepDraftEditable });
        showStatus("Waiting to send…", true);
      }
    });
    if (result.cancelled) {
      if (!submittedViewChanged()) {
        clearPendingCompaction();
        if (!queuedPrompt) liveMessageRenderer.removeOptimisticUserMessage(message);
      }
      return;
    }
    response = result.response;
    responsePayload = result.payload;
  } catch (_error) {
    if (stopHandlingChangedSubmittedView()) return;
    if (submittedPromptSuperseded()) return;
    if (nameCommand || reloadCommand) {
      showControlCommandFailure(nameCommand ? "Session name could not be changed" : "Pi resources could not be reloaded");
      return;
    }
    showPromptFailure("Prompt failed to send");
    return refusal;
  }
  if (stopHandlingChangedSubmittedView()) return;
  if (submittedPromptSuperseded()) return;

  if (!response.ok && response.type !== "opaqueredirect") {
    const payload = responsePayload;
    if (stopHandlingChangedSubmittedView()) return;
    if (submittedPromptSuperseded()) return;
    if (cloneCommand && payload?.cancelled) {
      restoreSubmittedPromptInput();
      setComposerState("idle");
      showStatus("Clone cancelled", true);
      return;
    }
    if (nameCommand || reloadCommand) {
      showControlCommandFailure(payload?.error || (nameCommand ? "Session name could not be changed" : "Pi resources could not be reloaded"));
      return;
    }
    const retryableContention = payload?.code === "session_operation_pending";
    const errorMessage = payload?.error || (retryableContention ? "Another session operation is pending. Please retry." : "Prompt failed to send");
    showPromptFailure(errorMessage, { retryableContention });
  } else if (response.ok) {
    const payload = responsePayload;
    if (stopHandlingChangedSubmittedView()) return;
    if (submittedPromptSuperseded()) return;
    if (cloneCommand && payload?.cancelled) {
      restoreSubmittedPromptInput();
      setComposerState("idle");
      showStatus("Clone cancelled", true);
      return;
    }
    if (payload?.command === "name") {
      if (payload.error) {
        restoreSubmittedPromptInput();
        if (queuedPrompt) showCurrentActiveTask("error", payload.error);
        else setComposerState("error", payload.error);
        showStatus(payload.error, true);
        return;
      }
      if (composer) clearStoredComposerDraft(submittedSession);
      if (payload?.session && promptSessionInput && payload.session !== promptSessionInput.value) {
        const switched = await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
        if (switched) appendSessionNameFeedback(payload);
        return;
      }
      updateSessionHeaderName(payload.name);
      if (queuedPrompt) showCurrentActiveTask();
      else setComposerState("done", payload.current ? "Named" : "Name set");
      showStatus(payload.current ? `Session name: “${payload.name}”` : eventStatusText({ type: "session_info", name: payload.name }), true);
      appendSessionNameFeedback(payload);
      sidebarController.refresh().catch(() => {});
      return;
    }
    if (composer) clearStoredComposerDraft(submittedSession);
    if (payload?.command === "reload") {
      setComposerState("success", "Reloaded");
      refreshCommandsAfterReload();
      showStatus("Pi resources reloaded", true);
      return;
    }
    if (payload?.command === "compact") {
      sidebarController.refresh().catch(() => {});
      if (composerState?.dataset.state === "sending") setComposerState("running", "Compacting…");
      showStatus("Compaction started", true);
      return;
    }
    if (payload?.command === "fork") {
      if (queuedPrompt) showCurrentActiveTask();
      else setComposerState("idle", "", { focus: false });
      showStatus("Choose a fork point", true);
      openForkSessionModal();
      return;
    }
    if (payload?.command === "tree") {
      if (queuedPrompt) showCurrentActiveTask();
      else setComposerState("idle", "", { focus: false });
      showStatus("Choose a tree entry", true);
      openTreeSessionModal();
      return;
    }
    if (payload?.command === "model") {
      if (queuedPrompt) showCurrentActiveTask();
      else setComposerState("idle", "", { focus: false });
      openModelSettingsModal();
      return;
    }
    if (payload?.command === "login" || payload?.command === "logout") {
      showCurrentActiveTask("done", "Instructions shown");
      if (queuedPrompt && composerState?.dataset.state === "running") selectStreamingBehavior(streamingBehavior, { focus: false });
      liveMessageRenderer.appendMessage("gateway", payload.message, true, true, new Date(), { markdown: true });
      return;
    }
    if (payload?.session && promptSessionInput && payload.session !== promptSessionInput.value) {
      await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
      return;
    }
    if (cloneCommand || newCommand) hideSessionSwitching();
    if (payload?.queued_after_compaction || payload?.compacting) {
      liveAgentRunning = payload?.running === true;
      setComposerState("running", "Compacting…", { since: previousWaitingForOutputSince });
      if (payload?.queued_after_compaction) showStatus("Queued for after compaction", true);
    } else if (payload?.running === false) {
      setComposerState("done", "Done");
      showStatus("Done");
    } else {
      liveAgentRunning = true;
      setComposerState("running", WORKING_LABEL);
      if (payload?.follow_up) showStatus("Sent to follow-up queue", true);
      else if (payload?.steer) showStatus("Steered Pi", true);
    }
  } else {
    if (composer) clearStoredComposerDraft(submittedSession);
    liveAgentRunning = true;
    setComposerState("running", WORKING_LABEL);
  }
  conversationController.scrollToBottom();
  return refusal ?? true;
}

async function clearQueuedMessages(event) {
  const button = event.currentTarget;
  if (button.disabled || sessionSyncBlocked()) return;
  if (!window.confirm("Remove all queued messages? Pi will keep running.")) return;

  const generation = sessionViewGeneration;
  const queueGeneration = queueViewGeneration;
  const session = currentSessionPath();
  const current = () => generation === sessionViewGeneration && queueGeneration === queueViewGeneration && session === currentSessionPath();
  const errorMessage = document.querySelector("[data-clear-queue-error]");
  errorMessage.hidden = true;
  button.disabled = true;
  try {
    const response = await fetch("/clear_queue", {
      method: "POST",
      body: new URLSearchParams({ session }),
      headers: { "Accept": "application/json" }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not clear the queue. Please try again.");
    if (!current()) return;
    // Do not advance lastEventSeq: tools and messages still need their poll replay.
    reconcileQueuedMessages(payload.queued_messages, payload.event_sequence);
  } catch (error) {
    if (!current()) return;
    errorMessage.textContent = error.message || "Could not clear the queue. Please try again.";
    errorMessage.hidden = false;
  } finally {
    if (current()) button.disabled = sessionSyncBlocked();
  }
}

async function submitAbort(event) {
  event.preventDefault();
  // Nothing reached the gateway, which has nothing to stop.
  if (takeBackHeldSubmission()) return;
  if (!abortForm || abortForm.dataset.submitting === "true") return;

  promptSubmissionGeneration += 1;
  if (composerState?.dataset.state !== "stopping") {
    setComposerState("stopping", "Stopping current task…");
    showStatus("Stopping current task…", true);
  }
  const submittedForm = abortForm;
  const submittedSession = currentSessionPath();
  submittedForm.dataset.submitting = "true";
  abortEventPoll();
  showSessionSwitching();
  try {
    const response = await fetch(submittedForm.action, { method: "POST", body: new FormData(submittedForm), headers: { "Accept": "application/json" } });
    if (!response.ok) throw new Error("Stop failed");
    const payload = await response.json();
    if (submittedSession === currentSessionPath() && payload.forced && payload.editorText !== undefined) {
      liveAgentRunning = false;
      conversationController.setActivityRunning(false);
      liveBusySince = null;
      if (liveOutput) liveOutput.dataset.composerCompacting = "false";
      liveMessageRenderer.clearActiveActivity();
      liveMessageRenderer.clearLiveAssistantStreaming();
      liveMessageRenderer.resetLiveAssistantTracking();
      liveMessageRenderer.renderQueuedMessages({ steering: [], followUp: [] });
      liveMessageRenderer.removePendingCompactionMessage();
      setComposerState("done", "Done");
      handBackToComposer(payload.editorText);
    }
  } catch (_error) {
    stoppingSessionPaths.delete(submittedSession);
    if (submittedSession === currentSessionPath() && composerState?.dataset.state === "stopping") {
      showCurrentActiveTask();
      showStatus("Stop failed", true);
    }
  } finally {
    delete submittedForm.dataset.submitting;
    hideSessionSwitching();
    scheduleNextEventPoll(0);
    sidebarController.refresh().catch(() => {});
  }
}

// Puts messages that Pi did not run back in the composer, before the draft, with their images. The text waits for the
// images, so that it cannot be sent without them.
async function handBackToComposer(text, images = []) {
  const session = currentSessionPath();
  const files = await Promise.all(images.map(async (image) => {
    // An image that cannot be loaded must not take the text with it.
    try {
      const response = await fetch(image.src);
      if (!response.ok) return null;
      // The gateway's file name means nothing to the user, so the tray numbers it instead.
      return new File([await response.blob()], "", { type: image.mimeType });
    } catch {
      return null;
    }
  }));
  if (!promptTextarea || session !== currentSessionPath()) return;
  if (text) {
    promptTextarea.value = [text, promptTextarea.value].filter((part) => part.trim()).join("\n\n");
    promptTextarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  addImageFiles(files.filter(Boolean), { restore: true });
}

function confirmOrStopRunningTask(event) {
  if (!["running", "bash"].includes(composerState?.dataset.state) && heldSubmission?.view !== sessionViewGeneration) return false;

  event.preventDefault();
  if (event.repeat) return true;

  const now = Date.now();
  if (now <= escapeStopConfirmationExpiresAt) {
    // submitAbort shows that Pi stops, unless it takes back a message that never reached the gateway.
    abortForm.requestSubmit();
    return true;
  }

  escapeStopConfirmationExpiresAt = now + ESCAPE_STOP_CONFIRMATION_WINDOW_MS;
  clearTimeout(escapeStopConfirmationTimer);
  escapeStopConfirmationTimer = setTimeout(updateWaitingForOutputStatus, ESCAPE_STOP_CONFIRMATION_WINDOW_MS + 1);
  updateWaitingForOutputStatus();
  showStatus("Press ESC again to stop current task", true);
  return true;
}

function visibleCommands() {
  return [...(commandList?.querySelectorAll(".command") || [])].filter((command) => !command.hidden);
}

function updateHighlightedCommand() {
  const commands = visibleCommands();
  if (highlightedCommandIndex >= commands.length) highlightedCommandIndex = commands.length - 1;
  if (highlightedCommandIndex < 0) highlightedCommandIndex = 0;
  commandList?.querySelectorAll(".command").forEach((command) => command.classList.remove("is-highlighted"));
  commands[highlightedCommandIndex]?.classList.add("is-highlighted");
}

function resetCommandSelection() {
  highlightedCommandIndex = 0;
  commandList?.querySelectorAll(".command-list h3").forEach((heading) => { heading.hidden = false; });
  commandList?.querySelectorAll(".command").forEach((command) => {
    command.hidden = false;
    command.classList.remove("is-highlighted");
  });
}

function filterCommandsFromPrompt() {
  if (!commandList || !promptTextarea) return;
  const query = promptTextarea.value.startsWith("/") ? promptTextarea.value.slice(1).trim().toLowerCase() : "";
  commandList.querySelectorAll(".command").forEach((command) => {
    command.hidden = query && !command.dataset.commandName.toLowerCase().includes(query);
  });
  // A group's commands follow its heading, which hides when none of them match.
  commandList.querySelectorAll(".command-list h3").forEach((heading) => {
    let next = heading.nextElementSibling;
    while (next?.matches(".command[hidden]")) next = next.nextElementSibling;
    heading.hidden = !next?.matches(".command");
  });
  highlightedCommandIndex = 0;
  updateHighlightedCommand();
}

function selectCommand(command) {
  if (!command || !promptTextarea) return false;
  promptTextarea.value = `/${command.dataset.commandName} `;
  commandList?.classList.remove("is-visible");
  commandList?.removeAttribute("open");
  resetCommandSelection();
  resizePromptTextarea();
  promptTextarea.focus();
  return true;
}

function selectHighlightedCommand() {
  return selectCommand(visibleCommands()[highlightedCommandIndex]);
}

function moveHighlightedCommand(direction) {
  const commands = visibleCommands();
  if (commands.length === 0) return;
  highlightedCommandIndex = (highlightedCommandIndex + direction + commands.length) % commands.length;
  updateHighlightedCommand();
  commands[highlightedCommandIndex]?.scrollIntoView({ block: "nearest" });
}

async function ensureCommandsLoaded() {
  const list = commandList;
  const generation = sessionSwitchGeneration.capture();
  if (!list || list.dataset.loaded === "true") return;
  const url = list.dataset.commandsUrl;
  if (!url || list.dataset.loading === "true") return;

  list.dataset.loading = "true";
  try {
    const response = await scratchPiTurn().then((endTurn) => fetch(url).finally(endTurn));
    if (!response.ok || commandList !== list || !list.isConnected || !sessionSwitchGeneration.current(generation) || list.dataset.commandsUrl !== url) return;
    const html = await response.text();
    if (commandList !== list || !list.isConnected || !sessionSwitchGeneration.current(generation) || list.dataset.commandsUrl !== url) return;
    list.outerHTML = html;
    commandList = document.getElementById("command-list");
    if (commandList) commandList.dataset.commandsUrl = url;
    highlightedCommandIndex = 0;
    if (promptTextarea?.value.startsWith("/")) {
      commandList?.classList.add("is-visible");
      commandList?.setAttribute("open", "");
      filterCommandsFromPrompt();
    }
  } catch (_error) {
  } finally {
    const reloadAfterLoading = list.dataset.reloadAfterLoading === "true";
    delete list.dataset.loading;
    delete list.dataset.reloadAfterLoading;
    if (reloadAfterLoading && commandList && sessionSwitchGeneration.current(generation) && commandList.dataset.commandsUrl === url) {
      commandList.dataset.loaded = "false";
      ensureCommandsLoaded();
    }
  }
}

function refreshCommandsAfterReload() {
  if (!commandList) return;
  commandList.dataset.loaded = "false";
  if (commandList.dataset.loading === "true") {
    commandList.dataset.reloadAfterLoading = "true";
    return;
  }
  ensureCommandsLoaded();
}

function updateCommandListForPrompt() {
  if (!commandList || !promptTextarea) return;

  if (promptTextarea.value.startsWith("/")) {
    commandList.classList.add("is-visible");
    commandList.setAttribute("open", "");
    ensureCommandsLoaded();
    filterCommandsFromPrompt();
  } else {
    commandList.classList.remove("is-visible");
    commandList.removeAttribute("open");
    resetCommandSelection();
  }
}

function recordKeyboardConversationScrollIntent(event) {
  if (editableElement(event.target) || !keyboardScrollKey(event)) return;
  conversationController.recordScrollIntent("keyboard");
}

function bindPageLifetimeControls() {
  document.addEventListener("keydown", blockSessionSwitchingKeyboard, true);
  document.addEventListener("keydown", recordKeyboardConversationScrollIntent);
}

function bindSessionControls() {
  promptTextarea?.addEventListener("keydown", (event) => {
    if (event.isComposing || scratchController.handleComposerKey(event)) return;

    if (promptTextarea.value.startsWith("/") && commandList?.classList.contains("is-visible")) {
      const commands = visibleCommands();
      if (event.key === "ArrowDown" && commands.length > 0) {
        event.preventDefault();
        moveHighlightedCommand(1);
        return;
      }
      if (event.key === "ArrowUp" && commands.length > 0) {
        event.preventDefault();
        moveHighlightedCommand(-1);
        return;
      }
      if (((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) && commands.length > 0) {
        event.preventDefault();
        selectHighlightedCommand();
        if (event.key === "Enter" && automaticComposerFocusEnabled()) {
          keyboardStreamingBehaviorOverride = event.altKey ? "follow_up" : null;
          promptForm.requestSubmit();
        }
        return;
      }
    }

    if (composerAutocompleteController.handleKeydown(event)) return;

    if (event.key === "Tab" && event.shiftKey) {
      if (cycleThinkingShortcut(event)) {
        event.preventDefault();
        cycleThinking().catch(() => {});
      }
      return;
    }
    if (event.key === "Tab" && toggleConversationPromptFocus(event, conversationScroll)) return;

    if (event.key === "Enter" && !event.shiftKey && automaticComposerFocusEnabled()) {
      event.preventDefault();
      keyboardStreamingBehaviorOverride = event.altKey ? "follow_up" : null;
      promptForm.requestSubmit();
    }
  });

  conversationScroll?.addEventListener("keydown", focusOtherSideOfHermesPanel);
  promptForm?.querySelector("[data-voice-call-end]")?.addEventListener("keydown", focusOtherSideOfHermesPanel);

  promptTextarea?.addEventListener("paste", (event) => {
    const items = [...(event.clipboardData?.items || [])];
    const files = items.map((item) => item.kind === "file" ? item.getAsFile() : null).filter(Boolean);
    if (addImageFiles(files)) event.preventDefault();
  });

  promptForm?.addEventListener("dragover", (event) => {
    if ([...(event.dataTransfer?.items || [])].some((item) => item.type.startsWith("image/"))) {
      event.preventDefault();
    }
  });

  promptForm?.addEventListener("drop", (event) => {
    const files = event.dataTransfer?.files || [];
    const hasImage = [...files].some((file) => file.type.startsWith("image/"));
    if (!hasImage) return;

    event.preventDefault();
    addImageFiles(files);
  });

  imageInput?.addEventListener("change", () => {
    addImageFiles(imageInput.files || []);
    imageInput.value = "";
  });

  let touchSendMenuPointerDown = false;
  sendMenuToggle?.addEventListener("click", (event) => {
    const opening = sendMenu?.hidden === true;
    closeSendMenu();
    if (!opening || !sendMenu) return;
    sendMenu.hidden = false;
    sendMenuToggle.setAttribute("aria-expanded", "true");
    if (event.detail === 0) sendMenu.querySelector('[data-streaming-behavior][aria-pressed="true"]')?.focus();
  });
  sendControl?.addEventListener("focusout", (event) => {
    if (touchSendMenuPointerDown) return;
    if (!sendControl.contains(event.relatedTarget)) closeSendMenu(null);
  });
  sendControl?.addEventListener("keydown", () => {
    touchSendMenuPointerDown = false;
  });
  sendMenu?.querySelectorAll("[data-streaming-behavior]").forEach((button) => {
    button.addEventListener("pointerdown", (event) => {
      touchSendMenuPointerDown = event.pointerType === "touch";
    });
    button.addEventListener("pointercancel", () => {
      touchSendMenuPointerDown = false;
    });
    button.addEventListener("click", () => {
      selectStreamingBehavior(button.dataset.streamingBehavior);
      touchSendMenuPointerDown = false;
    });
  });
  promptTextarea?.addEventListener("input", () => {
    resizePromptTextarea();
    persistStoredComposerDraft();
    if (!commandList) return;

    updateCommandListForPrompt();
  });

  if (!extensionUiControlsBound) {
    extensionUiControlsBound = true;
    extensionUiForm?.addEventListener("submit", submitExtensionUiDialog);
    // Like the composer, Enter submits only with a hardware keyboard; touch keyboards need it for new lines.
    extensionUiEditor?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || !automaticComposerFocusEnabled()) return;
      event.preventDefault();
      extensionUiForm.requestSubmit();
    });
    extensionUiModal?.querySelectorAll("[data-extension-ui-cancel]").forEach((button) => button.addEventListener("click", cancelExtensionUiRequest));
  }

  promptForm?.addEventListener("submit", submitPrompt);
  abortForm?.addEventListener("submit", submitAbort);
  document.querySelector("[data-clear-queue]")?.addEventListener("click", clearQueuedMessages);
}

function copyTargetText(button) {
  if (button.dataset.copyTarget === "code-block") {
    const block = button.closest(".message-code-block")?.querySelector("pre");
    return block?.innerText || block?.textContent;
  }

  const body = button.closest(".message")?.querySelector(".message-body");
  if (!body) return "";
  if (body.dataset.plainText) return body.dataset.plainText;

  const clone = body.cloneNode(true);
  clone.querySelectorAll?.(".code-block-copy-button").forEach((copyButton) => copyButton.remove());
  return clone.innerText || clone.textContent;
}

async function copyText(text) {
  if (window.gripiElectron?.copyText) {
    const result = await window.gripiElectron.copyText(text);
    if (result?.ok) return true;
  }

  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_error) {}
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.append(textarea);
  textarea.select();

  try {
    return document.execCommand("copy");
  } finally {
    textarea.remove();
  }
}

function resetSessionViewState() {
  voiceCallController.end();
  sudoPromptController.reset();
  pcApprovalsController.reset();
  workerController.reset();
  pendingFinalAssistantReply = null;
  currentSessionFindController.close({ restoreFocus: false });
  imageViewerController.close();
  liveMessageRenderer.releaseMessageImageObjectURLs(conversationPanel);
  composerAutocompleteController.destroy();
  clearTimeout(extensionUiTimeoutTimer);
  extensionUiTimeoutTimer = null;
  extensionUiRequestQueue = [];
  activeExtensionUiRequest = null;
  closeModal(extensionUiModal);
  resetExtensionUiModal();
  projectSelectController.destroy(conversationPanel);
  conversationController.reset();
  sessionViewGeneration += 1;
  clearTimeout(eventPollTimer);
  sidebarController.pause();
  clearTimeout(eventPollResumeTimer);
  abortEventPoll();
  eventPollTimer = null;
  eventPollResumeTimer = null;
  liveMessageRenderer.resetLiveAssistantTracking();
  liveMessageRenderer.resetLiveCompactionTracking();
  liveAgentRunning = false;
  liveBash = null;
  liveBusySince = null;
  liveErrorText = "";
  resetEventPollBackoff();
  clearTimeout(escapeStopConfirmationTimer);
  escapeStopConfirmationTimer = null;
  escapeStopConfirmationExpiresAt = 0;
  stopWaitingForOutput();
  lastEventSeq = 0;
  lastQueueSeq = 0;
  hideReconnectBanner();
  clearAttachments();
  const modelModal = document.querySelector('[data-modal="model-settings-modal"]');
  if (modelModal) modelModal.hidden = true;
  // Its commands act on the session they were listed for.
  const commandPalette = document.querySelector('[data-modal="command-palette-modal"]');
  if (commandPalette) commandPalette.hidden = true;
  modelSettingsOperationGeneration += 1;
  document.body.classList.toggle("modal-open", piModalIsOpen());
}

function replaceNewSessionModalHtml(html) {
  const currentModal = document.querySelector('[data-modal="new-session-modal"]');
  if (!html || !currentModal) return;

  newSessionFormController.destroy(currentModal);
  currentModal.outerHTML = html;
  newSessionFormController.initialize(document.querySelector('[data-modal="new-session-modal"]'));
}

function replaceForkSessionModalHtml(html) {
  if (!html) return;

  const template = document.createElement("template");
  template.innerHTML = html;
  ["fork-session-modal", "tree-session-modal"].forEach((name) => {
    const currentModal = document.querySelector(`[data-modal="${name}"]`);
    const replacement = template.content.querySelector(`[data-modal="${name}"]`);
    if (currentModal && replacement) currentModal.replaceWith(replacement.cloneNode(true));
  });
}

function showSessionSwitching() {
  conversationController.dismissQuoteSelection();
  document.body.classList.add("session-switching");
}

function hideSessionSwitching() {
  if (sessionNavigationPending) return;

  document.body.classList.remove("session-switching");
}

function conversationScrollSnapshot() {
  if (!conversationScroll) return null;

  const scrollRect = conversationScroll.getBoundingClientRect();
  const anchor = [...conversationScroll.querySelectorAll("[data-message-fingerprint]")]
    .find((message) => message.getBoundingClientRect().bottom > scrollRect.top);
  return {
    top: conversationScroll.scrollTop,
    nearBottom: conversationScroll.scrollHeight - conversationScroll.scrollTop - conversationScroll.clientHeight < 80,
    anchorFingerprint: anchor?.dataset.messageFingerprint || null,
    anchorOffset: anchor ? anchor.getBoundingClientRect().top - scrollRect.top : null
  };
}

function readMainSessionHistory() {
  try {
    const history = JSON.parse(window.sessionStorage.getItem(MAIN_SESSION_HISTORY_KEY) || "{}");
    return {
      current: typeof history.current === "string" ? history.current : "",
      previous: typeof history.previous === "string" ? history.previous : ""
    };
  } catch (_error) {
    return { current: "", previous: "" };
  }
}

function rememberMainSessionSelection(sessionPath) {
  if (!sessionPath || new URLSearchParams(window.location.search).get("session_only") === "1") return;

  const history = readMainSessionHistory();
  if (history.current === sessionPath) return;
  try {
    window.sessionStorage.setItem(MAIN_SESSION_HISTORY_KEY, JSON.stringify({ current: sessionPath, previous: history.current }));
  } catch (_error) {
  }
}

function detachedSessionFallbackUrl(detachedSessionPaths) {
  const url = new URL("/", window.location.origin);
  const previousSessionPath = readMainSessionHistory().previous;
  if (previousSessionPath && !detachedSessionPaths.includes(previousSessionPath)) url.searchParams.set("session", previousSessionPath);
  for (const path of detachedSessionPaths) url.searchParams.append("session_fallback_excluding", path);
  return `${url.pathname}${url.search}`;
}

function detachSession(paths = [currentSessionPath()]) {
  return switchSession(detachedSessionFallbackUrl(paths), { push: true, focus: true });
}

// used marks a switch that the user starts, whose session they use at this computer.
async function switchSession(url, { push = true, focus = true, preserveScroll = false, findQuery = null, used = false } = {}) {
  const leftScrollSnapshot = conversationScrollSnapshot();
  const scrollSnapshot = preserveScroll ? leftScrollSnapshot : null;
  // After Back or Forward the address is already the next session's, so the composer's says which one is shown.
  if (leftScrollSnapshot && promptSessionInput?.value) sessionScrollSnapshots.set(promptSessionInput.value, leftScrollSnapshot);
  persistStoredComposerDraft();
  sidebarController.invalidate({ clearSessionsLimit: true });
  sidebarController.stopPiSearchOutside(url);
  sessionSwitchAbortController?.abort();
  // A press that did not end in a click right away leaves a copy that may be out of date.
  const preload = sessionPreload?.url === url && performance.now() - sessionPreload.startedAt < SESSION_PRELOAD_MAX_AGE_MS ? sessionPreload : null;
  if (!preload) sessionPreload?.abortController.abort();
  sessionPreload = null;
  const abortController = preload?.abortController || new AbortController();
  sessionSwitchAbortController = abortController;
  const switchGeneration = sessionSwitchGeneration.next();
  const refreshRequestVersion = sidebarController.refreshRequestVersion;
  const timeout = setTimeout(() => abortController.abort(), SESSION_SWITCH_TIMEOUT_MS);
  showSessionSwitching();
  clearTimeout(eventPollTimer);
  eventPollTimer = null;
  abortEventPoll();
  try {
    const response = await (preload?.response || fetch(sessionFragmentUrl(url), { headers: { "Accept": "application/json" }, signal: abortController.signal }));
    if (!sessionSwitchGeneration.current(switchGeneration)) return false;
    if (!response.ok) throw new Error("Session fragment failed");

    const payload = await response.json();
    if (!sessionSwitchGeneration.current(switchGeneration)) return false;
    resetSessionViewState();
    // The search and filters are the new address's, such as after Back.
    sidebarController.replace(payload.sidebar_html, { notify: false, preserveSearch: false });
    conversationPanel.outerHTML = payload.conversation_html;
    replaceNewSessionModalHtml(payload.new_session_modal_html);
    replaceForkSessionModalHtml(payload.fork_session_modal_html);
    bindSessionDom();
    bindSessionControls();
    rememberMainSessionSelection(payload.session);
    if (push) history.pushState({ session: payload.session }, payload.title || "", payload.url || url);
    if (typeof baseDocumentTitle !== "undefined") {
      baseDocumentTitle = payload.title ? `${payload.title} · Gripi` : "Gripi";
      extensionDocumentTitle = null;
      renderDocumentTitle();
    } else {
      document.title = payload.title ? `${payload.title} · Gripi` : "Gripi";
    }
    sidebarController.closeMobile();
    const returnSnapshot = sessionScrollSnapshots.get(payload.session);
    // Older messages loaded by scrolling up are not in the opened page, and opened tool blocks are closed again,
    // where the bare offset would land on another message.
    const returnAnchor = returnSnapshot?.anchorFingerprint && conversationScroll?.querySelector(`[data-message-fingerprint="${CSS.escape(returnSnapshot.anchorFingerprint)}"]`);
    initializeSessionView({ focus, scrollSnapshot: scrollSnapshot || (returnAnchor?.getClientRects().length ? returnSnapshot : null), findQuery, used });
    if (refreshRequestVersion !== sidebarController.refreshRequestVersion) sidebarController.scheduleRefresh(0);
    return true;
  } catch (_error) {
    if (!sessionSwitchGeneration.current(switchGeneration)) return false;
    // A gateway that is restarting would answer the navigation with its proxy's error page.
    if (!gatewayUpdateController.overlay.open) {
      sessionNavigationPending = true;
      window.location.href = url;
    } else {
      showReconnectBanner();
      sidebarController.scheduleRefresh(0);
    }
    return false;
  } finally {
    clearTimeout(timeout);
    if (sessionSwitchAbortController === abortController) sessionSwitchAbortController = null;
    if (sessionSwitchGeneration.current(switchGeneration)) hideSessionSwitching();
  }
}

function enterSessionShortcutMode() {
  document.body.classList.add("session-shortcuts-visible");
}

function exitSessionShortcutMode() {
  const wasVisible = sessionShortcutsVisible();
  document.body.classList.remove("session-shortcuts-visible");
  if (wasVisible) sidebarController.scheduleRefresh(0);
}

function currentSessionPath() {
  return promptSessionInput?.value || new URLSearchParams(window.location.search).get("session") || "";
}

async function markCurrentSessionRead(readState = null) {
  if (scratchController.page) return;
  const pending = readState || {
    sessionPath: currentSessionPath(),
    responseCount: liveOutput?.dataset.assistantResponseCount,
    sessionGeneration: liveOutput?.dataset.sessionGeneration
  };
  if (!pending.sessionPath || (!readState && sidebarController.element)) return;
  if (!readState && !hermesPanelController.lookedAt()) {
    markReadAfterVisible = pending.sessionPath;
    return;
  }
  if (!readState) markReadAfterVisible = null;
  if (markReadInFlight) {
    markReadQueued.set(pending.sessionPath, pending);
    return;
  }

  markReadInFlight = true;
  const body = new URLSearchParams({
    session: pending.sessionPath,
    assistant_response_count: pending.responseCount,
    session_generation: pending.sessionGeneration
  });
  try {
    await fetch("/sessions/mark_read", { method: "POST", body });
  } catch (_error) {
  } finally {
    markReadInFlight = false;
    const next = markReadQueued.entries().next().value;
    if (next) {
      markReadQueued.delete(next[0]);
      markCurrentSessionRead(next[1]);
    }
  }
}

function markCurrentSessionReadAfterVisible() {
  const sessionPath = markReadAfterVisible;
  markReadAfterVisible = null;
  if (sessionPath === currentSessionPath()) markCurrentSessionRead();
}

async function openRecentSessionShortcut(shortcut) {
  const link = sidebarController.element?.querySelector(`.recent-session[data-session-shortcut="${shortcut}"]`);
  if (!link) return false;
  if (currentSessionPath() === link.dataset.sessionPath) return true;
  const switched = await switchSession(link.href, { push: true, focus: true, used: true });
  if (switched && currentSessionPath() !== link.dataset.sessionPath) window.location.href = link.href;
  return switched;
}

function sessionShortcutsVisible() {
  return document.body.classList.contains("session-shortcuts-visible");
}

function openNewSessionModal(fork) {
  if (sessionSwitching()) return;
  // The Hermes panel holds no sessions, so a new one is a new conversation, as its new button starts.
  if (hermesPanelController.panelPage) {
    document.querySelector('form[action="/hermes/new"]')?.requestSubmit();
    return;
  }

  const modal = document.querySelector('[data-modal="new-session-modal"]');
  openModal(modal);
  newSessionFormController.open(modal?.querySelector(".new-session-cwd-form"), fork);
}

function piModalIsOpen() {
  return !!document.querySelector("[data-modal]:not([hidden])");
}

function modalIsOpen() {
  return imageViewerController.isOpen || piModalIsOpen();
}

function openModal(modal) {
  if (!modal) return;
  modal.hidden = false;
  // A Ctrl held on into a dialog would otherwise keep the sidebar's numbers, and their digits, on behind it.
  exitSessionShortcutMode();
  clearTimeout(eventPollTimer);
  // An extension dialog is itself a waiting session, so keep the sidebar current behind it.
  if (modal === extensionUiModal) sidebarController.requestRefresh();
  else sidebarController.pause();
  browserAccessController.pause();
  workspaceAccessController.pause();
  abortEventPoll();
  document.body.classList.add("modal-open");
  const defaultFocus = modal.querySelector("[data-modal-default-focus]:not(:disabled)");
  (defaultFocus || modal.querySelector("input, select, textarea, button"))?.focus();
}

function closeModal(modal) {
  if (!modal || modal.dataset.sessionActionPending === "true") return;
  if (modal.dataset.modal === "new-session-modal") newSessionFormController.cancelBrowse(modal.querySelector(".new-session-cwd-form"));
  if (modal.dataset.modal === "environment-modal") environmentController.closeForm();
  modal.hidden = true;
  if (modal.dataset.modal === "model-settings-modal") modelSettingsOperationGeneration += 1;
  document.body.classList.toggle("modal-open", piModalIsOpen());
  if (!piModalIsOpen() && !document.hidden) {
    scheduleNextEventPoll(0);
    sidebarController.scheduleRefresh(0);
    browserAccessController.resume();
    workspaceAccessController.resume();
    focusPromptAfterModalClose(modal);
  }
}

function focusPromptAfterModalClose(modal) {
  if (modal?.dataset.modal === "model-settings-modal") {
    const modelButton = sessionStatusBar?.querySelector('[data-status-key="model"]:not(:disabled)');
    (modelButton || conversationScroll)?.focus({ preventScroll: true });
  } else if (["session-rename-modal", "session-delete-modal"].includes(modal?.dataset.modal)) {
    if (!sessionActionsController.restoreFocus()) syncComposerFocus();
  } else if (["new-session-modal", "command-palette-modal", "environment-modal", "worker-modal"].includes(modal?.dataset.modal)) {
    // The picker of the folder that the scratch session continues in goes back to the scratch session.
    if (scratchController.shown()) scratchController.focusFrame();
    else syncComposerFocus();
  }
}

function normalLeftClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function setForkSessionStatus(modal, text) {
  const list = modal?.querySelector("[data-fork-session-list]");
  if (!list) return;
  list.replaceChildren();
  list.removeAttribute("role");
  const status = document.createElement("p");
  status.className = "picker-status";
  status.dataset.forkSessionStatus = "";
  status.textContent = text;
  list.append(status);
}

function handlePickerListKey(event) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  // offsetParent is null while a list or one of its ancestors is hidden.
  const list = [...document.querySelectorAll("[data-modal]:not([hidden]) [data-picker-list]")].find((candidate) => candidate.offsetParent);
  if (!list) return;
  event.preventDefault();
  const current = [...list.querySelectorAll('[role="option"]')].findIndex((row) => row.getAttribute("aria-selected") === "true");
  movePickerCursor(list, current + (event.key === "ArrowDown" ? 1 : -1));
}

async function loadForkMessages(modal) {
  const list = modal?.querySelector("[data-fork-session-list]");
  const url = list?.dataset.forkMessagesUrl;
  if (!list || !url || list.dataset.loading === "true") return;

  list.dataset.loading = "true";
  setForkSessionStatus(modal, "Loading fork points…");
  try {
    const response = await fetch(url, { headers: { "Accept": "application/json" } });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) throw new Error("fork messages failed");
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    list.replaceChildren();
    if (messages.length === 0) {
      setForkSessionStatus(modal, "No previous user messages are available to fork.");
      return;
    }
    list.setAttribute("role", "listbox");
    messages.forEach((message, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "picker-row fork-session-option";
      button.setAttribute("role", "option");
      button.dataset.forkEntryId = message.entryId || message.entry_id || "";
      const cursor = document.createElement("span");
      cursor.className = "picker-cursor";
      cursor.setAttribute("aria-hidden", "true");
      cursor.textContent = "›";
      const text = document.createElement("span");
      text.className = "fork-session-text";
      text.textContent = message.text || "Untitled prompt";
      const meta = document.createElement("span");
      meta.className = "fork-session-meta";
      meta.textContent = `Message ${index + 1} of ${messages.length}`;
      button.append(cursor, text, meta);
      list.append(button);
    });
    // Like Pi CLI, the cursor starts on the most recent message.
    movePickerCursor(list, messages.length - 1);
  } catch (_error) {
    setForkSessionStatus(modal, "Could not load fork points.");
  } finally {
    delete list.dataset.loading;
  }
}

function addSessionViewFormParams(formData) {
  const project = new URLSearchParams(window.location.search).get("project");
  if (project) formData.set("project", project);
  const sessionSearch = sidebarController.activeSearch();
  if (sessionSearch) formData.set("session_search", sessionSearch);
  const sessionFound = new URLSearchParams(window.location.search).get("session_found");
  if (sessionFound) formData.set("session_found", sessionFound);
  if (new URLSearchParams(window.location.search).get("session_only") === "1") formData.set("session_only", "1");
}

async function switchToBranchedSession(payload, { promptText = null } = {}) {
  const switched = await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
  if (switched && promptText !== null && promptTextarea) {
    promptTextarea.value = promptText;
    resizePromptTextarea();
    syncComposerFocus();
  }
  return switched;
}

function openForkSessionModal() {
  const modal = document.querySelector('[data-modal="fork-session-modal"]');
  openModal(modal);
  loadForkMessages(modal).catch(() => {});
}

function openTreeSessionModal() {
  treeSessionController.open();
}

document.addEventListener("click", (event) => {
  const opener = event.target.closest("[data-modal-open]");
  if (opener) {
    event.preventDefault();
    const modal = document.querySelector(`[data-modal="${opener.dataset.modalOpen}"]`);
    if (opener.dataset.modalOpen === "new-session-modal") {
      openNewSessionModal();
      return;
    }
    if (opener.dataset.modalOpen === "fork-session-modal") {
      openForkSessionModal();
      return;
    }
    if (opener.dataset.modalOpen === "tree-session-modal") {
      openTreeSessionModal();
      return;
    }
    if (opener.dataset.modalOpen === "model-settings-modal") {
      openModelSettingsModal();
      return;
    }
    if (opener.dataset.modalOpen === "environment-modal") {
      environmentController.open();
      return;
    }
    openModal(modal);
    return;
  }

  const forkOption = event.target.closest("[data-fork-entry-id]");
  if (forkOption) {
    event.preventDefault();
    const modal = forkOption.closest("[data-modal]");
    const forkMeta = forkOption.querySelector(".fork-session-meta");
    const originalForkMeta = forkMeta.textContent;
    const formData = new FormData();
    formData.set("session", currentSessionPath());
    formData.set("entry_id", forkOption.dataset.forkEntryId);
    addSessionViewFormParams(formData);
    forkOption.disabled = true;
    forkMeta.textContent = "Forking…";
    showSessionSwitching();
    fetch("/sessions/fork", { method: "POST", body: formData, headers: { "Accept": "application/json" } })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload || payload.cancelled) throw new Error("fork failed");
        closeModal(modal);
        await switchToBranchedSession(payload, { promptText: payload.text || "" });
      })
      .catch(() => {
        forkOption.disabled = false;
        forkMeta.textContent = originalForkMeta;
        if (modal) {
          setForkSessionStatus(modal, "Could not fork this session.");
        } else {
          showStatus("Could not fork this session", true);
        }
      })
      .finally(() => {
        hideSessionSwitching();
      });
    return;
  }

  const continueButton = event.target.closest("[data-continue-in-folder]");
  if (continueButton) {
    event.preventDefault();
    openNewSessionModal({ path: continueButton.dataset.continueInFolder, name: continueButton.dataset.sessionName });
    return;
  }

  // A session whose worktree was deleted moves to the worktree's project, as Move to another folder moves it.
  const projectButton = event.target.closest("[data-continue-in-project]");
  if (projectButton) {
    event.preventDefault();
    const errorOutput = projectButton.closest("[data-session-sync-banner]")?.querySelector("[data-session-sync-error]");
    const formData = new FormData();
    formData.set("cwd", projectButton.dataset.continueInProject);
    formData.set("fork_from", currentSessionPath());
    addSessionViewFormParams(formData);
    projectButton.disabled = true;
    if (errorOutput) errorOutput.hidden = true;
    showSessionSwitching();
    fetch("/sessions/new_at_cwd", { method: "POST", body: formData, headers: { "Accept": "application/json" } })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload) throw new Error(payload?.error || "Could not move the session. Try again.");
        await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
      })
      .catch((error) => {
        projectButton.disabled = false;
        if (errorOutput) {
          errorOutput.textContent = error.message;
          errorOutput.hidden = false;
        }
      })
      .finally(hideSessionSwitching);
    return;
  }

  const takeoverButton = event.target.closest("[data-session-takeover]");
  if (takeoverButton) {
    event.preventDefault();
    clearTimeout(eventPollTimer);
    eventPollTimer = null;
    abortEventPoll();
    const takeoverSession = currentSessionPath();
    const takeoverGeneration = sessionSwitchGeneration.capture();
    const takeoverCurrent = () => takeoverSession === currentSessionPath() && sessionSwitchGeneration.current(takeoverGeneration);
    const originalText = takeoverButton.textContent;
    const banner = takeoverButton.closest("[data-session-sync-banner]");
    const errorOutput = banner?.querySelector("[data-session-sync-error]");
    const formData = new FormData();
    formData.set("session", currentSessionPath());
    takeoverButton.disabled = true;
    takeoverButton.textContent = "Taking over…";
    if (errorOutput) errorOutput.hidden = true;
    fetch("/sessions/takeover", { method: "POST", body: formData, headers: { "Accept": "application/json" } })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!takeoverCurrent()) return;
        if (!response.ok || !payload?.ok) throw new Error(payload?.error || "Could not take over session");
        await refreshCurrentSessionPreservingComposer();
        scheduleNextEventPoll(0);
      })
      .catch((error) => {
        if (!takeoverCurrent()) return;
        scheduleNextEventPoll(0);
        takeoverButton.disabled = false;
        takeoverButton.textContent = originalText;
        if (errorOutput) {
          errorOutput.textContent = error.message;
          errorOutput.hidden = false;
        }
      });
    return;
  }

  const closer = event.target.closest("[data-modal-close]");
  if (closer) {
    event.preventDefault();
    closeModal(closer.closest("[data-modal]"));
    return;
  }

});

document.addEventListener("input", (event) => {
  if (event.target.closest("[data-model-search]") && !modelSettingsPending) renderModelSettingsModels();
});

document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-model-actions] button");
  if (action) return applyModelSettings(action.hasAttribute("data-model-save"));
  const scope = event.target.closest("[data-model-scope-option]");
  if (!scope) return;
  setModelSettingsScope(scope.dataset.modelScopeOption);
  if (automaticComposerFocusEnabled()) document.querySelector("[data-model-search]")?.focus();
});

document.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-notification-toggle]");
  if (!toggle) return;

  event.preventDefault();
  toggleNotifications().catch(() => {
    window.location.href = "/notification-test";
  });
});

document.addEventListener("submit", async (event) => {
  const cloneForm = event.target.closest(".clone-session-form");
  if (!cloneForm) return;

  event.preventDefault();
  if (cloneForm.dataset.submitting === "true") return;
  const submit = cloneForm.querySelector('button[type="submit"]');
  const originalSubmitText = submit?.textContent || "Clone";
  const formData = new FormData(cloneForm);
  addSessionViewFormParams(formData);
  cloneForm.dataset.submitting = "true";
  if (submit) {
    submit.disabled = true;
    submit.textContent = "Cloning…";
  }
  showSessionSwitching();
  try {
    const response = await fetch(cloneForm.action, { method: "POST", body: formData, headers: { "Accept": "application/json" } });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.cancelled) throw new Error("clone failed");
    await switchToBranchedSession(payload);
  } catch (_error) {
    showStatus("Could not clone session", true);
    if (submit) {
      submit.disabled = false;
      submit.textContent = originalSubmitText;
    }
  } finally {
    delete cloneForm.dataset.submitting;
    hideSessionSwitching();
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target.closest(".new-session-cwd-form");
  if (!form) return;

  event.preventDefault();
  if (form.dataset.submitting === "true") return;

  const formData = new FormData(form);
  addSessionViewFormParams(formData);
  const modal = form.closest("[data-modal]");
  form.dataset.submitting = "true";
  newSessionFormController.setStatus(form, "Starting…");
  showSessionSwitching();
  try {
    const response = await fetch(form.action, { method: "POST", body: formData, headers: { "Accept": "application/json" } });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      newSessionFormController.setStatus(form, payload?.error || "Could not start the session. Try again.", true);
      return;
    }
    const payload = await response.json();
    // The scratch session goes on as the new session. Its own window loads that session's page in full, which differs.
    if (form.getAttribute("action") === "/scratch/continue") {
      if (scratchController.page) return window.location.assign(payload.redirect);
      scratchController.handOff();
    }
    closeModal(modal);
    await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
  } catch (_error) {
    newSessionFormController.setStatus(form, "Could not start the session. Try again.", true);
  } finally {
    delete form.dataset.submitting;
    hideSessionSwitching();
  }
});

function focusPromptAfterDesktopServerActivation() {
  syncComposerFocus();
}

// While the scratch overlay shows, the desktop app's menu finds in its session and starts it over, and does nothing else.
window.addEventListener("gripi:new-session-requested", () => {
  if (!scratchController.requestNewSession()) openNewSessionModal();
});
window.addEventListener("gripi:scratch-session-requested", () => scratchController.toggle());
window.addEventListener("gripi:current-session-find-requested", (event) => {
  if (!scratchController.passToFrame(event)) requestCurrentSessionFind();
});
window.addEventListener("gripi:current-session-find-navigation-requested", (event) => {
  if (!scratchController.passToFrame(event)) requestCurrentSessionFindNavigation(event.detail);
});
window.addEventListener("gripi:session-search-requested", () => requestSessionSearch());
// The desktop app's menu, like Ctrl+K, which the menu only gets when the page leaves it unhandled.
window.addEventListener("gripi:command-palette-requested", () => {
  if (!sessionSwitching() && !scratchController.blocksPageShortcuts()) commandPaletteController.toggle();
});
window.addEventListener("gripi:desktop-server-activated", focusPromptAfterDesktopServerActivation);

// What Tab goes through in a dialog: a picker's options only through the one under its cursor.
function modalFocusables(modal) {
  return [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.tabIndex >= 0 && !element.closest("[hidden]"));
}

function handleModalTab(event) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const modal = document.querySelector('dialog[open]') || document.querySelector('[data-modal]:not([hidden])');
  if (!modal) return;
  const focusable = modalFocusables(modal);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!focusable.includes(document.activeElement)) {
    event.preventDefault();
    first.focus();
  } else if ((!event.shiftKey && document.activeElement === last) || (event.shiftKey && document.activeElement === first)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && modalIsOpen() && !event.defaultPrevented) {
    event.preventDefault();
    const openModalElement = document.querySelector("[data-modal]:not([hidden])");
    if (openModalElement === extensionUiModal && activeExtensionUiRequest) {
      cancelExtensionUiRequest();
      return;
    }
    closeModal(openModalElement);
    return;
  }

  // A held key toggles once, and its repeats stay away from the browser's own Ctrl+K.
  if (isCtrlOrMetaShortcut(event, "k") && !event.shiftKey && (event.repeat || scratchController.blocksPageShortcuts() || commandPaletteController.toggle() || hermesPanelController.requestCommandPalette())) {
    event.preventDefault();
    return;
  }
  handleModelSettingsKey(event);
  handlePickerListKey(event);
  handleModalTab(event);
  if (modalIsOpen()) return;

  // Around the scratch overlay, such as while it loads, only Ctrl+N and Ctrl+Shift+N go on.
  if (scratchController.shown() && !isCtrlOrMetaShortcut(event, "n")) return;

  if (handleSessionSearchShortcut(event)) return;
  if (sidebarController.closeSearch(event)) {
    syncComposerFocus();
    return;
  }
  if (handleCurrentSessionFindShortcut(event)) return;
  if (handleCurrentSessionFindNavigationShortcut(event)) return;
  if (event.key === "Escape" && currentSessionFindController.open) {
    event.preventDefault();
    currentSessionFindController.close();
    return;
  }

  if (isCtrlOrMetaShortcut(event, "n") && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat && !scratchController.requestNewSession()) openNewSessionModal();
    return;
  }

  if (isCtrlOrMetaShortcut(event, "n") && event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) scratchController.toggle();
    return;
  }

  if (isCtrlOrMetaShortcut(event, "h") && !event.shiftKey && hermesPanelController.toggleFromShortcut(event.repeat)) {
    event.preventDefault();
    return;
  }

  const voiceAction = event.shiftKey && (isCtrlOrMetaShortcut(event, "h") ? "call" : isCtrlOrMetaShortcut(event, "m") ? "mute" : null);
  if (voiceAction && hermesPanelController.voiceShortcut(voiceAction, event.repeat)) {
    event.preventDefault();
    return;
  }

  if (event.key === "Escape" && sendMenu && !sendMenu.hidden) {
    event.preventDefault();
    closeSendMenu(sendMenuToggle);
    return;
  }

  if (event.key === "Escape" && !event.defaultPrevented && sudoPromptController.shown && sudoPromptController.runAt) {
    sudoPromptController.keydown(event);
    return;
  }
  if (event.key === "Escape" && !event.defaultPrevented && confirmOrStopRunningTask(event)) return;

  if (event.key === "Control") {
    enterSessionShortcutMode();
    return;
  }

  if (!sessionShortcutsVisible()) return;
  if (event.key === "Escape") {
    event.preventDefault();
    exitSessionShortcutMode();
    return;
  }

  if (event.altKey || !event.ctrlKey) return;
  const shortcut = recentSessionShortcutFromEvent(event);
  if (shortcut) {
    event.preventDefault();
    if (event.repeat) return;
    openRecentSessionShortcut(shortcut).catch(() => {});
  }
});

document.addEventListener("keyup", (event) => {
  if (event.key === "Control") exitSessionShortcutMode();
});

window.addEventListener("blur", exitSessionShortcutMode);

document.addEventListener("click", (event) => {
  if (!event.target.closest(".send-control")) closeSendMenu();
  if (!event.target.closest(".session-sidebar")) exitSessionShortcutMode();
});

document.addEventListener("gripi:sidebar-filtered", (event) => {
  replaceNewSessionModalHtml(event.detail.modalHtml);
});

document.addEventListener("gripi:sidebar-replaced", syncSpinners);

document.addEventListener("gripi:sidebar-selected-title", (event) => {
  updateSessionHeaderName(event.detail.title);
});

document.addEventListener("click", (event) => {
  const toggle = event.target.closest(".session-header-title-toggle");
  toggle?.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
});

document.addEventListener("click", (event) => {
  const link = event.target.closest(".session-header-window-action");
  if (!link || !normalLeftClick(event)) return;

  detachSession().catch(() => {});
});

// A press nearly always ends in a click, so the session starts loading that much sooner. A touch may only be starting a scroll, and loading a session marks it read.
document.addEventListener("pointerdown", (event) => {
  const link = event.target.closest(".session-sidebar a.session:not(.selected)");
  if (!link || event.pointerType !== "mouse" || !normalLeftClick(event)) return;

  sessionPreload?.abortController.abort();
  const abortController = new AbortController();
  const response = fetch(sessionFragmentUrl(link.href), { headers: { "Accept": "application/json" }, signal: abortController.signal });
  response.catch(() => {});
  sessionPreload = { url: link.href, startedAt: performance.now(), abortController, response };
});

document.addEventListener("click", async (event) => {
  const link = event.target.closest(".session-sidebar a.session");
  exitSessionShortcutMode();
  if (!link || !normalLeftClick(event)) return;

  event.preventDefault();
  const findQuery = link.dataset.sessionFindQuery || null;
  if (link.classList.contains("selected")) {
    const toggle = link.closest(".session-row")?.querySelector("[data-worker-fold-toggle]");
    if (toggle && !findQuery) return toggle.click();
    sidebarController.closeMobile();
    if (findQuery) currentSessionFindController.show(findQuery).catch(() => {});
    return;
  }

  await switchSession(link.href, { push: true, focus: true, findQuery, used: true });
});

// An agent's link to another session, which the gripi skill tells it how to write, opens the session in place.
document.addEventListener("click", (event) => {
  const answer = event.target.closest(".reply-choices button");
  if (answer && answer.getClientRects().length && canSubmitPrompt()) {
    sendPrompt(answer.textContent, null, { composer: false, keepDraftEditable: true });
    return;
  }
  const link = event.target.closest('.message-body--markdown a[href^="/sessions/"]');
  if (!link || !normalLeftClick(event)) return;

  // The scratch overlay's page opens it in the page around the overlay.
  if (scratchController.framed) scratchController.tellOverlay({ openSession: link.getAttribute("href") });
  else if (new URLSearchParams(window.location.search).get("session_only") === "1") return;
  else openSessionLink(link.getAttribute("href"));
  event.preventDefault();
});

async function openSessionLink(href) {
  // A session that opens while the link's session is looked up, such as from another link or the sidebar, stays open.
  const generation = sessionSwitchGeneration.next();
  let session = null;
  try {
    const response = await fetch(href, { headers: { "Accept": "application/json" } });
    if (response.ok) ({ session } = await response.json());
  } catch (_error) {
  }
  if (!sessionSwitchGeneration.current(generation)) return;
  if (session) await switchSession(sessionUrl(session), { push: true, focus: true, used: true });
  // The gateway's page says why there is no session to open.
  else window.location.href = href;
}

document.addEventListener("submit", async (event) => {
  const form = event.target.closest('form[action="/sessions/new"]');
  if (!form) return;

  event.preventDefault();
  const switchGeneration = sessionSwitchGeneration.capture();
  const viewGeneration = sessionViewGeneration;
  let navigatingAway = false;
  showSessionSwitching();
  try {
    const formData = new FormData(form);
    addSessionViewFormParams(formData);
    const response = await fetch(form.action, { method: "POST", body: formData, headers: { "Accept": "application/json" } });
    if (!sessionSwitchGeneration.current(switchGeneration) || viewGeneration !== sessionViewGeneration) return;
    if (!response.ok) {
      navigatingAway = true;
      form.submit();
      return;
    }

    const payload = await response.json();
    if (!sessionSwitchGeneration.current(switchGeneration) || viewGeneration !== sessionViewGeneration) return;
    await switchSession(payload.redirect || `/?session=${encodeURIComponent(payload.session)}`, { push: true, focus: true });
  } finally {
    if (!navigatingAway && sessionSwitchGeneration.current(switchGeneration) && viewGeneration === sessionViewGeneration) hideSessionSwitching();
  }
});

// Hermes takes seconds to start a conversation, while the one it replaces would stay as if nothing happened.
document.addEventListener("submit", (event) => {
  if (!event.target.matches('form[action="/hermes/new"]')) return;
  if (sessionSwitching()) {
    event.preventDefault();
    return;
  }
  document.querySelector(".session-switch-overlay .session-switch-indicator").lastChild.textContent = " Starting Hermes…";
  showSessionSwitching();
});

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-tool-output-toggle]");
  if (!button) return;

  const collapse = button.closest("[data-tool-output-collapse]");
  const body = collapse?.querySelector("[data-tool-output-body]");
  const fullTemplate = collapse?.querySelector("[data-tool-output-full]");
  const control = collapse?.querySelector("[data-tool-output-collapse-control]");
  if (!collapse || !body || !fullTemplate || !control) return;

  collapse.dataset.expanded = "true";
  collapse.dataset.collapsed = "false";
  button.setAttribute("aria-expanded", "true");
  control.hidden = true;
  body.replaceChildren(...Array.from(fullTemplate.content.cloneNode(true).childNodes));
  activateToolOutputRegion(body, { focus: true });
  body.scrollTop = body.scrollHeight;
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy-target]");
  if (!button) return;

  const text = copyTargetText(button);
  if (!text) return;

  const original = button.textContent;
  try {
    const copied = await copyText(text);
    button.textContent = copied ? "Copied" : "Copy failed";
  } catch (_error) {
    button.textContent = "Copy failed";
  }
  setTimeout(() => { button.textContent = original; }, 1200);
});

document.addEventListener("click", (event) => {
  const command = event.target.closest(".command");
  if (!command || !commandList?.contains(command) || !promptTextarea) return;

  selectCommand(command);
});

function restorePreservedConversationScroll(scrollSnapshot) {
  if (!scrollSnapshot || scrollSnapshot.nearBottom || !conversationScroll) return false;

  const anchor = scrollSnapshot.anchorFingerprint && [...conversationScroll.querySelectorAll("[data-message-fingerprint]")]
    .find((message) => message.dataset.messageFingerprint === scrollSnapshot.anchorFingerprint);
  conversationController.withProgrammaticScroll(() => {
    if (anchor) {
      const scrollTop = conversationScroll.getBoundingClientRect().top;
      conversationScroll.scrollTop += anchor.getBoundingClientRect().top - scrollTop - scrollSnapshot.anchorOffset;
    } else {
      conversationScroll.scrollTop = Math.min(scrollSnapshot.top, Math.max(0, conversationScroll.scrollHeight - conversationScroll.clientHeight));
    }
  });
  conversationController.stopAutoFollow();
  return true;
}

function restoreSessionLiveState({ resetIdleState = false } = {}) {
  liveMessageRenderer.clearActiveActivity();
  const initialComposerState = liveOutput.dataset.composerState;
  const initialComposerStateSince = Number(liveOutput.dataset.composerStateSince || 0);
  const initialComposerCompacting = liveOutput.dataset.composerCompacting === "true";
  liveBusySince = Number(liveOutput.dataset.composerBusySince || 0) || null;
  const initialComposerLabel = initialComposerCompacting ? "Compacting…" : WORKING_LABEL;
  liveAgentRunning = liveOutput.dataset.agentRunning === "true";
  conversationController.setActivityRunning(liveAgentRunning);
  liveMessageRenderer.restorePersistedBashExecutions();
  liveMessageRenderer.restoreCompletedBashExecutions();
  const activeBashEvent = liveMessageRenderer.restoreActiveBash();
  liveBash = activeBashEvent ? {
    id: activeBashEvent.bashId,
    command: activeBashEvent.command,
    excludeFromContext: activeBashEvent.excludeFromContext,
    startedAt: eventTimeMilliseconds(activeBashEvent)
  } : null;
  if (["running", "bash"].includes(initialComposerState)) {
    if (stoppingSessionPaths.has(currentSessionPath())) setComposerState("stopping", "Stopping current task…", { focus: false });
    else if (initialComposerState === "bash") setComposerState("bash", "Shell command running…", { focus: false });
    else setComposerState(initialComposerState, initialComposerLabel, { since: initialComposerStateSince, focus: false });
  } else {
    stoppingSessionPaths.delete(currentSessionPath());
    if (resetIdleState) setComposerState(initialComposerState || "idle", "", { focus: false });
  }
  if (initialComposerCompacting) liveMessageRenderer.appendPendingCompactionMessage(new Date(initialComposerStateSince || Date.now()));
  const activeAssistantEvent = liveOutput.dataset.activeAssistantEvent;
  delete liveOutput.dataset.activeAssistantEvent;
  try {
    const event = JSON.parse(activeAssistantEvent || "null");
    if (event) renderEvent(event);
  } catch (_error) {
  }
  liveMessageRenderer.restoreActiveToolExecutions();
  hydrateExtensionUiState();
  sudoPromptController.update(JSON.parse(liveOutput.dataset.sudoRequests || "[]"));
  pcApprovalsController.update(JSON.parse(liveOutput.dataset.pcApprovals || "[]"));
  workerController.update(JSON.parse(liveOutput.dataset.worker || "null"), JSON.parse(liveOutput.dataset.workerNotices || "[]"));
}

function initializeSessionView({ focus = true, scrollSnapshot = null, findQuery = null, used = false } = {}) {
  const generation = sessionViewGeneration;
  notificationPresenceController.sessionChanged({ used });
  newSessionFormController.initialize();
  ensureNotificationWorker().catch(() => {});
  browserAccessController.resume();
  workspaceAccessController.resume();
  if (liveOutput) {
    lastSessionSyncAt = Date.now();
    enhanceMarkdown(conversationScroll);
    enhanceMessageLinks(conversationScroll);
    resetEventCursor();
    // A new quick session's page asks for its status once its Pi is up.
    if (liveOutput.dataset.scratchPending !== undefined) scratchPiStarted();
    else refreshSessionStatus(generation).catch(() => {});
    restoreSessionLiveState();
    scheduleNextEventPoll(0);
    // Restored now and again once terminal output has its height, so leaving in between keeps the place too.
    const scrollRestored = restorePreservedConversationScroll(scrollSnapshot);
    if (!scrollRestored) conversationController.positionInitialAtBottom();
    const scrollInputAt = conversationController.scrollInputAt;
    const focusedElement = document.activeElement;
    requestAnimationFrame(async () => {
      await liveMessageRenderer.terminalHydration;
      if (generation !== sessionViewGeneration) return;
      loadStoredComposerDraft();
      updatePromptPlaceholder();
      resizePromptTextarea();
      const focusUnchanged = document.activeElement === focusedElement;
      if (focus && focusUnchanged) syncComposerFocus();
      if (!scrollRestored) conversationController.forceInitialBottomFollow();
      // The user's own scroll in between stays, as it does on the way to the bottom.
      else if (conversationController.scrollInputAt === scrollInputAt) restorePreservedConversationScroll(scrollSnapshot);
      if (findQuery && focusUnchanged) currentSessionFindController.show(findQuery).catch(() => {});
    });
  }
  sidebarController.scheduleRefresh();
  gatewayUpdateController.check({ refresh: true }).catch(() => {});
}

window.addEventListener("resize", updatePromptPlaceholder);
window.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }

  const hiddenDuration = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = null;
  if (hiddenDuration > 5000) {
    resumeEventPolling(hiddenDuration);
  } else {
    scheduleNextEventPoll(0);
  }
  if (markReadAfterVisible) markCurrentSessionReadAfterVisible();
  sidebarController.scheduleRefresh();
});
window.addEventListener("pageshow", () => resumeEventPolling());
window.addEventListener("focus", () => {
  // Refreshes without focus left the current session unread.
  sidebarController.scheduleRefresh(0);
  markCurrentSessionRead();
  resumeEventPolling();
});
window.addEventListener("online", () => resumeEventPolling());
window.addEventListener("popstate", () => switchSession(window.location.href, { push: false, focus: true }));

function bootstrapPage() {
  gatewayUpdateController.cleanNavigation();
  webPushController.prepare().catch(() => {});
  webPushController.reconcile().then(updateNotificationToggle).catch(() => {});
  sidebarController.initialize();
  syncSpinners();
  sessionActionsController.initialize();
  hermesPanelController.initialize();
  scratchController.initialize();
  bindPageLifetimeControls();
  bindSessionDom();
  bindSessionControls();
  rememberMainSessionSelection(currentSessionPath());
  notificationPresenceController.start();
  initializeSessionView();
  gatewayUpdateController.resume();
  resourceUsageController.start();
}

bootstrapPage();
