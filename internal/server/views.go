package server

import (
	"cmp"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/sessions"
)

const (
	recentSessionLimit           = 20
	sessionPageSize              = 20
	toolOutputDesktopTailLines   = 18
	toolOutputMobileTailLines    = 12
	toolOutputCollapseCharacters = 500
	toolOutputTailCharacters     = 2000
)

var projectColors = []string{
	"#e6a66f", "#8db9ef", "#c5a0e8", "#ef9aae", "#acd276", "#75c5df",
	"#dfa0d4", "#e0bd65", "#86cb98", "#a5afe9", "#eda18b", "#76cbbf",
}

type sidebarActivity struct {
	Busy, Compacting bool
	Waiting          *sidebarPrompt
}

type sidebarPrompt struct{ Label, Description string }

// sudoNotification is the notification of a pending `gripi sudo` request in one of the user's sessions, of which the
// sidebar notifies when Web Push doesn't, also for a session that it doesn't list.
type sudoNotification struct {
	Tag     string `json:"tag"`
	Session string `json:"session"`
	Title   string `json:"title"`
	Body    string `json:"body"`
}

type sidebarSessionData struct {
	View     *pageView
	Session  *agent.Session
	Shortcut int
	// Worker shows the session under its parent.
	Worker bool
}
type messageData struct {
	View    *pageView
	Message *agent.Message
}
type relationData struct {
	View             *pageView
	Session, Current *agent.Session
}

type liveOutputData struct {
	EventAfter               int64
	ActiveToolEventsJSON     string
	ActiveAssistantEventJSON string
	ActiveToolTimestampsJSON string
	ActiveToolPromptsJSON    string
	ActiveBashJSON           string
	CompletedBashEventsJSON  string
	PersistedBashJSON        string
	QueuedMessagesJSON       string
	ExtensionUIJSON          string
	SudoRequestsJSON         string
	PCApprovalsJSON          string
	WorkerJSON               string
	WorkerNoticesJSON        string
	WorkersAdded             bool
	ComposerState            string
	ComposerStateSince       string
	ComposerBusySince        string
	Compacting               bool
	AgentRunning             bool
}

type pageView struct {
	Request                   *http.Request
	Nonce                     string
	ServerOrigin              string
	InstanceName              string
	Params                    url.Values
	Sessions                  []*agent.Session
	Selected                  *agent.Session
	SidebarSessions           []*agent.Session
	PinnedSessions            []*agent.Session
	SeparateCurrent           *agent.Session
	KnownCWDs                 []string
	NewSessionCWDs            []string
	ProjectActivity           map[string]time.Time
	ProjectMonograms          map[string]string
	SelectedProject           string
	SearchQuery               string
	SessionFound              string // the IDs of the sessions that Pi found for SearchQuery, separated by commas
	SessionParents            map[string]string
	SidebarWorkers            map[string][]*agent.Session
	FoldedWorkers             map[string][]*agent.Session
	Unread                    map[string]bool
	ExternalFollow            map[string]bool
	CompletedReplies          map[string]sessions.Completion
	SudoNotificationsJSON     string
	Pinned                    map[string]bool
	UnreadCount               int
	SessionsLimit             int
	SessionPool               []*agent.Session
	SessionPoolLength         int
	SessionTotal              int
	Window                    agent.Window
	Attachments               map[*agent.Message]sessions.AttachmentMatch
	SessionOnly               bool
	GatewayInstanceID         string
	Home                      string
	BrowserAccessEnabled      bool
	WorkspaceAccessEnabled    bool
	ResourceMonitoringEnabled bool
	SessionGeneration         string
	SessionSyncMode           agent.SyncMode
	SessionSyncRevision       string
	SessionSyncError          string
	SessionSyncBlocked        bool
	SessionSyncGatewayBusy    bool
	WorktreeProjects          map[string]string // deleted worktree to project
	WorktreeProject           string            // the selected session's project, if it can continue there
	HideThinkingBlock         bool
	SidebarMetadataDeferred   bool
	SidebarActivity           map[string]sidebarActivity
	WorkerLocations           map[string]*WorkerLocation
	LiveOutput                liveOutputData
	// HermesEnabled offers the Hermes panel. HermesPanel is the page that the panel shows.
	HermesEnabled bool
	HermesPanel   bool
	HermesWaiting *sidebarPrompt
	// VoiceEnabled offers Hermes sessions a voice conversation.
	VoiceEnabled bool
	// ScratchPage is the page of the user's scratch session, which the scratch overlay shows, and ScratchGone tells that
	// the session has ended. ScratchIncognito tells that Pi keeps it only in memory, and ScratchFresh that it is still
	// empty, when its page lists ScratchRecent, the user's saved scratch sessions, the earliest first, so the latest sits
	// next to the composer.
	ScratchPage      bool
	ScratchGone      bool
	ScratchIncognito bool
	ScratchFresh     bool
	ScratchRecent    []*agent.Session
	// ScratchPending tells that the Pi of the new saved scratch session starts, with the model that its page shows.
	ScratchPending bool
	// ScratchSession is the hash of the scratch session that the user's scratch overlay would show, which pages don't
	// name, and ScratchWorking tells that Pi works in it.
	ScratchSession string
	ScratchWorking bool
	// SessionsWorking tells that Pi works in one of the user's sessions, also in a quick session that the sidebar leaves
	// out, for the desktop app's tab of the server.
	SessionsWorking bool
	// SubSession tells that the selected session is linked under another, so its page leaves notifying to the sidebar,
	// which shows only the replies to the user's own turns as completed.
	SubSession bool
}

// voicePrefix starts the messages of a voice conversation, as VOICE_PREFIX in public/assets/formatting.js.
const voicePrefix = "[Voice input — respond concisely and conversationally, 2-3 sentences max. No code blocks or markdown.] "

func (app *application) preparePage(request *http.Request, includeConversation bool) (*pageView, error) {
	// A managed session may still be registered under its synthetic pending path.
	for _, pending := range app.pendingSessions.Entries() {
		if !app.rpcClients.Active(pending.Path) || (app.ownsSession != nil && !app.ownsSession(request, pending.Path)) {
			continue
		}
		if _, err := app.canonicalRPCSessionPath(request, pending.Path); err != nil &&
			!errors.Is(err, agent.ErrOperationPending) && !errors.Is(err, agent.ErrClientRetiring) &&
			!errors.Is(err, agent.ErrClientStarting) && !errors.Is(err, errSessionNavigating) {
			return nil, err
		}
	}
	params := request.URL.Query()
	selectedPath := params.Get("session")
	selectedOwned := app.ownsSession == nil || app.ownsSession(request, selectedPath)
	if selectedOwned && selectedPath != "" {
		resolved, _, err := app.resolveOwnedPendingPath(request, selectedPath)
		if err != nil {
			return nil, err
		}
		if resolved != selectedPath {
			params.Set("session", resolved)
			request.URL.RawQuery = params.Encode()
		}
	}
	all, metadataDeferred, err := app.sessionListing(request).SessionsDeferringMetadata(func(path string) bool {
		return request.URL.Path == "/sidebar" && app.rpcClients.Busy(path)
	})
	if err != nil {
		return nil, err
	}
	hermesPanel := params.Get("session_only") == "1" && app.agentOf(params.Get("session")) == "hermes"
	// Only the scratch overlay's page shows a scratch session, and once it has ended, that page says so rather than show
	// another session, also of a key that names one.
	scratchPage := params.Get("session_only") == "1" && params.Get("scratch") == "1"
	scratchIncognito := scratchPage && app.ownsScratch(request, params.Get("session"))
	// Pages don't list Hermes's conversations, so the Hermes panel's page adds its own.
	if hermesPanel {
		if session, saved := app.sessionStore.Session(params.Get("session")); saved {
			all = append(all, session)
		}
	}
	projectCWDs, err := app.gatewayState.ProjectCWDs(all)
	if err != nil {
		return nil, err
	}
	if err := app.gatewayState.RememberWorktreeProjects(all); err != nil {
		logInternalError("remember worktree projects", err)
	}
	knownPaths := make(map[string]bool, len(all))
	for _, session := range all {
		knownPaths[session.Path] = true
	}
	// Pages don't list the user's quick sessions, saved or pending, but the desktop app's tab tells that Pi works in them.
	scratchWorking := false
	scratchFolder, _ := app.scratchFolder(request)
	unresolvedPendingCWDs := make(map[string]bool)
	for _, pending := range app.pendingSessions.Entries() {
		if app.rpcClients.Registered(pending.Path) && (app.ownsSession == nil || app.ownsSession(request, pending.Path)) {
			unresolvedPendingCWDs[pending.CWD] = true
			if pending.CWD == scratchFolder && (app.rpcClients.Busy(pending.Path) || app.rpcClients.Compacting(pending.Path)) {
				scratchWorking = true
			}
		}
		if knownPaths[pending.Path] || app.scratch.contains(pending.Path) || app.scratch.inRoot(pending.CWD) {
			continue
		}
		all = append(all, &agent.Session{Path: pending.Path, ID: pending.ID, CWD: pending.CWD, DisplayName: "New session (pending first assistant response)", CreatedAt: pending.CreatedAt, ModifiedAt: pending.CreatedAt, ConversationActivityAt: pending.CreatedAt, Agent: app.agentOf(pending.Path)})
	}
	sort.SliceStable(all, func(left, right int) bool {
		return all[left].ConversationActivityAt.After(all[right].ConversationActivityAt)
	})
	if app.ownsSession != nil {
		ownedPaths := make(map[string]bool)
		if app.ownershipStore != nil {
			var err error
			ownedPaths, err = app.ownershipStore.OwnedPaths(currentWorkspaceID(request))
			if err != nil {
				return nil, err
			}
		}
		owned := all[:0]
		for _, session := range all {
			isOwned := ownedPaths[session.Path]
			if app.ownershipStore == nil {
				isOwned = app.ownsSession(request, session.Path)
			}
			if isOwned {
				owned = append(owned, session)
			}
		}
		all = owned
	}
	app.rememberSessionHashes(all)
	params = request.URL.Query()
	// A page shows Hermes's conversations only in the Hermes panel, the session-only page of one of them, and saved
	// scratch sessions only in the scratch overlay's page.
	var scratchSaved *agent.Session
	var scratchRecent []*agent.Session
	if !commandRequest(request) {
		all = slices.DeleteFunc(all, func(session *agent.Session) bool {
			if app.scratch.inRoot(session.CWD) {
				if scratchPage && session.CWD == scratchFolder && session.Path == params.Get("session") {
					scratchSaved = session
				} else if scratchPage && session.CWD == scratchFolder {
					scratchRecent = append(scratchRecent, session)
				}
				if session.CWD == scratchFolder && (app.rpcClients.Busy(session.Path) || app.rpcClients.Compacting(session.Path)) {
					scratchWorking = true
				}
				return true
			}
			return session.Agent == "hermes" && !(hermesPanel && session.Path == params.Get("session"))
		})
	}
	slices.Reverse(scratchRecent)
	selectedProject := params.Get("project")
	knownProjects := make(map[string]bool)
	for _, session := range all {
		if projectCWDs[session.CWD] {
			knownProjects[session.CWD] = true
		}
	}
	if !knownProjects[selectedProject] {
		selectedProject = ""
	}
	var selected *agent.Session
	if scratchIncognito {
		cwd, _ := app.pendingSessions.CWD(params.Get("session"))
		selected = &agent.Session{Path: params.Get("session"), CWD: cwd, DisplayName: "Quick session", Agent: app.agentOf(params.Get("session"))}
	} else if scratchSaved != nil {
		selected = scratchSaved
	} else if scratchPage && app.savedScratchSession(request, params.Get("session")) {
		// Pi names a saved scratch session after its first message, once it saves it.
		cwd, _ := app.pendingSessions.CWD(params.Get("session"))
		selected = &agent.Session{Path: params.Get("session"), CWD: cwd, Agent: app.agentOf(params.Get("session"))}
	} else if scratchPage {
		selected = &agent.Session{DisplayName: "Quick session"}
	} else if params.Get("no_session") != "1" {
		for _, session := range all {
			if session.Path == params.Get("session") {
				selected = session
				break
			}
		}
		// The Hermes panel shows no other session in place of its conversation.
		if selected == nil && len(all) > 0 && !hermesPanel {
			excluded := params["session_fallback_excluding"]
			for _, session := range all {
				if !slices.Contains(excluded, session.Path) {
					selected = session
					break
				}
			}
		}
	}
	var selectedSync *agent.SyncResult
	externalFollow := make(map[string]bool)
	if app.guard != nil {
		inspected := all
		// The scratch overlay's page inspects its saved scratch session too, which no list holds.
		if scratchSaved != nil {
			inspected = append(slices.Clip(all), scratchSaved)
		}
		for _, session := range inspected {
			includePosition := includeConversation && session == selected
			var state *agent.SyncResult
			// Do not attribute appends while an owned pending client could manage this file.
			if knownPaths[session.Path] && (app.rpcClients.Active(session.Path) || !unresolvedPendingCWDs[session.CWD]) {
				state = app.guard.InspectIfAvailable(request.Context(), session.Path, includePosition)
			}
			known := app.guard.KnownBlocked(session.Path)
			// Uninspected, such as beside a pending session, as a saved scratch session is beside the empty one, the page
			// shows what the guard knows already.
			if includePosition {
				selectedSync = cmp.Or(state, known)
			}
			if known != nil && known.Mode == agent.SyncExternalFollow {
				externalFollow[session.Path] = true
			}
		}
	}
	// Browsers ask with mark_read=0 while their window has no focus.
	markRead := (request.URL.Path != "/sidebar" || params.Get("session") != "") && params.Get("mark_read") != "0"
	// Gripi keeps nothing about a scratch session, such as whether it was read.
	observed := selected
	if scratchPage {
		observed = nil
	}
	unread, pinned, err := app.gatewayState.ReadAndObservePending(all, observed, markRead, externalFollow, unresolvedPendingCWDs)
	if err != nil {
		return nil, err
	}
	links, err := app.gatewayState.SessionParents()
	if err != nil {
		return nil, err
	}
	view := &pageView{Request: request, Nonce: requestNonce(request), ServerOrigin: absoluteRedirectURL(request, "", app.config.TrustProxyHeaders), InstanceName: app.config.InstanceName, Params: params, Sessions: all, Selected: selected, SelectedProject: selectedProject, SearchQuery: strings.TrimSpace(params.Get("session_search")), Unread: unread, Pinned: pinned, SessionOnly: params.Get("session_only") == "1", GatewayInstanceID: app.instanceID, Home: app.config.Home, BrowserAccessEnabled: !app.config.BrowserAuthDisabled, WorkspaceAccessEnabled: app.config.MultiUserMode, ResourceMonitoringEnabled: app.config.ResourceMonitoringEnabled, SidebarMetadataDeferred: metadataDeferred, SidebarActivity: make(map[string]sidebarActivity), HermesEnabled: app.config.HermesPath != "", HermesPanel: hermesPanel, VoiceEnabled: app.voice != nil, ScratchPage: scratchPage, ScratchGone: scratchPage && selected.Path == "", ScratchIncognito: scratchIncognito, ScratchRecent: scratchRecent}
	view.ExternalFollow = externalFollow
	if view.SearchQuery != "" {
		view.SessionFound = params.Get("session_found")
	}
	if notifier := app.completionNotifications; notifier != nil {
		notifier.mu.Lock()
		notifier.pruneClientsLocked()
		notifier.mu.Unlock()
	}
	view.CompletedReplies, err = app.gatewayState.Completions()
	if err != nil {
		return nil, err
	}
	pendingSudo := app.sudoRequests.oldest()
	sudoNotifications := []sudoNotification{}
	listed := make(map[string]bool, len(all))
	for _, session := range all {
		listed[session.Path] = true
		if request, ok := pendingSudo[session.Path]; ok {
			kind, body := request.notification()
			sudoNotifications = append(sudoNotifications, sudoNotification{Tag: notificationTag(kind, request.ID), Session: session.Path, Title: session.DisplayName, Body: agent.NotificationBody(body)})
		}
	}
	view.SudoNotificationsJSON = jsonData(sudoNotifications)
	view.SessionParents = make(map[string]string)
	for path, parent := range links {
		if listed[path] && listed[parent] {
			view.SessionParents[path] = parent
		}
	}
	// The sidebar tells by their activity which sub-sessions are done.
	for _, session := range all {
		activity := sidebarActivity{Busy: app.rpcClients.Busy(session.Path), Compacting: app.rpcClients.Compacting(session.Path)}
		if activity.Busy || activity.Compacting {
			view.SidebarActivity[session.Path] = activity
		}
	}
	if key := app.currentScratchSession(request); key != "" {
		view.ScratchSession = sessions.SessionHash(key)
		view.ScratchWorking = app.rpcClients.Busy(key) || app.rpcClients.Compacting(key)
	}
	view.SessionsWorking = len(view.SidebarActivity) > 0 || view.ScratchWorking || scratchWorking
	view.prepareSidebar()
	renderedSessions := make([]*agent.Session, 0, len(view.PinnedSessions)+len(view.SidebarSessions)+1)
	renderedSessions = append(renderedSessions, view.PinnedSessions...)
	renderedSessions = append(renderedSessions, view.SidebarSessions...)
	if view.SeparateCurrent != nil {
		renderedSessions = append(renderedSessions, view.SeparateCurrent)
	}
	for _, workers := range view.SidebarWorkers {
		renderedSessions = append(renderedSessions, workers...)
	}
	for _, workers := range view.FoldedWorkers {
		renderedSessions = append(renderedSessions, workers...)
	}
	// Only check for prompts on the rows the sidebar renders and the Hermes tab.
	if !view.SessionOnly && !commandRequest(request) && (includeConversation || request.URL.Path == "/sidebar") {
		for _, session := range renderedSessions {
			if prompt := app.sidebarPrompt(session.Path, pendingSudo); prompt != nil {
				activity := view.SidebarActivity[session.Path]
				activity.Waiting = prompt
				view.SidebarActivity[session.Path] = activity
			}
		}
		if key := app.hermes.current(); key != "" {
			view.HermesWaiting = app.sidebarPrompt(key, pendingSudo)
		}
		for _, workers := range view.FoldedWorkers {
			slices.SortStableFunc(workers, func(a, b *agent.Session) int {
				return slices.Index(workerStates, workerState(view, a)) - slices.Index(workerStates, workerState(view, b))
			})
		}
	}
	view.WorkerLocations = make(map[string]*WorkerLocation)
	var missingFolders []string
	for _, session := range renderedSessions {
		if session.Agent == "hermes" {
			continue
		}
		if session.FolderMissing {
			missingFolders = append(missingFolders, session.CWD)
		}
		if app.workers != nil {
			if location, found := app.workers.Location(session.Path); found {
				view.WorkerLocations[session.Path] = &location
			}
		}
	}
	if view.WorktreeProjects, err = app.gatewayState.WorktreeProjects(missingFolders); err != nil {
		logInternalError("read worktree projects", err)
	}
	view.KnownCWDs, view.ProjectActivity = knownCWDs(all, knownProjects)
	view.NewSessionCWDs = app.newSessionCWDs(view)
	if view.ProjectMonograms, err = app.gatewayState.ProjectMonograms(view.NewSessionCWDs); err != nil {
		return nil, err
	}
	if includeConversation && selected != nil {
		view.SubSession = links[selected.Path] != ""
		view.HideThinkingBlock = app.adapter.DisplaySettings(selected.CWD).HideThinkingBlock
		leafID, leafSupplied := "", false
		view.SessionSyncMode = agent.SyncAvailable
		saved := app.sessionStore.Exists(selected.Path)
		if state := selectedSync; state != nil {
			view.SessionSyncMode, view.SessionSyncRevision, view.SessionSyncError = state.Mode, state.Revision, state.Error
			view.SessionSyncBlocked = state.Blocked()
			if state.Mode == agent.SyncManaged {
				leafID, leafSupplied = state.RPCLeafID, true
			} else if state.Blocked() {
				leafID, leafSupplied = state.PersistedLeafID, true
			}
		}
		if selected.FolderMissing {
			view.SessionSyncMode, view.SessionSyncBlocked = agent.SyncFolderMissing, true
			// Hermes's sessions can't move to another folder.
			if selected.Agent != "hermes" {
				view.WorktreeProject = view.WorktreeProjects[selected.CWD]
			}
		}
		view.SessionSyncGatewayBusy = view.SessionSyncBlocked && app.rpcClients.Busy(selected.Path)
		snapshot := app.rpcClients.LiveSnapshot(selected.Path)
		window := agent.Window{}
		var read func() (agent.Window, error)
		if saved {
			read = func() (agent.Window, error) {
				return app.sessionStore.Window(selected.Path, leafID, leafSupplied, nil, nil)
			}
		} else if scratchIncognito {
			read = func() (agent.Window, error) {
				window, err := app.scratchWindow(request.Context(), selected.Path, nil, nil)
				// Without its history, such as when Pi doesn't answer in time, the page shows the live run.
				if err != nil {
					logInternalError("read scratch session history", err)
				}
				return window, nil
			}
		}
		if read != nil {
			// A run that starts or ends during the read would pair its messages with the other run state, so read
			// again until the state holds across a read. An idle agent also must not have had events, which a whole
			// run would leave; a running one has them for every streamed delta. The snapshot stays the earlier one:
			// its event cursor must not skip anything the window lacks.
			for attempt := 1; ; attempt++ {
				var err error
				window, err = read()
				if err != nil {
					return nil, err
				}
				latest := app.rpcClients.LiveSnapshot(selected.Path)
				settled := latest.AgentRunning == snapshot.AgentRunning && (snapshot.AgentRunning || latest.EventSequence == snapshot.EventSequence)
				if settled || attempt == 3 {
					break
				}
				snapshot = latest
			}
		}
		view.Window = window
		if view.ScratchPending = scratchPage && app.reservedScratch(selected.Path); view.ScratchPending {
			model, _ := app.scratch.models.get(app.environmentUser(request))
			view.Window.Status = agent.Status{Provider: model.Provider, ModelID: model.ModelID, ThinkingLevel: model.ThinkingLevel}
		}
		view.ScratchFresh = scratchPage && selected.Path != "" && len(window.Messages) == 0 && !snapshot.AgentRunning
		view.Attachments = make(map[*agent.Message]sessions.AttachmentMatch)
		if saved {
			view.Attachments = (sessions.AttachmentStore{Root: app.config.AttachmentsRoot, Keys: app.sessionStore}).Match(selected.Path, window.Messages)
		}
		view.SessionGeneration = app.sessionStore.Generation(selected.Path)
		activeToolIDs := make([]string, 0, len(snapshot.ActiveTools))
		for _, tool := range snapshot.ActiveTools {
			if tool.ID != "" {
				activeToolIDs = append(activeToolIDs, tool.ID)
			}
		}
		toolContext := map[string]agent.ToolCallContext(nil)
		if saved {
			toolContext = app.sessionStore.SubagentToolCallContext(selected.Path, window.TreeLeafID, activeToolIDs)
		}
		view.LiveOutput = liveOutputFrom(snapshot, window.Messages, app.config.Home, toolContext)
		view.LiveOutput.SudoRequestsJSON = jsonData(app.sudoRequests.of(selected.Path))
		view.LiveOutput.PCApprovalsJSON = jsonData(app.pcLinks.approvals(selected.Path))
		location, notices := app.sessionWorker(selected.Path)
		view.LiveOutput.WorkerJSON, view.LiveOutput.WorkerNoticesJSON = jsonData(location), jsonData(notices)
		if app.workers != nil {
			// The page works without moving the session.
			workers, err := app.workers.List()
			if err != nil {
				logInternalError("list the workers", err)
			}
			view.LiveOutput.WorkersAdded = len(workers) > 0
		}
	}
	return view, nil
}

func liveOutputFrom(snapshot agent.LiveSnapshot, messages []*agent.Message, home string, toolContext map[string]agent.ToolCallContext) liveOutputData {
	persistedToolResults := map[string]bool{}
	for _, message := range messages {
		if (message.Role == "toolResult" || message.ToolResultPersisted) && message.ToolCallID != "" {
			persistedToolResults[message.ToolCallID] = true
		}
	}
	for id, details := range toolContext {
		if details.ResultPersisted {
			persistedToolResults[id] = true
		}
	}
	activeTools := make([]json.RawMessage, 0, len(snapshot.ActiveTools))
	for _, tool := range snapshot.ActiveTools {
		if !persistedToolResults[tool.ID] {
			activeTools = append(activeTools, tool.Data)
		}
	}
	extensionUI := any(snapshot.ExtensionUI)
	if snapshot.ExtensionUI == nil {
		extensionUI = map[string]any{"pending_dialogs": []map[string]any{}, "statuses": []map[string]any{}, "widgets": []map[string]any{}, "title": nil}
	}
	toolTimestamps, toolPrompts := map[string]time.Time{}, map[string]string{}
	for id, details := range toolContext {
		if !details.Timestamp.IsZero() {
			toolTimestamps[id] = details.Timestamp
		}
		if details.Prompt != "" {
			toolPrompts[id] = details.Prompt
		}
	}
	activeBash := any(nil)
	persistedBash := []string{}
	if shell := snapshot.ActiveShell; shell != nil {
		if activeShellPersisted(*shell, messages, home) {
			persistedBash = append(persistedBash, shell.ID)
		} else {
			activeBash = map[string]any{"bash_id": shell.ID, "command": shell.Command, "exclude_from_context": shell.ExcludeFromContext, "started_at": shell.StartedAt, "output": shell.Output}
		}
	}
	completedBash := make([]json.RawMessage, 0, len(snapshot.CompletedShells))
	for _, shell := range snapshot.CompletedShells {
		if completedShellPersisted(shell, messages, home) {
			persistedBash = append(persistedBash, shell.ID)
		} else {
			completedBash = append(completedBash, shell.Data)
		}
	}
	agentBusy := snapshot.AgentRunning || snapshot.Compacting
	composerState := "idle"
	if agentBusy {
		composerState = "running"
	} else if activeBash != nil {
		composerState = "bash"
	}
	agentBusySince := snapshot.AgentBusySince
	if agentBusySince == nil && activeBash == nil {
		agentBusySince = snapshot.BusySince
	}
	stateSince := agentBusySince
	if snapshot.CompactingSince != nil {
		stateSince = snapshot.CompactingSince
	}
	return liveOutputData{
		EventAfter:               snapshot.EventSequence,
		ActiveAssistantEventJSON: jsonData(snapshot.ActiveAssistant),
		ActiveToolEventsJSON:     jsonData(activeTools), ActiveToolTimestampsJSON: jsonData(toolTimestamps), ActiveToolPromptsJSON: jsonData(toolPrompts),
		ActiveBashJSON: jsonData(activeBash), CompletedBashEventsJSON: jsonData(completedBash), PersistedBashJSON: jsonData(persistedBash),
		QueuedMessagesJSON: jsonData(queuedMessages(snapshot.Queue)), ExtensionUIJSON: jsonData(extensionUI), ComposerState: composerState,
		ComposerStateSince: millisecondsString(stateSince), ComposerBusySince: millisecondsString(agentBusySince),
		Compacting: snapshot.Compacting, AgentRunning: snapshot.AgentRunning,
	}
}

// queuedMessages is the queue as the browser reads it.
func queuedMessages(queue agent.Queue) map[string][]string {
	return map[string][]string{"steering": append([]string{}, queue.Steering...), "followUp": append([]string{}, queue.FollowUp...)}
}

func activeShellPersisted(shell agent.Shell, messages []*agent.Message, home string) bool {
	if shell.StartedAt.IsZero() {
		return false
	}
	summary := "$ " + agent.DisplayHomePath(shell.Command, home)
	for index := len(messages) - 1; index >= 0; index-- {
		message := messages[index]
		if message.Role == "bashExecution" && message.Summary == summary && !message.Timestamp.IsZero() && !message.Timestamp.Before(shell.StartedAt) {
			return true
		}
	}
	return false
}

func completedShellPersisted(shell agent.CompletedShell, messages []*agent.Message, home string) bool {
	if !shell.Ended {
		return false
	}
	summary := "$ " + agent.DisplayHomePath(shell.Command, home)
	for _, message := range messages {
		if message.Role != "bashExecution" || message.Summary != summary || message.Text != shell.Output || message.BashCancelled != shell.Cancelled || message.BashTruncated != shell.Truncated || message.BashExcludedFromContext != shell.ExcludeFromContext || message.BashRecordedAt.IsZero() || message.BashRecordedAt.UnixMilli() < shell.StartedAt.UnixMilli() {
			continue
		}
		if (message.BashExitCode == nil) != (shell.ExitCode == nil) {
			continue
		}
		if shell.ExitCode != nil && *message.BashExitCode != *shell.ExitCode {
			continue
		}
		return true
	}
	return false
}

func jsonData(value any) string { encoded, _ := json.Marshal(value); return string(encoded) }
func millisecondsString(value *time.Time) string {
	if value == nil {
		return ""
	}
	return strconv.FormatInt(value.UnixMilli(), 10)
}

func (app *application) rememberSessionHashes(all []*agent.Session) {
	values := make(map[string]bool, len(all))
	for _, session := range all {
		aliases := app.sessionStore.Aliases(session.Path)
		if len(aliases) == 0 {
			aliases = []string{session.Path}
		}
		for _, path := range aliases {
			values[sessions.SessionHash(path)] = true
		}
	}
	app.sessionHashesMu.Lock()
	app.knownSessionHashes = values
	app.sessionHashesAt = time.Now()
	app.sessionHashesMu.Unlock()
}

func (view *pageView) prepareSidebar() {
	// Links nest one level deep, so a session linked under itself or in a loop stays at the top.
	nestedUnder := make(map[string]string)
	for path, parent := range view.SessionParents {
		if view.SessionParents[parent] == "" {
			nestedUnder[path] = parent
		}
	}
	for _, session := range view.Sessions {
		if view.Unread[session.Path] && (view.Selected == nil || view.Selected.Path != session.Path) {
			view.UnreadCount++
		}
	}
	for _, session := range view.Sessions {
		if view.Pinned[session.Path] {
			view.PinnedSessions = append(view.PinnedSessions, session)
		}
	}
	var pool []*agent.Session
	query := strings.ToLower(view.SearchQuery)
	// The sessions that Pi found are listed with those that match the text.
	found := make(map[string]bool)
	ids := strings.FieldsFunc(view.SessionFound, func(r rune) bool { return r == ',' })
	for _, id := range ids[:min(len(ids), piSearchResults)] {
		found[id] = true
	}
	for _, session := range view.Sessions {
		// A linked session shows under its parent instead.
		if view.Pinned[session.Path] || nestedUnder[session.Path] != "" {
			continue
		}
		view.SessionTotal++
		if view.SelectedProject != "" && session.CWD != view.SelectedProject {
			continue
		}
		if query != "" && !found[session.ID] && !strings.Contains(strings.ToLower(strings.Join([]string{session.DisplayName, session.CWD, filepath.Base(session.CWD), session.FirstUserMessage}, "\n")), query) {
			continue
		}
		pool = append(pool, session)
	}
	limit, _ := strconv.Atoi(view.Params.Get("sidebar_sessions_limit"))
	if limit < recentSessionLimit {
		limit = recentSessionLimit
	}
	if view.Params.Get("show_all_sessions") == "1" {
		limit = len(pool)
	}
	view.SessionsLimit, view.SessionPool, view.SessionPoolLength = limit, pool, len(pool)
	// Unread sessions past the limit show too, in their place, so none waits out of sight.
	for index, session := range pool {
		if index < limit || view.Unread[session.Path] {
			view.SidebarSessions = append(view.SidebarSessions, session)
		}
	}
	parents := make(map[string]bool)
	for _, session := range append(slices.Clone(view.PinnedSessions), view.SidebarSessions...) {
		parents[session.Path] = true
	}
	// The open sub-session shows under its parent and stays out of the tally.
	view.SidebarWorkers = make(map[string][]*agent.Session)
	view.FoldedWorkers = make(map[string][]*agent.Session)
	for _, session := range view.Sessions {
		parent := nestedUnder[session.Path]
		if !parents[parent] || view.Pinned[session.Path] {
			continue
		}
		if view.Selected != nil && view.Selected.Path == session.Path {
			view.SidebarWorkers[parent] = append(view.SidebarWorkers[parent], session)
		} else {
			view.FoldedWorkers[parent] = append(view.FoldedWorkers[parent], session)
		}
	}
	if view.Selected != nil && !view.Pinned[view.Selected.Path] {
		selected := func(session *agent.Session) bool { return session.Path == view.Selected.Path }
		if !slices.ContainsFunc(view.SidebarSessions, selected) && !slices.ContainsFunc(view.SidebarWorkers[nestedUnder[view.Selected.Path]], selected) {
			view.SeparateCurrent = view.Selected
		}
	}
}

func (app *application) sidebarPrompt(path string, pendingSudo map[string]sudoRequestView) *sidebarPrompt {
	if _, ok := pendingSudo[path]; ok {
		return &sidebarPrompt{"sudo", "Waiting for sudo approval"}
	}
	for _, approval := range app.pcLinks.approvals(path) {
		if approval.ExpiresAt.After(time.Now()) {
			return &sidebarPrompt{"pc", "Waiting for approval on your computer"}
		}
	}
	responder, ok := app.rpcClients.Client(path).(agent.Responder)
	if !ok || !responder.HasPendingRequests() {
		return nil
	}
	if app.agentOf(path) == "hermes" {
		return &sidebarPrompt{"approve", "Waiting for permission"}
	}
	return &sidebarPrompt{"input", "Waiting for input"}
}

var workerStates = []string{"waiting", "running", "unread", "done"}

func workerSummary(view *pageView, workers []*agent.Session) string {
	counts := make(map[string]int)
	for _, worker := range workers {
		counts[workerState(view, worker)]++
	}
	var parts []string
	for _, state := range workerStates {
		if counts[state] > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", counts[state], state))
		}
	}
	return "Sub-sessions: " + strings.Join(parts, " · ")
}

func workerState(view *pageView, session *agent.Session) string {
	activity := view.SidebarActivity[session.Path]
	if activity.Waiting != nil {
		return "waiting"
	}
	if activity.Busy || activity.Compacting {
		return "running"
	}
	if view.Unread[session.Path] {
		return "unread"
	}
	return "done"
}

func knownCWDs(all []*agent.Session, projects map[string]bool) ([]string, map[string]time.Time) {
	latest := make(map[string]time.Time)
	for _, session := range all {
		if projects[session.CWD] && session.ConversationActivityAt.After(latest[session.CWD]) {
			latest[session.CWD] = session.ConversationActivityAt
		}
	}
	result := make([]string, 0, len(latest))
	for cwd := range latest {
		result = append(result, cwd)
	}
	sort.Slice(result, func(i, j int) bool {
		if !latest[result[i]].Equal(latest[result[j]]) {
			return latest[result[i]].After(latest[result[j]])
		}
		return strings.ToLower(filepath.Base(result[i])) < strings.ToLower(filepath.Base(result[j]))
	})
	return result, latest
}

func (app *application) newSessionCWDs(view *pageView) []string {
	var values []string
	for _, cwd := range view.KnownCWDs {
		if stat, err := os.Stat(cwd); err == nil && stat.IsDir() {
			values = append(values, cwd)
		}
	}
	file, err := os.Open(app.config.SessionCwdsPath)
	if err == nil {
		defer file.Close()
		data, _ := io.ReadAll(io.LimitReader(file, 1<<20))
		for _, line := range strings.Split(string(data), "\n") {
			line, _, _ = strings.Cut(line, " #")
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			if line == "~" || strings.HasPrefix(line, "~/") {
				line = filepath.Join(app.config.Home, strings.TrimPrefix(strings.TrimPrefix(line, "~/"), "~"))
			}
			if path, err := filepath.EvalSymlinks(line); err == nil {
				if stat, err := os.Stat(path); err == nil && stat.IsDir() {
					values = append(values, path)
				}
			}
		}
	}
	seen := make(map[string]bool)
	unique := values[:0]
	for _, value := range values {
		if !seen[value] {
			seen[value] = true
			unique = append(unique, value)
		}
	}
	preferred := view.SelectedProject
	if preferred == "" && view.Selected != nil {
		preferred = view.Selected.CWD
	}
	if preferred != "" && slices.Contains(unique, preferred) {
		result := []string{preferred}
		for _, value := range unique {
			if value != preferred {
				result = append(result, value)
			}
		}
		return result
	}
	return unique
}

func templateFunctions(markdownRenderer interface{ Render(string) string }) template.FuncMap {
	return template.FuncMap{
		"add": func(a, b int) int { return a + b }, "sub": func(a, b int) int { return a - b }, "min": func(a, b int) int {
			if a < b {
				return a
			}
			return b
		},
		"base": filepath.Base, "urlquery": url.QueryEscape,
		"projectColor": projectColor, "projectMonogram": projectMonogram, "relativeTime": relativeTime, "compactRelativeTime": compactRelativeTime, "activityDay": activityDay, "formatTime": func(value time.Time) string {
			if value.IsZero() {
				return "unknown"
			}
			return value.Local().Format("2006-01-02 15:04")
		},
		"sessionURL": sessionURL, "sessionHash": sessions.SessionHash, "sessionClasses": sessionClasses, "unreadLabel": unreadLabel,
		"sessionData": func(view *pageView, session *agent.Session, shortcut int) sidebarSessionData {
			return sidebarSessionData{View: view, Session: session, Shortcut: shortcut}
		},
		"workerData": func(view *pageView, session *agent.Session) sidebarSessionData {
			return sidebarSessionData{View: view, Session: session, Worker: true}
		},
		"sessionParent": sessionParent, "sessionChildren": sessionChildren, "sessionRoot": sessionRoot,
		"workerState": workerState, "workerSummary": workerSummary,
		"relationData": func(view *pageView, session, current *agent.Session) relationData {
			return relationData{view, session, current}
		},
		"messageData":    func(view *pageView, message *agent.Message) messageData { return messageData{view, message} },
		"sidebarLoadURL": sidebarLoadURL, "filtersClearURL": filtersClearURL, "agentLabel": agentLabel, "hermesGlyph": hermesGlyph, "scratchGlyph": scratchGlyph, "incognitoGlyph": incognitoGlyph, "serverIcon": serverIcon,
		"messageClass": messageClass, "messageRoleLabel": messageRoleLabel, "messageFingerprint": messageFingerprint, "messageTime": func(value time.Time) string { return messageTimeLabel(value, time.Now()) },
		"messageBody": func(message *agent.Message) template.HTML {
			if (message.Role == "assistant" || message.Role == "custom" || message.Thinking) && !message.Compact {
				return template.HTML(markdownRenderer.Render(message.Text))
			}
			if spokenMessage(message) {
				return template.HTML(template.HTMLEscapeString(strings.TrimPrefix(message.Text, voicePrefix)))
			}
			return template.HTML(template.HTMLEscapeString(message.Text))
		},
		"spokenMessage": spokenMessage, "spokenBars": func(message *agent.Message) string { return spokenBars(strings.TrimPrefix(message.Text, voicePrefix)) },
		"compactBody": compactBody, "compactTail": compactTail, "toolSummary": func(value string) template.HTML { return template.HTML(value) },
		"imageSource": imageSource,
		"statusItems": statusItems, "bashStatusItems": bashStatusItems, "attachmentLabel": attachmentLabel,
		"visibleImages": visibleImages, "attachmentCount": attachmentCount, "collapsible": collapsible, "toolOutputHiddenLabel": toolOutputHiddenLabel,
		"terminalOutput": terminalOutput, "terminalSource": terminalSource, "terminalTruncated": func(message *agent.Message) bool { return len(message.Text) > 262144 },
		"conversationSearch": conversationSearch, "tildePath": tildePath,
	}
}

func projectColor(cwd string) string {
	digest := sha256.Sum256([]byte(filepath.Base(cwd)))
	return projectColors[int(digest[0])%len(projectColors)]
}

// Directories outside the project list have no stored letters, so theirs may repeat.
func projectMonogram(view *pageView, cwd string) string {
	if monogram, ok := view.ProjectMonograms[cwd]; ok {
		return monogram
	}
	return sessions.ProjectMonogram(cwd)
}
func relativeTime(value time.Time) string {
	if value.IsZero() {
		return "unknown"
	}
	now := time.Now()
	seconds := int(now.Sub(value).Seconds())
	if seconds < 60 {
		return "just now"
	}
	local, today := value.Local(), now.Local()
	if local.YearDay() == today.YearDay() && local.Year() == today.Year() {
		if seconds < 3600 {
			return fmt.Sprintf("%d minute%s ago", seconds/60, plural(seconds/60))
		}
		return fmt.Sprintf("%d hour%s ago", seconds/3600, plural(seconds/3600))
	}
	yesterday := today.AddDate(0, 0, -1)
	if local.YearDay() == yesterday.YearDay() && local.Year() == yesterday.Year() {
		return "yesterday"
	}
	return local.Format("2006-01-02")
}
func activityDay(value time.Time) string {
	local, today := value.Local(), time.Now().Local()
	yesterday := today.AddDate(0, 0, -1)
	switch {
	case local.YearDay() == today.YearDay() && local.Year() == today.Year():
		return "Today"
	case local.YearDay() == yesterday.YearDay() && local.Year() == yesterday.Year():
		return "Yesterday"
	default:
		return "Earlier"
	}
}

// messageTimeLabel matches messageTimeLabel in public/assets/formatting.js.
func messageTimeLabel(value, now time.Time) string {
	local := value.In(now.Location())
	switch {
	case local.Year() != now.Year():
		return local.Format("Jan 2 2006 15:04")
	case local.YearDay() != now.YearDay():
		return local.Format("Jan 2 15:04")
	default:
		return local.Format("15:04")
	}
}
func compactRelativeTime(value time.Time) string {
	if value.IsZero() {
		return "—"
	}
	age := time.Since(value)
	switch {
	case age < time.Minute:
		return "now"
	case age < time.Hour:
		return fmt.Sprintf("%dm", int(age/time.Minute))
	case age < 24*time.Hour:
		return fmt.Sprintf("%dh", int(age/time.Hour))
	default:
		return fmt.Sprintf("%dd", int(age/(24*time.Hour)))
	}
}

func plural(value int) string {
	if value == 1 {
		return ""
	}
	return "s"
}
func sessionURL(view *pageView, session *agent.Session) string {
	values := url.Values{"session": {session.Path}}
	if view.SessionOnly {
		values.Set("session_only", "1")
	} else {
		if view.SelectedProject != "" {
			values.Set("project", view.SelectedProject)
		}
		setSearch(values, view)
		if retained := retainedSessionsLimit(view, session); retained != "" {
			values.Set("sidebar_sessions_limit", retained)
		}
	}
	return "/?" + values.Encode()
}
func sessionParent(view *pageView, session *agent.Session) *agent.Session {
	if session == nil || session.ParentSessionPath == "" {
		return nil
	}
	for _, candidate := range view.Sessions {
		if candidate.Path == session.ParentSessionPath {
			return candidate
		}
	}
	return nil
}
func sessionChildren(view *pageView, session *agent.Session) []*agent.Session {
	if session == nil {
		return nil
	}
	var result []*agent.Session
	for _, candidate := range view.Sessions {
		if candidate.ParentSessionPath != "" && candidate.ParentSessionPath == session.Path {
			result = append(result, candidate)
		}
	}
	sort.SliceStable(result, func(i, j int) bool { return result[i].ModifiedAt.After(result[j].ModifiedAt) })
	return result
}
func sessionRoot(view *pageView, session *agent.Session) *agent.Session {
	seen := make(map[string]bool)
	current := session
	for current != nil && !seen[current.Path] {
		seen[current.Path] = true
		parent := sessionParent(view, current)
		if parent == nil {
			return current
		}
		current = parent
	}
	return current
}
func sidebarLoadURL(view *pageView) string {
	values := url.Values{}
	if view.Selected != nil {
		values.Set("session", view.Selected.Path)
	}
	if view.SelectedProject != "" {
		values.Set("project", view.SelectedProject)
	}
	setSearch(values, view)
	values.Set("sidebar_sessions_limit", strconv.Itoa(min(view.SessionsLimit+sessionPageSize, view.SessionPoolLength)))
	return "/?" + values.Encode()
}

// setSearch keeps the search's text and the sessions that Pi found for it.
func setSearch(values url.Values, view *pageView) {
	if view.SearchQuery != "" {
		values.Set("session_search", view.SearchQuery)
	}
	if view.SessionFound != "" {
		values.Set("session_found", view.SessionFound)
	}
}

func filtersClearURL(view *pageView) string {
	values := url.Values{}
	if view.Selected != nil {
		values.Set("session", view.Selected.Path)
	}
	return "/?" + values.Encode()
}
func retainedSessionsLimit(view *pageView, session *agent.Session) string {
	if view.SessionsLimit <= recentSessionLimit || session == nil {
		return ""
	}
	for index, candidate := range view.SessionPool {
		if candidate.Path == session.Path && index >= recentSessionLimit {
			return strconv.Itoa(view.SessionsLimit)
		}
	}
	return ""
}
func sessionClasses(view *pageView, session *agent.Session) string {
	values := []string{"session", "recent-session"}
	if view.Selected != nil && view.Selected.Path == session.Path {
		values = append(values, "selected")
	}
	if view.Unread[session.Path] && (view.Selected == nil || view.Selected.Path != session.Path) {
		values = append(values, "unread")
	}
	if view.SidebarActivity[session.Path].Compacting {
		values = append(values, "compacting")
	}
	return strings.Join(values, " ")
}
func unreadLabel(count int) string {
	if count > 99 {
		return "99+"
	}
	return strconv.Itoa(count)
}
func conversationSearch(view *pageView, session *agent.Session) string {
	if len(view.SearchQuery) >= 3 && strings.Contains(strings.ToLower(session.FirstUserMessage), strings.ToLower(view.SearchQuery)) {
		return view.SearchQuery
	}
	return ""
}
func tildePath(home, path string) string {
	if rest, ok := strings.CutPrefix(path, home); ok && home != "" && (rest == "" || strings.HasPrefix(rest, string(filepath.Separator))) {
		return "~" + rest
	}
	return path
}

func messageRoleKey(role string) string {
	switch role {
	case "assistant":
		return "assistant"
	case "user":
		return "user"
	case "tool", "toolResult", "bashExecution":
		return "tool"
	case "error":
		return "error"
	default:
		return "status"
	}
}

// messageClass names the classes of a message. A tool call without a result is pending while the run that made it goes
// on; once that run has ended without one, such as when Pi or the worker that ran it was lost, nobody knows how the
// call went, which the live renderer shows the same way when the run settles.
func messageClass(message *agent.Message, running bool) string {
	values := []string{"message", "message--" + messageRoleKey(message.Role)}
	if message.Compact {
		values = append(values, "message--compact")
	}
	if message.Compaction {
		values = append(values, "message--compaction")
	}
	if message.Role == "bashExecution" {
		values = append(values, "message--bash-execution")
	}
	if message.BashExcludedFromContext {
		values = append(values, "message--bash-excluded")
	}
	if message.BashCancelled {
		values = append(values, "message--bash-cancelled")
	}
	if message.BashTruncated {
		values = append(values, "message--bash-truncated")
	}
	if message.Thinking {
		values = append(values, "message--thinking")
	}
	if message.Compact && message.Role == "assistant" && message.ToolName != "" {
		values = append(values, "message--tool-call")
	}
	if message.ToolTranscript {
		values = append(values, "message--tool-transcript")
	}
	if message.Error {
		values = append(values, "message--tool-error")
	}
	if message.ToolPending && running {
		values = append(values, "message--tool-pending")
	} else if message.ToolPending || message.ToolUnknown {
		values = append(values, "message--tool-unknown")
	}
	if message.Omitted {
		values = append(values, "message--omitted")
	}
	return strings.Join(values, " ")
}
func messageRoleLabel(message *agent.Message) string {
	if message.Compact && message.Role == "assistant" && message.ToolName != "" {
		return "tool"
	}
	if message.Role == "custom" && message.CustomType != "" {
		return "[" + message.CustomType + "]"
	}
	switch message.Role {
	case "assistant":
		return "pi"
	case "toolResult":
		return "tool result"
	case "bashExecution":
		return "shell"
	case "":
		return "status"
	default:
		return message.Role
	}
}
func messageFingerprint(message *agent.Message) string {
	if message.Timestamp.IsZero() {
		return ""
	}
	text := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(message.Text, "\r\n", "\n"), "\r", "\n"))
	hash := uint32(5381)
	for _, value := range []byte(text) {
		hash = ((hash << 5) + hash) + uint32(value)
	}
	return fmt.Sprintf("%s:%d:%x", messageRoleKey(message.Role), message.Timestamp.Unix(), hash)
}
func spokenMessage(message *agent.Message) bool {
	return message.Role == "user" && strings.HasPrefix(message.Text, voicePrefix)
}

// spokenBars draws what was said in a voice conversation as level bars like the call's, so that its transcript can stay
// hidden: a bar for every two letters of a word, softer at the ends of longer words. The height comes from the word, so
// spokenBars in public/assets/formatting.js draws the same bars for the messages that the browser renders.
func spokenBars(text string) string {
	levels := []rune("▁▂▃▄▅▆▇█")
	var bars []rune
	for _, word := range strings.FieldsFunc(text, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) }) {
		hash := uint32(5381)
		for _, r := range word {
			hash = hash*33 + uint32(r)
		}
		count := (utf8.RuneCountInString(word) + 1) / 2
		for index := range count {
			hash = hash*1103515245 + 12345
			level := 2 + int((hash>>16)%6)
			if count > 2 && (index == 0 || index == count-1) {
				level -= 2
			}
			bars = append(bars, levels[level])
		}
		bars = append(bars, ' ')
	}
	return strings.TrimRight(string(bars[:min(len(bars), 64)]), " ")
}
func compactBody(view *pageView, message *agent.Message) template.HTML {
	return renderCompactLines(message, strings.Split(strings.TrimSuffix(message.Text, "\n"), "\n"), 0, view.Home)
}
func compactTail(view *pageView, message *agent.Message) template.HTML {
	lines := compactTailLines(message.Text, !message.ToolTranscript)

	return renderCompactLines(message, lines, max(len(lines)-toolOutputMobileTailLines, 0), view.Home)
}

func compactTailLines(text string, trimCharacters bool) []string {
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")

	if len(lines) > toolOutputDesktopTailLines {
		lines = lines[len(lines)-toolOutputDesktopTailLines:]
	}

	if !trimCharacters {
		return lines
	}

	characters := []rune(strings.Join(lines, "\n"))

	if len(characters) > toolOutputTailCharacters {
		lines = strings.Split("…"+string(characters[len(characters)-toolOutputTailCharacters+1:]), "\n")
	}

	return lines
}
func renderCompactLines(message *agent.Message, lines []string, desktop int, home string) template.HTML {
	diff := message.ToolTranscript && (message.ToolName == "edit" || message.ToolName == "write")
	var output strings.Builder
	class := "tool-output-content"
	if diff {
		class += " tool-output-content--diff"
	}
	output.WriteString(`<span class="` + class + `">`)
	for index, line := range lines {
		if !message.ToolPreview {
			line = agent.DisplayHomePath(line, home)
		}
		lineClass := "tool-output-line"
		if diff {
			lineClass = "tool-diff-line tool-diff-line--context"
			if strings.HasPrefix(line, "+") {
				lineClass = "tool-diff-line tool-diff-line--add"
			}
			if strings.HasPrefix(line, "-") {
				lineClass = "tool-diff-line tool-diff-line--remove"
			}
			if strings.HasPrefix(line, "Edit ") {
				lineClass = "tool-diff-line tool-diff-line--meta"
			}
		}
		if index < desktop {
			lineClass += " tool-output-tail-desktop-extra"
		}
		output.WriteString(`<span class="` + lineClass + `">` + template.HTMLEscapeString(line) + `</span>`)
	}
	output.WriteString(`</span>`)
	return template.HTML(output.String())
}
func statusItems(status agent.Status) [][2]string {
	var result [][2]string
	if status.HasContextTokens || status.HasContextLimit {
		value := ""
		if status.HasContextLimit {
			percent := status.ContextPercent
			if percent == 0 && status.HasContextTokens {
				percent = status.ContextTokens / status.ContextLimit * 100
			}
			value = fmt.Sprintf("%.1f%%/%s", percent, compactNumber(status.ContextLimit))
		} else {
			value = compactNumber(status.ContextTokens)
		}
		if status.ContextEstimated {
			value = "≈" + value
		}
		result = append(result, [2]string{"CTX", value})
	}
	model := strings.Trim(strings.Join([]string{status.Provider, status.ModelID}, "/"), "/")
	if model != "" {
		if status.ThinkingLevel != "" {
			model += " (" + status.ThinkingLevel + ")"
		}
		result = append(result, [2]string{"Model", model})
	}
	return result
}
func compactNumber(value float64) string {
	if value < 1000 {
		return strconv.FormatFloat(value, 'f', -1, 64)
	}
	if value < 1e6 {
		return strconv.FormatFloat(value/1000, 'f', 1, 64) + "k"
	}
	return strconv.FormatFloat(value/1e6, 'f', 1, 64) + "M"
}
func bashStatusItems(message *agent.Message) []string {
	var values []string
	if message.BashExcludedFromContext {
		values = append(values, "excluded from model context")
	}
	if message.BashExitCode != nil && *message.BashExitCode != 0 {
		values = append(values, fmt.Sprintf("exit %d", *message.BashExitCode))
	}
	if message.BashCancelled {
		values = append(values, "cancelled")
	}
	if message.BashTruncated {
		values = append(values, "output truncated")
		if message.BashFullOutputPath != "" {
			values = append(values, "full output: "+message.BashFullOutputPath)
		}
	}
	return values
}
func attachmentLabel(count int) string {
	return fmt.Sprintf("📎 %d image attachment%s", count, plural(count))
}
func imageSource(view *pageView, image agent.Image) string {
	if image.Src != "" {
		return image.Src
	}
	// The extension keeps the image viewer's download filename meaningful.
	return "/session_images/" + url.PathEscape(image.EntryID) + "/" + strconv.Itoa(image.Index) + "." + strings.TrimPrefix(image.MIMEType, "image/") + "?session=" + url.QueryEscape(view.Selected.Path)
}
func visibleImages(view *pageView, message *agent.Message) []agent.Image {
	if len(message.Images) > 0 {
		return message.Images
	}
	return view.Attachments[message].Images
}
func attachmentCount(view *pageView, message *agent.Message) int {
	return view.Attachments[message].Count
}
func collapsible(message *agent.Message) bool {
	lines := strings.Split(strings.TrimSuffix(message.Text, "\n"), "\n")
	longOutput := !message.ToolTranscript && utf8.RuneCountInString(message.Text) > toolOutputCollapseCharacters

	return message.Compact && !message.Thinking && !message.FinalAssistantResponse && (len(lines) > toolOutputDesktopTailLines || longOutput)
}

func toolOutputHiddenLabel(message *agent.Message, tailLines int) string {
	if !message.ToolTranscript && utf8.RuneCountInString(message.Text) > toolOutputCollapseCharacters {
		return "… (earlier output)"
	}

	lines := len(strings.Split(strings.TrimSuffix(message.Text, "\n"), "\n"))

	return fmt.Sprintf("… (%d earlier lines)", lines-tailLines)
}
func terminalOutput(message *agent.Message) bool {
	if !message.Compact || message.ToolName == "read" || message.ToolName == "edit" || message.ToolName == "write" {
		return false
	}
	return strings.ContainsAny(message.Text, "\b\x1b") || strings.Contains(message.Text, "\r")
}
func terminalSource(message *agent.Message) string {
	value := message.Text
	if len(value) > 262144 {
		if latest := strings.LastIndex(value, "\x1b[2J"); latest >= 0 && len(value)-latest <= 262144 {
			value = value[latest:]
		} else {
			value = value[len(value)-262144:]
		}
		value = strings.ToValidUTF8(value, "�")
	}
	return base64Text(value)
}
func base64Text(value string) string { return base64.StdEncoding.EncodeToString([]byte(value)) }

// pageStore lists the sessions that pages show. It leaves out Hermes's, so that a page never waits for Hermes to start:
// the Hermes panel opens its conversation itself.
func (app *application) pageStore() agent.Store {
	if router, ok := app.adapter.(*agent.Router); ok {
		return router.StoreUnlisting("hermes")
	}
	return app.sessionStore
}

// sessionListing lists the sessions that a request sees: a page's, or every session for gripi commands.
func (app *application) sessionListing(request *http.Request) agent.Store {
	if commandRequest(request) {
		return app.sessionStore
	}
	return app.pageStore()
}

// agentOf names the agent of a session when the gateway runs several, and is empty otherwise.
func (app *application) agentOf(key string) string {
	if router, ok := app.adapter.(*agent.Router); ok {
		return router.Agent(key)
	}
	return ""
}

// agentLabel names a session's agent for the user, and Pi when the gateway runs Pi alone.
func agentLabel(name string) string {
	if name == "hermes" {
		return "Hermes"
	}
	return "Pi"
}

// hermesGlyph is Hermes's caduceus, which marks the Hermes panel and its button.
// scratchGlyph is a lightning bolt, for a quick session.
func scratchGlyph() template.HTML {
	return `<svg class="scratch-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/></svg>`
}

// incognitoGlyph is an incognito hat and glasses, as browsers show their private windows.
func incognitoGlyph() template.HTML {
	return `<svg class="scratch-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6.5 10 8 4.5h8L17.5 10"/><path d="M3 10.5h18"/><circle cx="7.5" cy="16" r="2.8"/><circle cx="16.5" cy="16" r="2.8"/><path d="M10.3 16q1.7-1.2 3.4 0"/></svg>`
}

func hermesGlyph() template.HTML {
	return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3v18"/><path d="M12 5.5C10 3.5 6.5 3.2 3.5 4.5c2.3 1.4 5.4 2 8.5 2.5M12 5.5c2-2 5.5-2.3 8.5-1-2.3 1.4-5.4 2-8.5 2.5"/><path d="M9 10c0 1.8 6 1.4 6 3.5S9 15.7 9 17.5s4.5 1.9 6 1.5"/></svg>`
}
