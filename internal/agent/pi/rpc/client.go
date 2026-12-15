// Package rpc runs Pi in RPC mode and speaks its protocol.
package rpc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/melounvitek/gripi/internal/agent"
)

const (
	DefaultEventBufferLimit                  = 5_000
	DefaultEventBufferBytes                  = 8 << 20
	MaxAssistantPartialMessageBytes          = 8 << 20
	RPCReadChunkBytes                        = 64 << 10
	MaxSampledToolUpdateBytes                = 1 << 20
	MaxFallbackRPCLineBytes                  = 65 << 20
	DefaultOversizedToolUpdateSampleInterval = 2 * time.Second
	MaxOversizedToolUpdateSampleKeys         = 64
	DefaultRequestTimeout                    = 30 * time.Second
	LongRequestTimeout                       = 5 * time.Minute
	AbortRequestTimeout                      = 10 * time.Second
	ProcessTermTimeout                       = time.Second
	ProcessKillTimeout                       = time.Second
	TreeBridgeTimeout                        = 5 * time.Second
	MaxActiveToolSnapshots                   = 16
	MaxCompletedBashEvents                   = 16
	MaxActiveToolSnapshotBytes               = 64 << 10
	MaxActiveToolSnapshotIDBytes             = 1_024
	MaxQueuedMessageCount                    = 64
	MaxQueuedMessageBytes                    = 64 << 10
	MaxExtensionUIItems                      = 32
	MaxExtensionUIItemBytes                  = 16 << 10
	MaxExtensionUISnapshotBytes              = 256 << 10
	MaxSnapshotStringBytes                   = 8 << 10
	MaxCompactionFollowUps                   = 64
	MaxCompactionFollowUpBytes               = 64 << 20
	activeToolSnapshotToolLimit              = 10
	activeToolSnapshotOutputBytes            = 1_024
	activeToolSnapshotTextBytes              = 4 << 10
	snapshotToolName                         = "subagent"
)

var nativeToolUpdatePrefix = regexp.MustCompile(`^\{"type":"tool_execution_update","toolCallId":"((?:\\.|[^"\\])*)"`)

var (
	ErrRPCLineTooLarge    = fmt.Errorf("%w: RPC response exceeds the compatibility limit", agent.ErrProcessExited)
	ErrBashAlreadyRunning = errors.New("a bash command is already running for this Pi RPC client")
)

type BashRequestError struct {
	BashID string
	Err    error
}

func (err *BashRequestError) Error() string { return err.Err.Error() }
func (err *BashRequestError) Unwrap() error { return err.Err }

type SessionEntries struct {
	Known   bool
	LeafID  string
	Entries []map[string]any
	Error   string
}

// EventBatch holds the events after a cursor, in Pi's format with the gateway's additions.
type EventBatch struct {
	Events  []map[string]any `json:"events"`
	LastSeq int64            `json:"last_seq"`
	Missed  bool             `json:"missed"`
}

// LiveSnapshot is the state of the run in Pi's format with the gateway's additions.
type LiveSnapshot struct {
	EventSequence        int64               `json:"event_sequence"`
	EventReplayCursor    int64               `json:"event_replay_cursor"`
	ActiveToolEvents     []map[string]any    `json:"active_tool_events"`
	ActiveAssistantEvent map[string]any      `json:"active_assistant_event,omitempty"`
	Busy                 bool                `json:"busy,omitempty"`
	BusySince            *time.Time          `json:"busy_since,omitempty"`
	AgentBusySince       *time.Time          `json:"agent_busy_since,omitempty"`
	AgentRunning         bool                `json:"agent_running,omitempty"`
	ActiveBash           map[string]any      `json:"active_bash,omitempty"`
	CompletedBashEvents  []map[string]any    `json:"completed_bash_events,omitempty"`
	Compacting           bool                `json:"compacting,omitempty"`
	CompactingSince      *time.Time          `json:"compacting_since,omitempty"`
	QueuedMessages       map[string][]string `json:"queued_messages,omitempty"`
	ExtensionUI          map[string]any      `json:"extension_ui,omitempty"`
}

type ClientOptions struct {
	EventBufferLimit                  int
	EventBufferBytes                  int
	RequestTimeout                    time.Duration
	AbortTimeout                      time.Duration
	TreeBridgeTimeout                 time.Duration
	OversizedToolUpdateSampleInterval time.Duration
	ProcessTermTimeout                time.Duration
	ProcessKillTimeout                time.Duration
	FallbackRPCLineBytes              int
	Clock                             func() time.Time
	Now                               func() time.Time
	Diagnostics                       *agent.Diagnostics
	EventObserver                     func(*Client, map[string]any)
}

type responseResult struct {
	value map[string]any
}

type replayEntry struct {
	sequence int64
	event    map[string]any
	bytes    int
	key      string
}

type extensionDialog struct {
	event     map[string]any
	expiresAt time.Time
	answering bool
}

type bashToken struct {
	id                 string
	command            string
	excludeFromContext bool
	started            bool
	startedAt          time.Time
}

type Client struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser

	process            *exec.Cmd
	release            func() // tells the launcher that process has ended
	processGroup       processGroup
	pid                int
	waitDone           chan struct{}
	processTermTimeout time.Duration
	processKillTimeout time.Duration

	requestTimeout       time.Duration
	abortTimeout         time.Duration
	fallbackRPCLineBytes int
	treeBridgeTimeout    time.Duration
	clock                func() time.Time
	now                  func() time.Time
	diagnostics          *agent.Diagnostics
	eventObserver        func(*Client, map[string]any)

	writeLane  chan struct{}
	queueLane  chan struct{}
	closeMu    sync.Mutex
	closed     bool
	readerDone chan struct{}
	stderrDone chan struct{}
	readerErr  error

	mu              sync.Mutex
	requestSequence int64
	pending         map[string]chan responseResult
	bridgePending   map[string]chan string
	// unansweredPrompts holds the prompts that Pi has not answered yet, by request ID, including those that it answers
	// only after the gateway stops waiting.
	unansweredPrompts map[string]map[string]any

	events               []replayEntry
	eventBufferSize      int
	eventBufferLimit     int
	eventBufferBytes     int
	eventReplayFloor     int64
	eventSequence        int64
	coalesced            map[string]*replayEntry
	assistantStream      *assistantStreamState
	activeAssistantEvent map[string]any

	activeToolEvents     map[string]map[string]any
	activeToolOrder      []string
	queuedMessages       map[string][]string
	pendingDialogs       map[string]*extensionDialog
	pendingDialogOrder   []string
	extensionStatuses    map[string]map[string]any
	extensionStatusOrder []string
	extensionWidgets     map[string]map[string]any
	extensionWidgetOrder []string
	extensionTitle       map[string]any

	busy                        bool
	busyWhenStopped             bool // whether a run was going when Pi's output ended
	lostReported                bool
	busySince                   *time.Time
	agentRunning                bool
	settledAt                   *time.Time
	activeBashToken             *bashToken
	activeBashID                string
	activeBashCommand           string
	activeBashExclude           bool
	activeBashStartedAt         *time.Time
	activeBashOutput            string
	completedBashEvents         map[string]map[string]any
	completedBashOrder          []string
	compacting                  bool
	compactingSince             *time.Time
	compactionFollowUps         []map[string]any
	compactionFollowUpCount     int
	compactionFollowUpBytes     int
	flushingCompactionFollowUps bool
	compactionFlushDeadline     time.Time
	reloading                   bool

	sampledToolUpdates map[string]time.Time
	sampleInterval     time.Duration
}

// Start runs Pi with the gateway's scrubbed environment and the given NAME=value variables on top, or what launch
// runs instead when it is set. Pi starts a new session in cwd when sessionPath does not exist yet, and saves it there.
func Start(sessionPath, cwd string, command []string, extensionPath string, variables []string, launch agent.Launcher, diagnostics *agent.Diagnostics, observer func(*Client, map[string]any)) (*Client, error) {
	args := []string{"--mode", "rpc", "--extension", extensionPath, "--session", sessionPath}
	return startProcess(sessionPath, cwd, command, args, variables, launch, diagnostics, observer)
}

// StartInCWD starts a new session in cwd, or a copy of the session file forkFrom when that is set. Pi keeps a scratch
// session only in memory.
func StartInCWD(cwd, forkFrom string, scratch bool, command []string, extensionPath string, variables []string, launch agent.Launcher, diagnostics *agent.Diagnostics, observer func(*Client, map[string]any)) (*Client, error) {
	args := []string{"--mode", "rpc", "--extension", extensionPath}
	if forkFrom != "" {
		args = append(args, "--fork", forkFrom)
	}
	if scratch {
		args = append(args, "--no-session")
	}
	return startProcess("", cwd, command, args, variables, launch, diagnostics, observer)
}

func startProcess(key, cwd string, command, args, variables []string, launch agent.Launcher, diagnostics *agent.Diagnostics, observer func(*Client, map[string]any)) (*Client, error) {
	if len(command) == 0 {
		return nil, errors.New("Pi RPC command is empty")
	}
	var cmd *exec.Cmd
	release := func() {}
	var started atomic.Pointer[Client]
	if launch != nil {
		lost := func(message string) {
			if client := started.Load(); client != nil {
				client.lost(message)
			}
		}
		launched, done, err := launch(agent.Process{Key: key, Dir: cwd, Command: append(slices.Clone(command), args...), Env: variables, Lost: lost})
		if err != nil {
			return nil, fmt.Errorf("%w: %w", agent.ErrStartFailed, err)
		}
		if launched != nil {
			cmd, release = launched, done
		}
	}
	if cmd == nil {
		cmd = exec.Command(command[0], append(command[1:], args...)...)
		cmd.Dir = cwd
		cmd.Env = append(agent.ScrubbedEnvironment(os.Environ()), variables...)
	}
	configureProcessGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		release()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		release()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		release()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		release()
		return nil, fmt.Errorf("%w: %w", agent.ErrStartFailed, err)
	}
	group, err := attachProcessGroup(cmd)
	if err != nil {
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_ = stdout.Close()
		_ = stderr.Close()
		_ = cmd.Wait()
		release()
		return nil, fmt.Errorf("attach Pi RPC process group: %w", err)
	}
	client := NewClient(stdin, stdout, stderr, ClientOptions{Diagnostics: diagnostics, EventObserver: observer})
	started.Store(client)
	client.process = cmd
	client.release = release
	client.processGroup = group
	client.pid = cmd.Process.Pid
	client.waitDone = make(chan struct{})
	go client.waitForProcess()
	return client, nil
}

func NewClient(stdin io.WriteCloser, stdout io.ReadCloser, stderr io.ReadCloser, options ClientOptions) *Client {
	if options.EventBufferLimit == 0 {
		options.EventBufferLimit = DefaultEventBufferLimit
	}
	if options.EventBufferBytes == 0 {
		options.EventBufferBytes = DefaultEventBufferBytes
	}
	if options.RequestTimeout == 0 {
		options.RequestTimeout = DefaultRequestTimeout
	}
	if options.AbortTimeout == 0 {
		options.AbortTimeout = AbortRequestTimeout
	}
	if options.TreeBridgeTimeout == 0 {
		options.TreeBridgeTimeout = TreeBridgeTimeout
	}
	if options.OversizedToolUpdateSampleInterval == 0 {
		options.OversizedToolUpdateSampleInterval = DefaultOversizedToolUpdateSampleInterval
	}
	if options.ProcessTermTimeout == 0 {
		options.ProcessTermTimeout = ProcessTermTimeout
	}
	if options.ProcessKillTimeout == 0 {
		options.ProcessKillTimeout = ProcessKillTimeout
	}
	if options.FallbackRPCLineBytes == 0 {
		options.FallbackRPCLineBytes = MaxFallbackRPCLineBytes
	}
	if options.Clock == nil {
		options.Clock = time.Now
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	client := &Client{
		stdin: stdin, stdout: stdout, stderr: stderr,
		processTermTimeout: options.ProcessTermTimeout, processKillTimeout: options.ProcessKillTimeout,
		requestTimeout: options.RequestTimeout, abortTimeout: options.AbortTimeout, fallbackRPCLineBytes: options.FallbackRPCLineBytes, treeBridgeTimeout: options.TreeBridgeTimeout,
		clock: options.Clock, now: options.Now, diagnostics: options.Diagnostics, eventObserver: options.EventObserver,
		writeLane: make(chan struct{}, 1), queueLane: make(chan struct{}, 1), readerDone: make(chan struct{}), stderrDone: make(chan struct{}),
		pending: make(map[string]chan responseResult), bridgePending: make(map[string]chan string), unansweredPrompts: make(map[string]map[string]any),
		eventBufferLimit: options.EventBufferLimit, eventBufferBytes: options.EventBufferBytes, coalesced: make(map[string]*replayEntry),
		activeToolEvents: make(map[string]map[string]any), queuedMessages: map[string][]string{"steering": {}, "followUp": {}},
		pendingDialogs: make(map[string]*extensionDialog), extensionStatuses: make(map[string]map[string]any), extensionWidgets: make(map[string]map[string]any),
		completedBashEvents: make(map[string]map[string]any), sampledToolUpdates: make(map[string]time.Time), sampleInterval: options.OversizedToolUpdateSampleInterval,
	}
	client.writeLane <- struct{}{}
	client.queueLane <- struct{}{}
	go client.readStdout()
	if stderr != nil {
		go client.readStderr()
	} else {
		close(client.stderrDone)
	}
	return client
}

func (client *Client) nextID(command string) string {
	client.mu.Lock()
	defer client.mu.Unlock()
	client.requestSequence++
	return fmt.Sprintf("%s-%d", command, client.requestSequence)
}

func (client *Client) GetState(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_state", client.nextID("get_state"), nil, client.requestTimeout, nil)
}
func (client *Client) GetStateForInterrupt(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_state", client.nextID("get_state"), nil, client.abortTimeout, nil)
}
func (client *Client) GetMessages(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_messages", client.nextID("get_messages"), nil, client.requestTimeout, nil)
}
func (client *Client) GetSessionStats(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_session_stats", client.nextID("get_session_stats"), nil, client.requestTimeout, nil)
}
func (client *Client) GetAvailableModels(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_available_models", client.nextID("get_available_models"), nil, client.requestTimeout, nil)
}
func (client *Client) GetCommands(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_commands", client.nextID("get_commands"), nil, client.requestTimeout, nil)
}

func (client *Client) SessionEntriesAfter(ctx context.Context, cursor string) (SessionEntries, error) {
	payload := map[string]any{}
	if cursor != "" {
		payload["since"] = cursor
	}
	response, err := client.request(ctx, "get_entries", client.nextID("get_entries"), payload, client.requestTimeout, nil)
	if err != nil {
		return SessionEntries{}, err
	}
	if response["success"] == true {
		if data, ok := response["data"].(map[string]any); ok {
			if raw, ok := data["entries"].([]any); ok {
				entries := make([]map[string]any, 0, len(raw))
				for _, item := range raw {
					entry, ok := item.(map[string]any)
					if !ok {
						return SessionEntries{Error: "Pi RPC get_entries returned an invalid entry"}, nil
					}
					entries = append(entries, entry)
				}
				leafID := ""
				if data["leafId"] != nil {
					var ok bool
					leafID, ok = data["leafId"].(string)
					if !ok {
						return SessionEntries{Error: "Pi RPC get_entries returned an invalid leafId"}, nil
					}
				}
				return SessionEntries{Known: true, LeafID: leafID, Entries: entries}, nil
			}
		}
	}
	message := stringValue(response["error"])
	if strings.HasPrefix(message, "Entry not found:") {
		return SessionEntries{}, nil
	}
	if message == "" {
		message = "Pi RPC get_entries failed"
	}
	return SessionEntries{Error: message}, nil
}

func (client *Client) SessionPosition(ctx context.Context, cursor string) (SessionEntries, error) {
	result, err := client.SessionEntriesAfter(ctx, cursor)
	result.Entries = nil
	return result, err
}

func (client *Client) SetModel(ctx context.Context, provider, modelID string) (map[string]any, error) {
	return client.request(ctx, "set_model", client.nextID("set_model"), map[string]any{"provider": provider, "modelId": modelID}, client.requestTimeout, nil)
}
func (client *Client) SetThinkingLevel(ctx context.Context, level string) (map[string]any, error) {
	return client.request(ctx, "set_thinking_level", client.nextID("set_thinking_level"), map[string]any{"level": level}, client.requestTimeout, nil)
}
func (client *Client) CycleThinkingLevel(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "cycle_thinking_level", client.nextID("cycle_thinking_level"), nil, client.requestTimeout, nil)
}
func (client *Client) Prompt(ctx context.Context, message string, images []agent.PromptImage, keepDraft bool) (map[string]any, error) {
	deadline := client.now().Add(client.requestTimeout)
	if err := client.waitForCompactionFlush(ctx, deadline); err != nil {
		return nil, err
	}
	payload := promptPayload(message, images)
	remaining := deadline.Sub(client.now())
	if remaining <= 0 {
		return nil, &agent.RequestTimeoutError{Command: "prompt"}
	}
	return taken(client.promptRequest(ctx, "prompt", payload, remaining, keepDraft))
}
func (client *Client) PromptWithBehavior(ctx context.Context, message string, images []agent.PromptImage, behavior string) (map[string]any, error) {
	payload := promptPayload(message, images)
	payload["streamingBehavior"] = behavior
	return taken(client.promptRequest(ctx, "prompt", payload, client.requestTimeout, false))
}

// promptRequest sends a prompt, a steer or a follow-up. Pi answers a prompt only once an extension's command or a
// compaction before it is over, which may wait on the user to answer a dialog, so the answer may come after the
// gateway stops waiting. storeResponse then puts a prompt that Pi refuses back in the editor.
func (client *Client) promptRequest(ctx context.Context, command string, payload map[string]any, timeout time.Duration, keepDraft bool) (map[string]any, error) {
	id := client.nextID(command)
	// Keep the browser's draft preference out of Pi's RPC request.
	pending := payload
	if keepDraft {
		pending = maps.Clone(payload)
		pending["keepDraft"] = true
	}
	// Before the request, so that an answer that comes as it times out is not missed.
	client.mu.Lock()
	client.unansweredPrompts[id] = pending
	client.mu.Unlock()
	response, err := client.request(ctx, command, id, payload, timeout, nil)
	var timedOut *agent.RequestTimeoutError
	if !errors.As(err, &timedOut) || !timedOut.Accepted {
		client.mu.Lock()
		delete(client.unansweredPrompts, id)
		client.mu.Unlock()
	}
	return response, err
}

// taken counts a prompt that Pi took but has not answered in time as sent, as Pi CLI waits for it, so that sending it
// again cannot run it twice.
func taken(response map[string]any, err error) (map[string]any, error) {
	var timeout *agent.RequestTimeoutError
	if errors.As(err, &timeout) && timeout.Accepted {
		return map[string]any{"type": "response", "command": "prompt", "success": true}, nil
	}
	return response, err
}

// softTimeout turns the timeout of a command that Pi took into a failed answer, which leaves Pi running. Pi answers
// /compact, new, fork and clone only once they are done, which may wait on the user to answer a dialog.
func softTimeout(response map[string]any, err error) (map[string]any, error) {
	var timeout *agent.RequestTimeoutError
	if errors.As(err, &timeout) && timeout.Accepted {
		return map[string]any{"success": false, "error": err.Error()}, nil
	}
	return response, err
}
func (client *Client) Steer(ctx context.Context, message string, images []agent.PromptImage) (map[string]any, error) {
	payload := map[string]any{"message": message}
	if len(images) > 0 {
		payload["images"] = images
	}
	return client.request(ctx, "steer", client.nextID("steer"), payload, client.requestTimeout, nil)
}
func (client *Client) FollowUp(ctx context.Context, message string, images []agent.PromptImage) (map[string]any, error) {
	if response, queued, err := client.QueueCompactionFollowUp(ctx, message, images); err != nil || queued {
		return response, err
	}
	return client.request(ctx, "follow_up", client.nextID("follow_up"), promptPayload(message, images), client.requestTimeout, nil)
}

func (client *Client) QueueCompactionFollowUp(ctx context.Context, message string, images []agent.PromptImage) (map[string]any, bool, error) {
	return client.QueueCompactionPrompt(ctx, message, images, "followUp")
}

func (client *Client) QueueCompactionPrompt(_ context.Context, message string, images []agent.PromptImage, behavior string) (map[string]any, bool, error) {
	payload := promptPayload(message, images)
	payload["streamingBehavior"] = behavior
	size := promptPayloadSize(payload)
	client.mu.Lock()
	defer client.mu.Unlock()
	if !client.compacting && !client.flushingCompactionFollowUps && len(client.compactionFollowUps) == 0 {
		return nil, false, nil
	}
	if client.compactionFollowUpCount >= MaxCompactionFollowUps || client.compactionFollowUpBytes+size > MaxCompactionFollowUpBytes {
		return map[string]any{"type": "response", "command": "prompt", "success": false, "error": "Too many messages are waiting for compaction to finish"}, true, nil
	}
	client.compactionFollowUps = append(client.compactionFollowUps, payload)
	client.compactionFollowUpCount++
	client.compactionFollowUpBytes += size
	client.appendQueuedMessagesEventLocked()
	return map[string]any{"type": "response", "command": "prompt", "success": true, "queued": true, "compacting": true}, true, nil
}

func promptPayload(message string, images []agent.PromptImage) map[string]any {
	payload := map[string]any{"message": message}
	if len(images) > 0 {
		payload["images"] = images
	}
	return payload
}

// ClearQueue discards gateway-deferred messages even if native clearing fails.
// Messages enqueued after the local discard are not part of this clear.
func (client *Client) ClearQueue(ctx context.Context) (map[string]any, error) {
	deadline := client.now().Add(client.requestTimeout)
	if err := client.acquireQueueLane(ctx, deadline, "clear_queue"); err != nil {
		return nil, err
	}
	defer func() { client.queueLane <- struct{}{} }()
	client.mu.Lock()
	if client.flushingCompactionFollowUps {
		// Keep the existing worker (and its auto-retry mode) alive through
		// clear, with a fresh bounded budget for messages enqueued after it.
		client.compactionFlushDeadline = deadline.Add(client.requestTimeout)
	}
	client.compactionFollowUps = nil
	client.compactionFollowUpCount = 0
	client.compactionFollowUpBytes = 0
	client.appendQueuedMessagesEventLocked()
	client.mu.Unlock()
	remaining := deadline.Sub(client.now())
	if remaining <= 0 {
		return nil, &agent.RequestTimeoutError{Command: "clear_queue"}
	}
	return client.request(ctx, "clear_queue", client.nextID("clear_queue"), nil, remaining, nil)
}

// The queue lane serializes clear with each deferred RPC, including rejection
// handling, without blocking the stdout reader or new deferred enqueues.
func (client *Client) acquireQueueLane(ctx context.Context, deadline time.Time, command string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	remaining := deadline.Sub(client.now())
	if remaining <= 0 {
		return &agent.RequestTimeoutError{Command: command}
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case <-client.queueLane:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return &agent.RequestTimeoutError{Command: command}
	case <-client.readerDone:
		return client.readerFailure("before accepting command")
	}
}

func (client *Client) Abort(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "abort", client.nextID("abort"), nil, client.abortTimeout, nil)
}
func (client *Client) AbortBash(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "abort_bash", client.nextID("abort_bash"), nil, client.abortTimeout, nil)
}
func (client *Client) NewSession(ctx context.Context, parent string) (map[string]any, error) {
	if err := client.waitForCompactionFlush(ctx, client.now().Add(LongRequestTimeout)); err != nil {
		return nil, err
	}
	payload := map[string]any{}
	if parent != "" {
		payload["parentSession"] = parent
	}
	response, err := softTimeout(client.request(ctx, "new_session", client.nextID("new_session"), payload, LongRequestTimeout, nil))
	client.resetReplacedSessionState(response, err)
	return response, err
}
func (client *Client) SwitchSession(ctx context.Context, path string) (map[string]any, error) {
	return client.request(ctx, "switch_session", client.nextID("switch_session"), map[string]any{"sessionPath": path}, LongRequestTimeout, nil)
}
func (client *Client) Compact(ctx context.Context, instructions string) (map[string]any, error) {
	payload := map[string]any{}
	if instructions != "" {
		payload["customInstructions"] = instructions
	}
	return softTimeout(client.request(ctx, "compact", client.nextID("compact"), payload, LongRequestTimeout, nil))
}
func (client *Client) GetForkMessages(ctx context.Context) (map[string]any, error) {
	return client.request(ctx, "get_fork_messages", client.nextID("get_fork_messages"), nil, client.requestTimeout, nil)
}
func (client *Client) Fork(ctx context.Context, entryID string) (map[string]any, error) {
	if err := client.waitForCompactionFlush(ctx, client.now().Add(LongRequestTimeout)); err != nil {
		return nil, err
	}
	response, err := softTimeout(client.request(ctx, "fork", client.nextID("fork"), map[string]any{"entryId": entryID}, LongRequestTimeout, nil))
	client.resetReplacedSessionState(response, err)
	return response, err
}
func (client *Client) CloneSession(ctx context.Context) (map[string]any, error) {
	if err := client.waitForCompactionFlush(ctx, client.now().Add(LongRequestTimeout)); err != nil {
		return nil, err
	}
	response, err := softTimeout(client.request(ctx, "clone", client.nextID("clone"), nil, LongRequestTimeout, nil))
	client.resetReplacedSessionState(response, err)
	return response, err
}
func (client *Client) resetReplacedSessionState(response map[string]any, err error) {
	if err != nil || response["success"] != true || responseCancelled(response) {
		return
	}
	client.mu.Lock()
	client.agentRunning = false
	client.busy = false
	client.busySince = nil
	client.compacting = false
	client.compactingSince = nil
	client.compactionFollowUps = nil
	client.compactionFollowUpCount = 0
	client.compactionFollowUpBytes = 0
	client.flushingCompactionFollowUps = false
	client.queuedMessages = map[string][]string{"steering": {}, "followUp": {}}
	client.mu.Unlock()
}

func responseCancelled(response map[string]any) bool {
	data := response
	if nested, ok := response["data"].(map[string]any); ok {
		data = nested
	}
	return data["cancelled"] == true
}

func (client *Client) ExportHTML(ctx context.Context, outputPath string) (map[string]any, error) {
	return client.request(ctx, "export_html", client.nextID("export_html"), map[string]any{"outputPath": outputPath}, LongRequestTimeout, nil)
}
func (client *Client) SetSessionName(ctx context.Context, name string) (map[string]any, error) {
	return client.request(ctx, "set_session_name", client.nextID("set_session_name"), map[string]any{"name": name}, client.requestTimeout, nil)
}
func (client *Client) Reload(ctx context.Context) (map[string]any, error) {
	if failure := client.reloadFailure(); failure != nil {
		return failure, nil
	}
	state, err := client.GetState(ctx)
	if err != nil || state["success"] != true {
		return state, err
	}
	if data, ok := state["data"].(map[string]any); ok {
		if data["isCompacting"] == true {
			return reloadFailureResponse("Wait for compaction to finish before reloading"), nil
		}
		if data["isStreaming"] == true {
			return reloadFailureResponse("Session is busy"), nil
		}
	}
	if failure := client.beginReload(); failure != nil {
		return failure, nil
	}
	defer client.finishReload()
	return client.extensionRequest(ctx, "gripi_reload", map[string]any{}, LongRequestTimeout, "Pi resources reload timed out")
}

func (client *Client) reloadFailure() map[string]any {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.reloadFailureLocked()
}

func (client *Client) reloadFailureLocked() map[string]any {
	if client.compacting {
		return reloadFailureResponse("Wait for compaction to finish before reloading")
	}
	if client.busy || client.activeBashToken != nil || client.flushingCompactionFollowUps || client.reloading {
		return reloadFailureResponse("Session is busy")
	}
	return nil
}

func reloadFailureResponse(message string) map[string]any {
	return map[string]any{"type": "response", "command": "prompt", "success": false, "error": message}
}

func (client *Client) beginReload() map[string]any {
	client.mu.Lock()
	defer client.mu.Unlock()
	if failure := client.reloadFailureLocked(); failure != nil {
		return failure
	}

	client.pendingDialogs = make(map[string]*extensionDialog)
	client.pendingDialogOrder = nil
	client.extensionStatuses = make(map[string]map[string]any)
	client.extensionStatusOrder = nil
	client.extensionWidgets = make(map[string]map[string]any)
	client.extensionWidgetOrder = nil
	client.extensionTitle = nil
	client.reloading = true
	event := map[string]any{"type": "extension_ui_reset"}
	client.eventSequence++
	client.appendReplayLocked(event, jsonSize(event), "")
	return nil
}

func (client *Client) finishReload() {
	client.mu.Lock()
	client.reloading = false
	client.mu.Unlock()
}

func (client *Client) request(ctx context.Context, command, id string, payload map[string]any, timeout time.Duration, accepted func()) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	value := make(map[string]any, len(payload)+2)
	for key, item := range payload {
		value[key] = item
	}
	value["id"], value["type"] = id, command
	client.diagnostics.Log("command_started", map[string]any{"command": command, "rpc_id": id})
	pending := make(chan responseResult, 1)
	client.mu.Lock()
	client.pending[id] = pending
	client.mu.Unlock()
	deadline := time.Time{}
	if timeout > 0 {
		deadline = client.now().Add(timeout)
	}
	if err := client.writeCommand(ctx, value, command, deadline); err != nil {
		client.removePending(id)
		if isTimeout(err) {
			client.diagnostics.Log("command_timed_out", map[string]any{"command": command, "rpc_id": id, "stage": "write"})
		}
		return nil, err
	}
	if accepted != nil {
		accepted()
	}

	var timer <-chan time.Time
	var timeoutTimer *time.Timer
	if !deadline.IsZero() {
		remaining := deadline.Sub(client.now())
		if remaining < 0 {
			remaining = 0
		}
		timeoutTimer = time.NewTimer(remaining)
		timer = timeoutTimer.C
		defer timeoutTimer.Stop()
	}
	// A switch to another session returns once its caller leaves, as the caller then closes the client, which it does
	// after any failed switch. Other commands wait for Pi's response, so that the client and its caller follow what Pi
	// did.
	var left <-chan struct{}
	if command == "new_session" || command == "fork" || command == "clone" {
		left = ctx.Done()
	}
	select {
	case result := <-pending:
		client.diagnostics.Log("response_received", map[string]any{"command": command, "rpc_id": id})
		return result.value, nil
	case <-timer:
		client.removePending(id)
		// A response that came as the time ran out is in pending, and a later one is discarded.
		select {
		case result := <-pending:
			client.diagnostics.Log("response_received", map[string]any{"command": command, "rpc_id": id})
			return result.value, nil
		default:
		}
		client.diagnostics.Log("command_timed_out", map[string]any{"command": command, "rpc_id": id, "stage": "response"})
		return nil, &agent.RequestTimeoutError{Command: command, Accepted: true}
	case <-left:
		// storeResponse drops Pi's late response.
		client.removePending(id)
		return nil, ctx.Err()
	case <-client.readerDone:
		select {
		case result := <-pending:
			client.diagnostics.Log("response_received", map[string]any{"command": command, "rpc_id": id})
			return result.value, nil
		default:
			client.removePending(id)
			return nil, client.readerFailure("before responding to command")
		}
	}
}

func (client *Client) removePending(id string) {
	client.mu.Lock()
	delete(client.pending, id)
	client.mu.Unlock()
}

func (client *Client) readerFailure(stage string) error {
	client.mu.Lock()
	err := client.readerErr
	client.mu.Unlock()
	if err != nil {
		return err
	}
	return fmt.Errorf("%w %s", agent.ErrProcessExited, stage)
}

func (client *Client) writeCommand(ctx context.Context, value map[string]any, command string, deadline time.Time) error {
	var timer <-chan time.Time
	var lockTimer *time.Timer
	if !deadline.IsZero() {
		remaining := deadline.Sub(client.now())
		if remaining < 0 {
			remaining = 0
		}
		lockTimer = time.NewTimer(remaining)
		timer = lockTimer.C
		defer lockTimer.Stop()
	}
	select {
	case <-client.writeLane:
		defer func() { client.writeLane <- struct{}{} }()
	case <-timer:
		return &agent.RequestTimeoutError{Command: command}
	case <-ctx.Done():
		return ctx.Err()
	case <-client.readerDone:
		return client.readerFailure("before accepting command")
	}
	return client.writeCommandUnlocked(value, command, deadline)
}

func (client *Client) writeCommandUnlocked(value map[string]any, command string, deadline time.Time) error {
	if !deadline.IsZero() {
		if setter, ok := client.stdin.(interface{ SetWriteDeadline(time.Time) error }); ok {
			remaining := deadline.Sub(client.now())
			if remaining < 0 {
				remaining = 0
			}
			_ = setter.SetWriteDeadline(time.Now().Add(remaining))
			defer setter.SetWriteDeadline(time.Time{})
		}
	}
	writer := &commandWriter{destination: client.stdin, command: command}
	if images, ok := value["images"].([]agent.PromptImage); ok && len(images) > 0 {
		return writeImageCommand(writer, value, images)
	}
	encoded, err := marshalJSON(value)
	if err != nil {
		return err
	}
	_, err = writer.Write(append(encoded, '\n'))
	return err
}

type commandWriter struct {
	destination io.Writer
	command     string
}

func (writer *commandWriter) Write(value []byte) (int, error) {
	written := 0
	for len(value) > 0 {
		count, err := writer.destination.Write(value)
		written += count
		value = value[count:]
		if err != nil {
			if isNetTimeout(err) {
				return written, &agent.RequestTimeoutError{Command: writer.command}
			}
			return written, fmt.Errorf("%w before accepting command: %v", agent.ErrProcessExited, err)
		}
		if count == 0 {
			return written, fmt.Errorf("%w before accepting command: short write", agent.ErrProcessExited)
		}
	}
	return written, nil
}

func writeImageCommand(writer io.Writer, value map[string]any, images []agent.PromptImage) error {
	files := make([]*os.File, 0, len(images))
	readers := make([]io.Reader, 0, len(images))
	for _, image := range images {
		if image.Data != nil {
			readers = append(readers, bytes.NewReader(image.Data))
			continue
		}
		file, err := os.Open(image.Path)
		if err == nil {
			var info os.FileInfo
			info, err = file.Stat()
			if err == nil && (image.Size < 0 || info.Size() != image.Size) {
				err = errors.New("persisted prompt image size changed")
			}
		}
		if err != nil {
			if file != nil {
				_ = file.Close()
			}
			for _, opened := range files {
				_ = opened.Close()
			}
			return err
		}
		files = append(files, file)
		readers = append(readers, file)
	}
	defer func() {
		for _, file := range files {
			_ = file.Close()
		}
	}()
	if _, err := io.WriteString(writer, `{`); err != nil {
		return err
	}
	first := true
	for _, key := range []string{"message", "streamingBehavior", "id", "type"} {
		item, exists := value[key]
		if !exists {
			continue
		}
		encoded, err := marshalJSON(item)
		if err != nil {
			return err
		}
		separator := ""
		if !first {
			separator = ","
		}
		if _, err := fmt.Fprintf(writer, `%s%q:`, separator, key); err != nil {
			return err
		}
		if _, err := writer.Write(encoded); err != nil {
			return err
		}
		first = false
	}
	separator := ""
	if !first {
		separator = ","
	}
	if _, err := fmt.Fprintf(writer, `%s"images":[`, separator); err != nil {
		return err
	}
	for index, image := range images {
		if index > 0 {
			if _, err := io.WriteString(writer, ","); err != nil {
				return err
			}
		}
		mimeType, _ := marshalJSON(image.MIMEType)
		if _, err := io.WriteString(writer, `{"type":"image","data":"`); err != nil {
			return err
		}
		encoder := base64.NewEncoder(base64.StdEncoding, writer)
		copied, copyErr := io.Copy(encoder, io.LimitReader(readers[index], image.Size+1))
		if copyErr != nil {
			_ = encoder.Close()
			return copyErr
		}
		if copied != image.Size {
			_ = encoder.Close()
			return fmt.Errorf("%w before accepting command: persisted prompt image size changed", agent.ErrProcessExited)
		}
		if err := encoder.Close(); err != nil {
			return err
		}
		if _, err := io.WriteString(writer, `","mimeType":`); err != nil {
			return err
		}
		if _, err := writer.Write(mimeType); err != nil {
			return err
		}
		if _, err := io.WriteString(writer, `}`); err != nil {
			return err
		}
	}
	_, err := io.WriteString(writer, "]}\n")
	return err
}

func (client *Client) readStdout() {
	defer close(client.readerDone)
	defer client.readerStopped()
	err := client.readLines(func(line []byte) {
		if len(bytes.TrimSpace(line)) == 0 {
			return
		}
		var value map[string]any
		if json.Unmarshal(line, &value) != nil {
			return
		}
		client.storeResponse(value, len(line))
	})
	if err != nil {
		client.mu.Lock()
		client.readerErr = err
		client.mu.Unlock()
	}
}

func (client *Client) readStderr() {
	_, _ = io.Copy(io.Discard, client.stderr)
	close(client.stderrDone)
}

func (client *Client) readLines(yield func([]byte)) error {
	chunk := make([]byte, RPCReadChunkBytes)
	line := make([]byte, 0, RPCReadChunkBytes)
	mode := "unclassified"
	for {
		count, err := client.stdout.Read(chunk)
		offset := 0
		for offset < count {
			rest := chunk[offset:count]
			newlineAt := bytes.IndexByte(rest, '\n')
			length := len(rest)
			if newlineAt >= 0 {
				length = newlineAt + 1
			}
			if mode != "discard" {
				line = append(line, rest[:length]...)
				if mode == "unclassified" && len(line) >= RPCReadChunkBytes {
					id, native, trackable := nativeOversizedToolUpdateID(line)
					switch {
					case native && !trackable:
						mode = "discard"
						line = line[:0]
					case native && client.sampleOversizedToolUpdate(id):
						mode = "sampled"
					case native:
						mode = "discard"
						line = line[:0]
					default:
						mode = "fallback"
					}
				} else if mode == "sampled" && len(line) > MaxSampledToolUpdateBytes {
					mode = "discard"
					line = line[:0]
				} else if mode == "fallback" && len(line) > client.fallbackRPCLineBytes {
					return ErrRPCLineTooLarge
				}
			}
			if newlineAt >= 0 {
				if mode != "discard" {
					yield(append([]byte(nil), line...))
				}
				line = line[:0]
				mode = "unclassified"
			}
			offset += length
		}
		if err != nil {
			if len(line) > 0 && mode != "discard" {
				if mode == "fallback" && len(line) > client.fallbackRPCLineBytes {
					return ErrRPCLineTooLarge
				}
				yield(line)
			}
			return nil
		}
	}
}

func nativeOversizedToolUpdateID(fragment []byte) (string, bool, bool) {
	const prefix = `{"type":"tool_execution_update","toolCallId":"`
	if !bytes.HasPrefix(fragment, []byte(prefix)) {
		return "", false, false
	}
	match := nativeToolUpdatePrefix.FindSubmatch(fragment)
	if match == nil {
		return "", true, false
	}
	var id string
	if json.Unmarshal(append(append([]byte{'"'}, match[1]...), '"'), &id) != nil || len(id) > MaxActiveToolSnapshotIDBytes {
		return "", true, false
	}
	return id, true, true
}

func (client *Client) sampleOversizedToolUpdate(id string) bool {
	now := client.now()
	for key, sampled := range client.sampledToolUpdates {
		if now.Sub(sampled) >= client.sampleInterval {
			delete(client.sampledToolUpdates, key)
		}
	}
	if _, exists := client.sampledToolUpdates[id]; exists || len(client.sampledToolUpdates) >= MaxOversizedToolUpdateSampleKeys {
		return false
	}
	client.sampledToolUpdates[id] = now
	return true
}

func (client *Client) readerStopped() {
	client.mu.Lock()
	client.busyWhenStopped = client.busy
	client.agentRunning = false
	client.activeBashToken = nil
	client.activeBashID = ""
	client.activeBashCommand = ""
	client.activeBashStartedAt = nil
	client.compacting = false
	client.compactingSince = nil
	client.compactionFollowUps = nil
	client.compactionFollowUpCount = 0
	client.compactionFollowUpBytes = 0
	client.flushingCompactionFollowUps = false
	client.unansweredPrompts = make(map[string]map[string]any)
	client.reloading = false
	client.activeToolEvents = make(map[string]map[string]any)
	client.activeToolOrder = nil
	client.completedBashEvents = make(map[string]map[string]any)
	client.completedBashOrder = nil
	client.queuedMessages = map[string][]string{"steering": {}, "followUp": {}}
	client.pendingDialogs = make(map[string]*extensionDialog)
	client.pendingDialogOrder = nil
	client.extensionStatuses = make(map[string]map[string]any)
	client.extensionStatusOrder = nil
	client.extensionWidgets = make(map[string]map[string]any)
	client.extensionWidgetOrder = nil
	client.extensionTitle = nil
	client.assistantStream = nil
	client.activeAssistantEvent = nil
	client.busy = false
	client.busySince = nil
	client.mu.Unlock()
}

// lost ends the run that was going when the launcher lost Pi with the launcher's message, because nobody knows how the
// run ended. Pi's events end with its output, so the gateway ends the run as Pi's agent_settled does, with an error.
func (client *Client) lost(message string) {
	client.mu.Lock()
	defer client.mu.Unlock()
	if client.lostReported || !client.busy && !client.busyWhenStopped {
		return
	}
	client.lostReported = true
	client.appendGatewayEventLocked(map[string]any{"type": "agent_settled", "aborted": false, "error": message, "gatewayTimestamp": client.clock().UnixMilli()})
}

func (client *Client) storeResponse(response map[string]any, serializedBytes int) {
	typeName := stringValue(response["type"])
	if typeName == "agent_end" {
		client.sampledToolUpdates = make(map[string]time.Time)
	}
	if typeName == "tool_execution_end" {
		delete(client.sampledToolUpdates, stringValue(response["toolCallId"]))
	}

	var flushQueuedPrompts bool
	var compactionWillRetry bool
	var replacedLate bool
	var observed map[string]any
	client.mu.Lock()
	storeAsEvent := false
	if key := internalBridgeStatusKey(response); key != "" {
		if target := client.bridgePending[key]; target != nil {
			select {
			case target <- stringValue(response["statusText"]):
			default:
			}
		}
	} else if id := stringValue(response["id"]); typeName == "response" && id != "" && client.pending[id] != nil {
		target := client.pending[id]
		delete(client.pending, id)
		target <- responseResult{value: response}
	} else if typeName == "response" && id != "" {
		// A response whose request timed out is intentionally discarded, but for a prompt that Pi refuses only now,
		// which goes back to the editor. Pi that replaced its session since serves another session than the gateway
		// expects it to, so it is closed.
		if payload := client.unansweredPrompts[id]; payload != nil {
			delete(client.unansweredPrompts, id)
			if response["success"] != true {
				client.handBackLocked(payload, "Prompt failed to send: "+stringValue(response["error"]))
			}
			if client.eventObserver != nil {
				observed = response
			}
		}
		switch response["command"] {
		case "new_session", "fork", "clone":
			replacedLate = response["success"] == true && !responseCancelled(response)
		}
	} else if typeName == "bash_execution_update" {
		// Output chunks of a shell command repeat its ID, and can come before the command counts as started. Like an
		// active tool's snapshot, only the end of the output is kept, copied so that a large chunk is not kept with it.
		if token := client.activeBashToken; token != nil && token.id == stringValue(response["id"]) {
			client.activeBashOutput = strings.Clone(validSuffix(client.activeBashOutput+stringValue(response["delta"]), MaxActiveToolSnapshotBytes))
			if token.started {
				client.appendBashUpdateLocked()
			}
		}
	} else {
		storeAsEvent = true
	}

	if storeAsEvent {
		if typeName == "agent_start" || typeName == "agent_settled" || typeName == "turn_start" || typeName == "compaction_start" {
			response = cloneMap(response)
			response["gatewayTimestamp"] = client.clock().UnixMilli()
			serializedBytes = jsonSize(response)
		}
		if typeName == "tool_execution_start" || typeName == "tool_execution_update" || typeName == "tool_execution_end" {
			gatewayTimestamp := int64(0)
			timestampKnown := false
			if active := client.activeToolEvents[stringValue(response["toolCallId"])]; active != nil {
				if value, ok := numberValue(active["gatewayTimestamp"]); ok {
					gatewayTimestamp = int64(value)
					timestampKnown = true
				}
			}
			if !timestampKnown {
				gatewayTimestamp = client.clock().UnixMilli()
			}
			response = cloneMap(response)
			response["gatewayTimestamp"] = gatewayTimestamp
			serializedBytes = jsonSize(response)
		}
		client.updateAssistantStreamLocked(response)
		client.updateBusyStateLocked(response)
		client.updateQueuedMessagesLocked(response)
		if typeName == "queue_update" {
			response = client.queuedMessagesEventLocked()
			serializedBytes = jsonSize(response)
		}
		client.updateExtensionUILocked(response)
		if (typeName == "compaction" || typeName == "compaction_end") && !client.flushingCompactionFollowUps && len(client.compactionFollowUps) > 0 {
			flushQueuedPrompts = true
			client.flushingCompactionFollowUps = true
			client.compactionFlushDeadline = client.now().Add(client.requestTimeout)
			compactionWillRetry = typeName == "compaction_end" && response["willRetry"] == true
		}
		client.updateActiveToolsLocked(response, serializedBytes)
		client.discardSupersededLocked(response)
		client.eventSequence++
		replay, size := client.boundedReplayEvent(response, serializedBytes)
		if replay != nil {
			client.appendReplayLocked(replay, size, replayCoalesceKey(response))
		} else {
			client.discardReplayLocked()
		}
		if client.eventObserver != nil {
			observed = response
		}
	}
	client.mu.Unlock()
	if observed != nil {
		client.eventObserver(client, observed)
	}
	if flushQueuedPrompts {
		go client.flushCompactionPrompts(compactionWillRetry)
	}
	if replacedLate {
		go client.Close()
	}
}

func (client *Client) EventsAfter(after int64) EventBatch {
	client.mu.Lock()
	defer client.mu.Unlock()
	client.pruneExpiredDialogsLocked()
	result := EventBatch{LastSeq: client.eventSequence, Missed: after < client.eventReplayFloor || after > client.eventSequence, Events: []map[string]any{}}
	if result.Missed {
		return result
	}
	for _, entry := range client.events {
		if entry.sequence <= after {
			continue
		}
		if event := client.eventForDeliveryLocked(entry.event); event != nil {
			result.Events = append(result.Events, event)
		}
	}
	return result
}

func (client *Client) EventSequence() int64 {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.eventSequence
}
func (client *Client) EventReplayCursor() int64 {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.eventReplayFloor
}

// ContinueEventsAfter renumbers the events so far, and numbers the later ones, after sequence.
func (client *Client) ContinueEventsAfter(sequence int64) {
	client.mu.Lock()
	defer client.mu.Unlock()
	client.eventSequence += sequence
	client.eventReplayFloor += sequence
	for index := range client.events {
		client.events[index].sequence += sequence
	}
	client.rebuildCoalescedPointersLocked()
}

// Exited reports whether Pi's output has ended, as it does when Pi exits, so that Pi can answer nothing more.
func (client *Client) Exited() bool {
	select {
	case <-client.readerDone:
		return true
	default:
		return false
	}
}

func (client *Client) Busy() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.busyLocked()
}

// busyLocked reports whether Pi runs, compacts, runs a shell command or works on a prompt that it has not answered.
func (client *Client) busyLocked() bool {
	return client.busy || client.activeBashToken != nil || len(client.unansweredPrompts) > 0
}
func (client *Client) AgentRunning() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.agentRunning
}
func (client *Client) Compacting() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.compacting
}
func (client *Client) DeferringCompactionPrompts() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.compacting || client.flushingCompactionFollowUps || len(client.compactionFollowUps) > 0
}
func (client *Client) SettledAt() *time.Time {
	client.mu.Lock()
	defer client.mu.Unlock()
	return copyTime(client.settledAt)
}
func (client *Client) BusySince() *time.Time {
	client.mu.Lock()
	defer client.mu.Unlock()
	return copyTime(client.busySinceLocked())
}
func (client *Client) ActiveBashCommand() string {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.activeBashCommand
}
func (client *Client) QueuedMessagesForStop() (map[string][]string, bool) {
	client.mu.Lock()
	defer client.mu.Unlock()
	queued := client.visibleQueuedMessagesLocked()
	if client.activeBashToken != nil || (len(queued["steering"]) == 0 && len(queued["followUp"]) == 0) {
		return nil, false
	}
	return queued, true
}

func (client *Client) HasPendingRequests() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	client.pruneExpiredDialogsLocked()
	for _, dialog := range client.pendingDialogs {
		if !dialog.answering {
			return true
		}
	}
	return false
}

func (client *Client) LiveSnapshot() LiveSnapshot {
	client.mu.Lock()
	defer client.mu.Unlock()
	client.pruneExpiredDialogsLocked()
	result := LiveSnapshot{EventSequence: client.eventSequence, EventReplayCursor: client.eventReplayFloor, ActiveToolEvents: make([]map[string]any, 0, len(client.activeToolEvents))}
	for _, id := range client.activeToolOrder {
		if event := client.activeToolEvents[id]; event != nil {
			result.ActiveToolEvents = append(result.ActiveToolEvents, event)
		}
	}
	if client.activeAssistantEvent != nil {
		result.ActiveAssistantEvent = client.eventForDeliveryLocked(client.activeAssistantEvent)
	}
	result.Busy = client.busyLocked()
	result.BusySince = copyTime(client.busySinceLocked())
	result.AgentBusySince = copyTime(client.busySince)
	result.AgentRunning = client.agentRunning
	if client.activeBashStartedAt != nil {
		result.ActiveBash = map[string]any{"bash_id": client.activeBashID, "command": client.activeBashCommand, "exclude_from_context": client.activeBashExclude, "started_at": *client.activeBashStartedAt, "output": client.activeBashOutput}
	}
	for _, id := range client.completedBashOrder {
		if event := client.completedBashEvents[id]; event != nil {
			result.CompletedBashEvents = append(result.CompletedBashEvents, event)
		}
	}
	result.Compacting = client.compacting
	result.CompactingSince = copyTime(client.compactingSince)
	queuedMessages := client.visibleQueuedMessagesLocked()
	if len(queuedMessages["steering"]) > 0 || len(queuedMessages["followUp"]) > 0 {
		result.QueuedMessages = queuedMessages
	}
	if len(client.pendingDialogs) > 0 || len(client.extensionStatuses) > 0 || len(client.extensionWidgets) > 0 || client.extensionTitle != nil {
		dialogs := []map[string]any{}
		for _, id := range client.pendingDialogOrder {
			if dialog := client.pendingDialogs[id]; dialog != nil && !dialog.answering {
				dialogs = append(dialogs, client.snapshotDialogLocked(dialog))
			}
		}
		statuses := []map[string]any{}
		for _, key := range client.extensionStatusOrder {
			if item := client.extensionStatuses[key]; item != nil {
				statuses = append(statuses, item)
			}
		}
		widgets := []map[string]any{}
		for _, key := range client.extensionWidgetOrder {
			if item := client.extensionWidgets[key]; item != nil {
				widgets = append(widgets, item)
			}
		}
		result.ExtensionUI = map[string]any{"pending_dialogs": dialogs, "statuses": statuses, "widgets": widgets, "title": client.extensionTitle}
	}
	return result
}

func (client *Client) Close() error {
	client.closeMu.Lock()
	defer client.closeMu.Unlock()
	if client.closed {
		return nil
	}
	if client.stdin != nil {
		_ = client.stdin.Close()
	}
	var result error
	if client.process != nil {
		result = client.terminateProcess()
	}
	if client.stdout != nil {
		_ = client.stdout.Close()
	}
	if client.stderr != nil {
		_ = client.stderr.Close()
	}
	select {
	case <-client.readerDone:
	case <-time.After(200 * time.Millisecond):
	}
	select {
	case <-client.stderrDone:
	case <-time.After(200 * time.Millisecond):
	}
	if result == nil {
		client.closed = true
	}
	return result
}

func (client *Client) waitForProcess() {
	<-client.readerDone
	<-client.stderrDone
	_ = client.process.Wait()
	if client.processGroup != nil {
		_ = client.processGroup.Close()
	}
	client.release()
	close(client.waitDone)
}

func (client *Client) terminateProcess() error {
	select {
	case <-client.waitDone:
		return nil
	default:
	}
	client.diagnostics.Log("process_terminating", map[string]any{"pid": client.pid, "signal": "TERM", "process_group": true})
	if client.processGroup != nil {
		_ = client.processGroup.Signal(false)
	}
	select {
	case <-client.waitDone:
		return nil
	case <-time.After(client.processTermTimeout):
		client.diagnostics.Log("process_terminating", map[string]any{"pid": client.pid, "signal": "KILL", "process_group": true})
		if client.processGroup != nil {
			_ = client.processGroup.Signal(true)
		}
	}
	select {
	case <-client.waitDone:
		return nil
	case <-time.After(client.processKillTimeout):
		return errors.New("Pi RPC process did not exit after KILL")
	}
}

func (client *Client) updateQueuedMessagesLocked(response map[string]any) {
	if response["type"] != "queue_update" {
		return
	}
	perTypeCount := MaxQueuedMessageCount / 2
	perTypeBytes := (MaxQueuedMessageBytes - 128) / 2
	client.queuedMessages = map[string][]string{
		"steering": boundedStringArray(response["steering"], perTypeCount, perTypeBytes),
		"followUp": boundedStringArray(response["followUp"], perTypeCount, perTypeBytes),
	}
}

func (client *Client) visibleQueuedMessagesLocked() map[string][]string {
	result := map[string][]string{
		"steering": append([]string{}, client.queuedMessages["steering"]...),
		"followUp": append([]string{}, client.queuedMessages["followUp"]...),
	}
	for _, payload := range client.compactionFollowUps {
		message, ok := payload["message"].(string)
		if !ok {
			continue
		}
		queue := "steering"
		if payload["streamingBehavior"] == "followUp" {
			queue = "followUp"
		}
		result[queue] = append(result[queue], boundedText(message, MaxSnapshotStringBytes))
		if len(result["steering"])+len(result["followUp"]) > MaxQueuedMessageCount || jsonSize(result) > MaxQueuedMessageBytes-128 {
			result[queue] = result[queue][:len(result[queue])-1]
			break
		}
	}
	return result
}

func (client *Client) queuedMessagesEventLocked() map[string]any {
	queuedMessages := client.visibleQueuedMessagesLocked()
	return map[string]any{"type": "queue_update", "steering": queuedMessages["steering"], "followUp": queuedMessages["followUp"]}
}

func (client *Client) appendQueuedMessagesEventLocked() {
	client.appendGatewayEventLocked(client.queuedMessagesEventLocked())
}

func (client *Client) updateExtensionUILocked(response map[string]any) {
	if response["type"] != "extension_ui_request" {
		return
	}
	client.pruneExpiredDialogsLocked()
	switch response["method"] {
	case "select", "confirm", "input", "editor":
		id := stringValue(response["id"])
		if id == "" || len(id) > 512 {
			return
		}
		if existing := client.pendingDialogs[id]; existing != nil && existing.answering {
			return
		}
		dialog := &extensionDialog{event: boundedExtensionUIEvent(response)}
		if timeout, ok := numberValue(response["timeout"]); ok && timeout > 0 {
			dialog.expiresAt = client.now().Add(time.Duration(timeout * float64(time.Millisecond)))
		}
		client.pendingDialogs[id] = dialog
		client.pendingDialogOrder = touchOrder(client.pendingDialogOrder, id)
		for len(client.pendingDialogOrder) > MaxExtensionUIItems {
			client.pendingDialogOrder = evictOldest(client.pendingDialogOrder, client.pendingDialogs)
		}
	case "setStatus":
		key := stringValue(response["statusKey"])
		if key == "" || len(key) > 512 {
			return
		}
		if response["statusText"] == nil || response["statusText"] == "" {
			delete(client.extensionStatuses, key)
			client.extensionStatusOrder = removeOrder(client.extensionStatusOrder, key)
		} else {
			client.extensionStatuses[key] = boundedExtensionUIEvent(response)
			client.extensionStatusOrder = touchOrder(client.extensionStatusOrder, key)
			for len(client.extensionStatusOrder) > MaxExtensionUIItems {
				client.extensionStatusOrder = evictOldest(client.extensionStatusOrder, client.extensionStatuses)
			}
		}
	case "setWidget":
		key := stringValue(response["widgetKey"])
		if key == "" || len(key) > 512 {
			return
		}
		if _, ok := response["widgetLines"].([]any); ok {
			client.extensionWidgets[key] = boundedExtensionUIEvent(response)
			client.extensionWidgetOrder = touchOrder(client.extensionWidgetOrder, key)
			for len(client.extensionWidgetOrder) > MaxExtensionUIItems {
				client.extensionWidgetOrder = evictOldest(client.extensionWidgetOrder, client.extensionWidgets)
			}
		} else {
			delete(client.extensionWidgets, key)
			client.extensionWidgetOrder = removeOrder(client.extensionWidgetOrder, key)
		}
	case "setTitle":
		if response["title"] == nil {
			client.extensionTitle = nil
		} else {
			client.extensionTitle = boundedExtensionUIEvent(response)
		}
	}
	client.boundExtensionUISnapshotLocked()
}

func boundedStringArray(value any, maxCount, maxBytes int) []string {
	raw, _ := value.([]any)
	result := make([]string, 0, min(len(raw), maxCount))
	used := 2
	for _, item := range raw {
		text, ok := item.(string)
		if !ok {
			continue
		}
		text = boundedText(text, MaxSnapshotStringBytes)
		itemBytes := jsonSize(text)
		if len(result) > 0 {
			itemBytes++
		}
		if len(result) >= maxCount || used+itemBytes > maxBytes {
			break
		}
		result = append(result, text)
		used += itemBytes
	}
	return result
}

func boundedExtensionUIEvent(response map[string]any) map[string]any {
	result := map[string]any{"type": "extension_ui_request", "method": response["method"]}
	copyString := func(key string, limit int) {
		if value, ok := response[key].(string); ok {
			result[key] = boundedText(value, limit)
		}
	}
	for _, key := range []string{"id", "statusKey", "widgetKey", "widgetPlacement"} {
		copyString(key, 512)
	}
	for _, key := range []string{"title", "message", "placeholder", "value", "statusText"} {
		copyString(key, MaxSnapshotStringBytes/4)
	}
	// A shortened draft would be submitted back damaged, so it is kept whole or dropped by the item limit below.
	if prefill, ok := response["prefill"].(string); ok {
		result["prefill"] = prefill
	}
	if timeout, ok := numberValue(response["timeout"]); ok {
		result["timeout"] = timeout
	}
	if options, ok := response["options"].([]any); ok {
		values := make([]any, 0, min(len(options), 16))
		for _, option := range options {
			if text, ok := option.(string); ok && len(values) < 16 {
				values = append(values, boundedText(text, 512))
			}
		}
		result["options"] = values
	}
	if lines, ok := response["widgetLines"].([]any); ok {
		values := make([]any, 0, min(len(lines), 16))
		for _, line := range lines {
			if text, ok := line.(string); ok && len(values) < 16 {
				values = append(values, boundedText(text, 512))
			}
		}
		result["widgetLines"] = values
	}
	for _, key := range []string{"confirmed", "cancelled"} {
		if value, ok := response[key].(bool); ok {
			result[key] = value
		}
	}
	if jsonSize(result) > MaxExtensionUIItemBytes {
		for _, key := range []string{"prefill", "message", "value", "placeholder", "title", "options", "widgetLines"} {
			delete(result, key)
			if jsonSize(result) <= MaxExtensionUIItemBytes {
				break
			}
		}
	}
	return result
}

func touchOrder(order []string, key string) []string {
	return append(removeOrder(order, key), key)
}

func removeOrder(order []string, key string) []string {
	for index, candidate := range order {
		if candidate == key {
			return append(order[:index], order[index+1:]...)
		}
	}
	return order
}

func evictOldest[T any](order []string, values map[string]T) []string {
	if len(order) == 0 {
		return order
	}
	delete(values, order[0])
	return order[1:]
}

func (client *Client) boundExtensionUISnapshotLocked() {
	for client.extensionUIBytesLocked() > MaxExtensionUISnapshotBytes {
		switch {
		case len(client.pendingDialogOrder) > 0:
			client.pendingDialogOrder = evictOldest(client.pendingDialogOrder, client.pendingDialogs)
		case len(client.extensionStatusOrder) > 0:
			client.extensionStatusOrder = evictOldest(client.extensionStatusOrder, client.extensionStatuses)
		case len(client.extensionWidgetOrder) > 0:
			client.extensionWidgetOrder = evictOldest(client.extensionWidgetOrder, client.extensionWidgets)
		case client.extensionTitle != nil:
			client.extensionTitle = nil
		default:
			return
		}
	}
}

func (client *Client) extensionUIBytesLocked() int {
	bytes := jsonSize(client.extensionTitle) + 128
	for _, dialog := range client.pendingDialogs {
		bytes += jsonSize(dialog.event)
	}
	for _, status := range client.extensionStatuses {
		bytes += jsonSize(status)
	}
	for _, widget := range client.extensionWidgets {
		bytes += jsonSize(widget)
	}
	return bytes
}

func (client *Client) pruneExpiredDialogsLocked() {
	now := client.now()
	for id, dialog := range client.pendingDialogs {
		if !dialog.expiresAt.IsZero() && !dialog.expiresAt.After(now) {
			delete(client.pendingDialogs, id)
			client.pendingDialogOrder = removeOrder(client.pendingDialogOrder, id)
		}
	}
}
func (client *Client) snapshotDialogLocked(dialog *extensionDialog) map[string]any {
	if dialog.expiresAt.IsZero() {
		return dialog.event
	}
	result := cloneMap(dialog.event)
	remaining := dialog.expiresAt.Sub(client.now())
	if remaining < 0 {
		remaining = 0
	}
	result["timeout"] = int64(math.Ceil(float64(remaining) / float64(time.Millisecond)))
	return result
}
func (client *Client) eventForDeliveryLocked(event map[string]any) map[string]any {
	event = client.extensionUIEventForDeliveryLocked(event)
	if event != nil && event["type"] == "bash_update" {
		// Once the command ends, its final event carries the output instead.
		if stringValue(event["bashId"]) != client.activeBashID {
			return nil
		}
		result := cloneMap(event)
		result["output"] = client.activeBashOutput
		return result
	}
	if event == nil || event["type"] != "message_update" || event["message"] != nil {
		return event
	}
	partial := client.assistantStream.partialMessage()
	if partial == nil {
		return event
	}
	result := cloneMap(event)
	result["gatewayPartialMessage"] = partial
	return result
}
func (client *Client) extensionUIEventForDeliveryLocked(event map[string]any) map[string]any {
	if event["type"] != "extension_ui_request" {
		return event
	}
	method := stringValue(event["method"])
	if method != "select" && method != "confirm" && method != "input" && method != "editor" {
		return event
	}
	dialog := client.pendingDialogs[stringValue(event["id"])]
	if dialog == nil || dialog.answering {
		return nil
	}
	return client.snapshotDialogLocked(dialog)
}

func (client *Client) updateAssistantStreamLocked(response map[string]any) {
	switch response["type"] {
	case "agent_start", "agent_end", "agent_settled":
		client.assistantStream = nil
		client.activeAssistantEvent = nil
	case "message_start":
		message, _ := response["message"].(map[string]any)
		if message["role"] == "assistant" {
			limit := min(MaxAssistantPartialMessageBytes, client.eventBufferBytes, client.fallbackRPCLineBytes)
			client.assistantStream = newAssistantStreamState(message, limit)
			client.activeAssistantEvent = map[string]any{"type": "message_start"}
			if jsonSize(message) <= limit {
				client.activeAssistantEvent["message"] = message
			}
		}
	case "message_update":
		if client.assistantStream == nil {
			return
		}
		event, _ := response["assistantMessageEvent"].(map[string]any)
		phase := map[string]any{"type": boundedText(stringValue(event["type"]), 256)}
		if index, ok := assistantContentIndex(event["contentIndex"]); ok {
			phase["contentIndex"] = index
		}
		client.activeAssistantEvent = map[string]any{"type": "message_update", "assistantMessageEvent": phase}
		if message := response["message"]; message != nil {
			if jsonSize(message) <= client.assistantStream.maxBytes {
				client.activeAssistantEvent["message"] = message
			} else {
				// Keep the phase, but never project stale deltas for an oversized cumulative message.
				client.assistantStream.disabled = true
				client.assistantStream.parts = nil
			}
		} else {
			client.assistantStream.apply(event)
		}
	case "message_end":
		message, _ := response["message"].(map[string]any)
		if message["role"] == "assistant" {
			client.assistantStream = nil
			client.activeAssistantEvent = nil
		}
	}
}

var bridgeKey = regexp.MustCompile(`(?i)^(?:` + strings.Join(internalCommandNames, "|") + `):[a-f0-9]+$`)

func internalBridgeStatusKey(response map[string]any) string {
	if response["type"] != "extension_ui_request" || response["method"] != "setStatus" {
		return ""
	}
	key := stringValue(response["statusKey"])
	if bridgeKey.MatchString(key) {
		return key
	}
	return ""
}

func replayCoalesceKey(response map[string]any) string {
	switch response["type"] {
	case "message_update":
		return "message_update"
	case "tool_execution_update":
		id := stringValue(response["toolCallId"])
		if id != "" && len(id) <= MaxActiveToolSnapshotIDBytes {
			return "tool_update:" + id
		}
	}
	return ""
}
func (client *Client) discardSupersededLocked(response map[string]any) {
	switch response["type"] {
	case "message_start", "message_end":
		client.removeCoalescedLocked("message_update")
	case "tool_execution_start", "tool_execution_end":
		id := stringValue(response["toolCallId"])
		if id != "" {
			client.removeCoalescedLocked("tool_update:" + id)
		}
	case "agent_end":
		for key := range client.coalesced {
			// A shell command runs apart from the agent.
			if key != "bash_update" {
				client.removeCoalescedLocked(key)
			}
		}
	}
}
func (client *Client) appendReplayLocked(event map[string]any, size int, key string) {
	if key != "" {
		client.removeCoalescedLocked(key)
	}
	entry := replayEntry{sequence: client.eventSequence, event: event, bytes: size, key: key}
	client.events = append(client.events, entry)
	client.eventBufferSize += size
	if key != "" {
		client.coalesced[key] = &client.events[len(client.events)-1]
	}
	for len(client.events) > client.eventBufferLimit || client.eventBufferSize > client.eventBufferBytes {
		removed := client.events[0]
		client.events = client.events[1:]
		client.eventBufferSize -= removed.bytes
		if removed.sequence > client.eventReplayFloor {
			client.eventReplayFloor = removed.sequence
		}
		if removed.key != "" {
			delete(client.coalesced, removed.key)
		}
		client.rebuildCoalescedPointersLocked()
	}
}
func (client *Client) removeCoalescedLocked(key string) {
	if key == "" {
		return
	}
	target := client.coalesced[key]
	if target == nil {
		return
	}
	for index := range client.events {
		if client.events[index].sequence == target.sequence {
			client.eventBufferSize -= client.events[index].bytes
			client.events = append(client.events[:index], client.events[index+1:]...)
			break
		}
	}
	delete(client.coalesced, key)
	client.rebuildCoalescedPointersLocked()
}
func (client *Client) rebuildCoalescedPointersLocked() {
	for key := range client.coalesced {
		delete(client.coalesced, key)
	}
	for index := range client.events {
		if key := client.events[index].key; key != "" {
			client.coalesced[key] = &client.events[index]
		}
	}
}
func (client *Client) discardReplayLocked() {
	client.events = nil
	client.coalesced = make(map[string]*replayEntry)
	client.eventBufferSize = 0
	client.eventReplayFloor = client.eventSequence
}

func (client *Client) updateActiveToolsLocked(response map[string]any, serializedBytes int) {
	if response["type"] == "agent_start" || response["type"] == "agent_end" || response["type"] == "agent_settled" {
		client.activeToolEvents = make(map[string]map[string]any)
		client.activeToolOrder = nil
		return
	}
	id := stringValue(response["toolCallId"])
	if id == "" || len(id) > MaxActiveToolSnapshotIDBytes {
		return
	}
	if response["type"] == "tool_execution_end" {
		if response["toolName"] == snapshotToolName {
			isNew := client.activeToolEvents[id] == nil
			if isNew && len(client.activeToolEvents) >= MaxActiveToolSnapshots {
				return
			}
			if snapshot := boundedActiveToolEvent(response, serializedBytes); snapshot != nil {
				client.activeToolEvents[id] = snapshot
				if isNew {
					client.activeToolOrder = append(client.activeToolOrder, id)
				}
			}
		} else {
			delete(client.activeToolEvents, id)
			client.activeToolOrder = removeOrder(client.activeToolOrder, id)
		}
		return
	}
	if response["type"] == "tool_execution_start" || response["type"] == "tool_execution_update" {
		isNew := client.activeToolEvents[id] == nil
		if isNew && len(client.activeToolEvents) >= MaxActiveToolSnapshots {
			for _, completedID := range client.activeToolOrder {
				if event := client.activeToolEvents[completedID]; event != nil && event["type"] == "tool_execution_end" {
					delete(client.activeToolEvents, completedID)
					client.activeToolOrder = removeOrder(client.activeToolOrder, completedID)
					break
				}
			}
			if len(client.activeToolEvents) >= MaxActiveToolSnapshots {
				return
			}
		}
		if snapshot := boundedActiveToolEvent(response, serializedBytes); snapshot != nil {
			client.activeToolEvents[id] = snapshot
			if isNew {
				client.activeToolOrder = append(client.activeToolOrder, id)
			}
		}
	}
}
func (client *Client) boundedReplayEvent(response map[string]any, serializedBytes int) (map[string]any, int) {
	if event, changed := replayEventWithoutDuplicateImages(response); changed {
		response = event
		serializedBytes = jsonSize(response)
	}
	if response["type"] != "tool_execution_update" || response["toolName"] != snapshotToolName || serializedBytes <= MaxActiveToolSnapshotBytes {
		return response, serializedBytes
	}
	event := boundedActiveToolEvent(response, serializedBytes)
	if event == nil {
		return nil, 0
	}
	return event, jsonSize(event)
}

func replayEventWithoutDuplicateImages(response map[string]any) (map[string]any, bool) {
	containerKey := ""
	messagesKey := ""
	switch response["type"] {
	case "tool_execution_end":
		containerKey = "result"
	case "message_start":
		message, _ := response["message"].(map[string]any)
		if message["role"] == "toolResult" {
			containerKey = "message"
		}
	case "turn_end":
		messagesKey = "toolResults"
	case "agent_end":
		messagesKey = "messages"
	}
	if containerKey != "" {
		container, _ := response[containerKey].(map[string]any)
		content, changed := replayContentWithoutImages(container["content"])
		if !changed {
			return response, false
		}
		event := cloneMap(response)
		container = cloneMap(container)
		container["content"] = content
		event[containerKey] = container
		return event, true
	}
	if messagesKey == "" {
		return response, false
	}
	messages, _ := response[messagesKey].([]any)
	compacted := append([]any(nil), messages...)
	changed := false
	for index, value := range messages {
		message, _ := value.(map[string]any)
		if message["role"] != "toolResult" {
			continue
		}
		content, contentChanged := replayContentWithoutImages(message["content"])
		if !contentChanged {
			continue
		}
		message = cloneMap(message)
		message["content"] = content
		compacted[index] = message
		changed = true
	}
	if !changed {
		return response, false
	}
	event := cloneMap(response)
	event[messagesKey] = compacted
	return event, true
}

func replayContentWithoutImages(value any) ([]any, bool) {
	content, _ := value.([]any)
	filtered := make([]any, 0, len(content))
	changed := false
	for _, part := range content {
		record, _ := part.(map[string]any)
		if record["type"] == "image" {
			changed = true
			continue
		}
		filtered = append(filtered, part)
	}
	return filtered, changed
}

func boundedActiveToolEvent(response map[string]any, serializedBytes int) map[string]any {
	if serializedBytes <= MaxActiveToolSnapshotBytes {
		return response
	}
	result, _ := response[toolExecutionResultKey(response)].(map[string]any)
	if response["toolName"] != snapshotToolName {
		snapshot := map[string]any{
			"type": response["type"], "toolCallId": response["toolCallId"],
			"toolName": boundedText(stringValue(response["toolName"]), 256), "gatewayTimestamp": response["gatewayTimestamp"],
		}
		if args, ok := response["args"].(map[string]any); ok {
			snapshot["args"] = compactValues(args)
		}
		if result != nil {
			snapshot[toolExecutionResultKey(response)] = map[string]any{"content": compactContent(result["content"])}
		}
		if jsonSize(snapshot) <= MaxActiveToolSnapshotBytes {
			return snapshot
		}
		return nil
	}
	details, _ := result["details"].(map[string]any)
	if _, tools := details["tools"].([]any); tools {
		if _, usage := details["usage"].(map[string]any); usage {
			snapshot := generalSubagentSnapshot(response, result, details)
			if jsonSize(snapshot) <= MaxActiveToolSnapshotBytes {
				return snapshot
			}
		}
	}
	fallback := subagentFallbackSnapshot(response, result)
	if jsonSize(fallback) <= MaxActiveToolSnapshotBytes {
		return fallback
	}
	return nil
}
func generalSubagentSnapshot(response, result, details map[string]any) map[string]any {
	compact := map[string]any{}
	for key, limit := range map[string]int{"task": activeToolSnapshotTextBytes, "model": 512, "status": 256, "streamingText": activeToolSnapshotTextBytes} {
		if details[key] != nil {
			compact[key] = boundedText(fmt.Sprint(details[key]), limit)
		}
	}
	if tools, ok := details["tools"].([]any); ok {
		start := max(0, len(tools)-activeToolSnapshotToolLimit)
		values := []any{}
		for _, raw := range tools[start:] {
			if tool, ok := raw.(map[string]any); ok {
				item := map[string]any{}
				if tool["name"] != nil {
					item["name"] = boundedText(fmt.Sprint(tool["name"]), 256)
				}
				if args, ok := tool["args"].(map[string]any); ok {
					item["args"] = compactValues(args)
				}
				if tool["status"] != nil {
					item["status"] = boundedText(fmt.Sprint(tool["status"]), 256)
				}
				if tool["output"] != nil {
					item["output"] = boundedText(fmt.Sprint(tool["output"]), activeToolSnapshotOutputBytes)
				}
				values = append(values, item)
			}
		}
		compact["tools"] = values
	}
	if texts, ok := details["textItems"].([]any); ok && len(texts) > 0 {
		compact["textItems"] = []any{boundedText(fmt.Sprint(texts[len(texts)-1]), activeToolSnapshotTextBytes)}
	}
	if usage, ok := details["usage"].(map[string]any); ok {
		compact["usage"] = compactValues(usage)
	}
	return subagentSnapshotEvent(response, map[string]any{"content": compactContent(result["content"]), "details": compact})
}
func compactContent(raw any) []any {
	values, _ := raw.([]any)
	if len(values) == 0 {
		return []any{}
	}
	part, _ := values[len(values)-1].(map[string]any)
	if part["type"] != "text" {
		return []any{}
	}
	return []any{map[string]any{"type": "text", "text": boundedText(stringValue(part["text"]), activeToolSnapshotTextBytes)}}
}
func compactValues(values map[string]any) map[string]any {
	result := map[string]any{}
	count := 0
	for key, value := range values {
		if count >= 12 {
			break
		}
		switch typed := value.(type) {
		case string:
			result[key] = boundedText(typed, 512)
		case float64:
			if !math.IsInf(typed, 0) && !math.IsNaN(typed) {
				result[key] = typed
			}
		case nil, bool, json.Number:
			result[key] = typed
		case int, int64:
			result[key] = typed
		}
		count++
	}
	return result
}
func subagentFallbackSnapshot(response, result map[string]any) map[string]any {
	content := compactContent(result["content"])
	text := ""
	if len(content) > 0 {
		text = stringValue(content[0].(map[string]any)["text"])
	}
	if text == "" {
		if response["type"] != "tool_execution_end" {
			text = "Subagent is still running…"
		} else if isError, _ := response["isError"].(bool); isError {
			text = "Subagent failed"
		} else {
			text = "Subagent completed"
		}
	}
	return subagentSnapshotEvent(response, map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}})
}
func toolExecutionResultKey(response map[string]any) string {
	if response["type"] == "tool_execution_end" {
		return "result"
	}
	return "partialResult"
}
func subagentSnapshotEvent(response, result map[string]any) map[string]any {
	snapshot := map[string]any{"type": response["type"], "toolCallId": response["toolCallId"], "toolName": snapshotToolName, toolExecutionResultKey(response): result}
	if response["isError"] != nil {
		snapshot["isError"] = response["isError"]
	}
	if response["gatewayTimestamp"] != nil {
		snapshot["gatewayTimestamp"] = response["gatewayTimestamp"]
	}
	return snapshot
}
func boundedText(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	omission := "\n…\n"
	available := limit - len(omission)
	head := validPrefix(value, available/2)
	tail := validSuffix(value, available-available/2)
	return head + omission + tail
}
func validPrefix(value string, limit int) string {
	if limit >= len(value) {
		return value
	}
	for limit > 0 && !utf8.ValidString(value[:limit]) {
		limit--
	}
	return value[:limit]
}
func validSuffix(value string, limit int) string {
	if limit >= len(value) {
		return value
	}
	start := len(value) - limit
	for start < len(value) && !utf8.ValidString(value[start:]) {
		start++
	}
	return value[start:]
}

func (client *Client) updateBusyStateLocked(response map[string]any) {
	typeName := stringValue(response["type"])
	when := time.UnixMilli(int64(numberOrZero(response["gatewayTimestamp"])))
	switch typeName {
	case "agent_start":
		client.agentRunning = true
		client.settledAt = nil
		client.busy = true
		if client.busySince == nil {
			client.busySince = &when
		}
	case "compaction_start":
		client.compacting = true
		if client.compactingSince == nil {
			client.compactingSince = &when
		}
		client.busy = true
		if client.busySince == nil {
			copy := *client.compactingSince
			client.busySince = &copy
		}
	case "turn_start":
		client.busy = true
		if client.busySince == nil {
			client.busySince = &when
		}
	case "turn_end":
		if !client.agentRunning {
			client.busy = false
			client.busySince = nil
		}
	case "agent_settled":
		client.agentRunning = false
		client.completedBashEvents = make(map[string]map[string]any)
		client.completedBashOrder = nil
		client.settledAt = &when
		client.busy = false
		client.busySince = nil
	case "compaction", "compaction_end":
		client.compacting = false
		client.compactingSince = nil
		if !client.agentRunning {
			client.busy = false
			client.busySince = nil
		}
	}
}
func (client *Client) busySinceLocked() *time.Time {
	if client.busySince == nil {
		return client.activeBashStartedAt
	}
	if client.activeBashStartedAt == nil || client.busySince.Before(*client.activeBashStartedAt) {
		return client.busySince
	}
	return client.activeBashStartedAt
}

func (client *Client) Bash(ctx context.Context, command string, exclude bool) (response map[string]any, err error) {
	token := &bashToken{id: randomID("bash-"), command: command, excludeFromContext: exclude, startedAt: client.clock()}
	client.mu.Lock()
	if client.reloading {
		client.mu.Unlock()
		return nil, agent.ErrOperationPending
	}
	if client.activeBashToken != nil {
		client.mu.Unlock()
		return nil, ErrBashAlreadyRunning
	}
	client.activeBashToken = token
	client.mu.Unlock()
	defer func() {
		client.mu.Lock()
		if client.activeBashToken == token {
			client.clearActiveBashLocked()
		}
		client.mu.Unlock()
	}()
	payload := map[string]any{"command": command}
	if exclude {
		payload["excludeFromContext"] = true
	}
	response, err = client.request(ctx, "bash", token.id, payload, 0, func() { client.startBash(token) })
	if err != nil {
		if token.started {
			client.completeBash(token, "bash_error", "error", err.Error())
			return nil, &BashRequestError{BashID: token.id, Err: err}
		}
		return nil, err
	}
	if response["success"] == true {
		client.completeBash(token, "bash_end", "result", response["data"])
	} else {
		message := stringValue(response["error"])
		if message == "" {
			message = "Bash command failed"
		}
		client.completeBash(token, "bash_error", "error", message)
	}
	return response, nil
}
func (client *Client) startBash(token *bashToken) {
	client.mu.Lock()
	defer client.mu.Unlock()
	if token.started {
		return
	}
	token.started = true
	if client.activeBashToken == token {
		client.activeBashID = token.id
		client.activeBashCommand = token.command
		client.activeBashExclude = token.excludeFromContext
		started := token.startedAt
		client.activeBashStartedAt = &started
	}
	client.appendGatewayEventLocked(map[string]any{"type": "bash_start", "bashId": token.id, "command": token.command, "excludeFromContext": token.excludeFromContext, "gatewayTimestamp": token.startedAt.UnixMilli()})
	if client.activeBashToken == token && client.activeBashOutput != "" {
		client.appendBashUpdateLocked()
	}
}

// appendBashUpdateLocked replaces the running command's update in the replay. The update gets the output so far when
// it is delivered.
func (client *Client) appendBashUpdateLocked() {
	update := map[string]any{"type": "bash_update", "bashId": client.activeBashID, "command": client.activeBashCommand, "excludeFromContext": client.activeBashExclude, "gatewayTimestamp": client.activeBashStartedAt.UnixMilli()}
	client.eventSequence++
	client.appendReplayLocked(update, jsonSize(update), "bash_update")
}
func (client *Client) completeBash(token *bashToken, typeName, valueKey string, value any) {
	client.mu.Lock()
	defer client.mu.Unlock()
	active := client.activeBashToken == token
	id := token.id
	if active {
		id = client.activeBashID
		client.clearActiveBashLocked()
	}
	event := map[string]any{"type": typeName, "bashId": id, "command": token.command, "excludeFromContext": token.excludeFromContext, valueKey: value, "startedAt": token.startedAt.UnixMilli(), "gatewayTimestamp": client.clock().UnixMilli()}
	if active && client.agentRunning {
		client.completedBashEvents[id] = event
		client.completedBashOrder = append(client.completedBashOrder, id)
		for len(client.completedBashOrder) > MaxCompletedBashEvents {
			delete(client.completedBashEvents, client.completedBashOrder[0])
			client.completedBashOrder = client.completedBashOrder[1:]
		}
	}
	client.appendGatewayEventLocked(event)
}
func (client *Client) clearActiveBashLocked() {
	client.activeBashToken = nil
	client.activeBashID = ""
	client.activeBashCommand = ""
	client.activeBashExclude = false
	client.activeBashStartedAt = nil
	client.activeBashOutput = ""
}
func (client *Client) appendGatewayEventLocked(event map[string]any) {
	client.eventSequence++
	client.appendReplayLocked(event, jsonSize(event), "")
}

// handBackLocked shows that Pi refused a prompt that has left the editor, and puts it back there with its images, as
// Stop does with the messages queued behind a turn.
func (client *Client) handBackLocked(payload map[string]any, message string) {
	images := []map[string]any{}
	if attached, ok := payload["images"].([]agent.PromptImage); ok {
		for _, image := range attached {
			images = append(images, map[string]any{"src": image.Src, "mimeType": image.MIMEType})
		}
	}
	client.appendGatewayEventLocked(map[string]any{"type": "prompt_refused", "error": message, "editorText": payload["message"], "keepDraft": payload["keepDraft"] == true, "images": images, "agentRunning": client.agentRunning, "gatewayTimestamp": client.clock().UnixMilli()})
}

func (client *Client) waitForCompactionFlush(ctx context.Context, deadline time.Time) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		retry := false
		client.mu.Lock()
		if !client.compacting && !client.flushingCompactionFollowUps && len(client.compactionFollowUps) > 0 {
			retry = true
			client.flushingCompactionFollowUps = true
			client.compactionFlushDeadline = client.now().Add(client.requestTimeout)
		}
		waiting := client.flushingCompactionFollowUps || (client.compacting && len(client.compactionFollowUps) > 0)
		client.mu.Unlock()
		if retry {
			go client.flushCompactionPrompts(false)
		}
		if !waiting {
			return nil
		}
		remaining := deadline.Sub(client.now())
		if remaining <= 0 {
			return &agent.RequestTimeoutError{Command: "prompt"}
		}
		timer := time.NewTimer(remaining)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-client.readerDone:
			timer.Stop()
			return agent.ErrProcessExited
		case <-timer.C:
			return &agent.RequestTimeoutError{Command: "prompt"}
		case <-ticker.C:
			timer.Stop()
		}
	}
}
func (client *Client) flushCompactionPrompts(compactionWillRetry bool) {
	for {
		client.mu.Lock()
		deadline := client.compactionFlushDeadline
		client.mu.Unlock()
		if err := client.acquireQueueLane(context.Background(), deadline, "prompt"); err != nil {
			client.mu.Lock()
			if isTimeout(err) && client.compactionFlushDeadline.After(deadline) {
				client.mu.Unlock()
				continue
			}
			client.flushingCompactionFollowUps = false
			client.mu.Unlock()
			return
		}
		client.mu.Lock()
		deadline = client.compactionFlushDeadline
		if len(client.compactionFollowUps) == 0 {
			client.flushingCompactionFollowUps = false
			client.mu.Unlock()
			client.queueLane <- struct{}{}
			return
		}
		// Only detach the handoff protected by queueLane. ClearQueue can
		// discard every remaining message between handoffs.
		payload := client.compactionFollowUps[0]
		client.compactionFollowUps[0] = nil
		client.compactionFollowUps = client.compactionFollowUps[1:]
		client.appendQueuedMessagesEventLocked()
		client.mu.Unlock()

		command := "prompt"
		value := payload
		if compactionWillRetry {
			command = "steer"
			if payload["streamingBehavior"] == "followUp" {
				command = "follow_up"
			}
			value = cloneMap(payload)
			delete(value, "streamingBehavior")
		}
		var response map[string]any
		var err error
		if remaining := deadline.Sub(client.now()); remaining > 0 {
			response, err = client.promptRequest(context.Background(), command, value, remaining, false)
		} else {
			err = &agent.RequestTimeoutError{Command: command}
		}
		var timeout *agent.RequestTimeoutError
		// A prompt that Pi refuses leaves the queue, as one sent at once would fail, and goes back to the editor.
		drop := err == nil || (errors.As(err, &timeout) && timeout.Accepted)
		client.mu.Lock()
		// readerStopped may already have discarded the queue and its counters.
		if client.compactionFollowUpCount > 0 {
			if drop {
				client.compactionFollowUpCount--
				client.compactionFollowUpBytes -= promptPayloadSize(payload)
				if err == nil && response["success"] != true {
					client.handBackLocked(payload, "Failed to send queued message: "+stringValue(response["error"]))
				}
			} else {
				client.compactionFollowUps = append([]map[string]any{payload}, client.compactionFollowUps...)
				client.appendQueuedMessagesEventLocked()
			}
		}
		stop := err != nil || len(client.compactionFollowUps) == 0
		if stop {
			client.flushingCompactionFollowUps = false
		}
		client.mu.Unlock()
		client.queueLane <- struct{}{}
		// After the flush has moved on, so that the observer sees whether Pi still has prompts to take.
		if err == nil && client.eventObserver != nil {
			client.eventObserver(client, response)
		}
		if stop {
			return
		}
	}
}

func (client *Client) ExtensionUIResponse(ctx context.Context, id string, value *string, confirmed *bool, cancelled bool) (map[string]any, error) {
	command := map[string]any{"type": "extension_ui_response", "id": id}
	if cancelled {
		command["cancelled"] = true
	} else if confirmed != nil {
		command["confirmed"] = *confirmed
	} else if value != nil {
		command["value"] = *value
	} else {
		command["value"] = ""
	}
	client.mu.Lock()
	client.pruneExpiredDialogsLocked()
	dialog := client.pendingDialogs[id]
	if dialog != nil && !dialog.answering {
		dialog.answering = true
	} else {
		dialog = nil
	}
	client.mu.Unlock()
	if dialog == nil {
		return map[string]any{"type": "response", "command": "extension_ui_response", "success": false, "error": "Extension UI request is no longer pending"}, nil
	}
	deadline := client.now().Add(client.requestTimeout)
	if err := client.writeCommand(ctx, command, "extension_ui_response", deadline); err != nil {
		client.mu.Lock()
		if client.pendingDialogs[id] == dialog {
			dialog.answering = false
			client.eventSequence++
			client.appendReplayLocked(dialog.event, jsonSize(dialog.event), "")
		}
		client.mu.Unlock()
		return nil, err
	}
	client.mu.Lock()
	delete(client.pendingDialogs, id)
	client.pendingDialogOrder = removeOrder(client.pendingDialogOrder, id)
	client.mu.Unlock()
	return map[string]any{"type": "response", "command": "extension_ui_response", "success": true}, nil
}

func (client *Client) TreeSnapshot(ctx context.Context, filter string) (map[string]any, error) {
	payload := map[string]any{}
	if filter != "" {
		payload["filter"] = filter
	}
	return client.extensionRequest(ctx, "gripi_tree_snapshot", payload, client.treeBridgeTimeout, "Session tree request timed out")
}
func (client *Client) TreeLeaf(ctx context.Context) (map[string]any, error) {
	return client.extensionRequest(ctx, "gripi_tree_leaf", map[string]any{}, client.treeBridgeTimeout, "Session tree request timed out")
}
func (client *Client) ScopedModels(ctx context.Context) (map[string]any, error) {
	return client.extensionRequest(ctx, "gripi_scoped_models", map[string]any{}, client.treeBridgeTimeout, "Scoped models request timed out")
}

func (client *Client) SaveDefaultModel(ctx context.Context, provider, modelID string) (map[string]any, error) {
	return client.extensionRequest(ctx, "gripi_save_default", map[string]any{"provider": provider, "id": modelID}, client.requestTimeout, "Saving the default model timed out")
}

// History returns the latest entries of the current branch, without image data, from Gripi's extension. It reads a
// session that Pi keeps only in memory.
func (client *Client) History(ctx context.Context) (map[string]any, error) {
	return client.extensionRequest(ctx, "gripi_history", map[string]any{}, client.treeBridgeTimeout, "Session history request timed out")
}
func (client *Client) HistoryImage(ctx context.Context, entryID string, index int) (map[string]any, error) {
	payload := map[string]any{"entryId": entryID, "index": index}
	return client.extensionRequest(ctx, "gripi_history_image", payload, client.treeBridgeTimeout, "Session history request timed out")
}

// SaveSession has Gripi's extension write a session that Pi keeps only in memory to a new file at path.
func (client *Client) SaveSession(ctx context.Context, path string) (map[string]any, error) {
	return client.extensionRequest(ctx, "gripi_save_session", map[string]any{"path": path}, client.requestTimeout, "Session save timed out")
}
func (client *Client) NavigateTree(ctx context.Context, entryID, summary, instructions string) (map[string]any, error) {
	payload := map[string]any{"entryId": entryID, "summary": summary}
	if instructions != "" {
		payload["customInstructions"] = instructions
	}
	return client.extensionRequest(ctx, "gripi_tree_navigate", payload, LongRequestTimeout, "Extension command timed out")
}
func (client *Client) SetTreeLabel(ctx context.Context, entryID, label string) (map[string]any, error) {
	label = strings.TrimSpace(label)
	payload := map[string]any{"entryId": entryID, "label": nil}
	if label != "" {
		payload["label"] = label
	}
	return client.extensionRequest(ctx, "gripi_tree_label", payload, client.requestTimeout, "Extension command timed out")
}
func (client *Client) extensionRequest(ctx context.Context, command string, payload map[string]any, timeout time.Duration, timeoutMessage string) (map[string]any, error) {
	requestID := randomID("")
	key := command + ":" + requestID
	encoded, _ := marshalJSON(payload)
	message := "/" + command + " " + requestID + " " + base64.RawURLEncoding.EncodeToString(encoded)
	status := make(chan string, 1)
	client.mu.Lock()
	client.bridgePending[key] = status
	client.mu.Unlock()
	defer func() { client.mu.Lock(); delete(client.bridgePending, key); client.mu.Unlock() }()
	deadline := client.now().Add(timeout)
	response, err := client.request(ctx, "prompt", client.nextID("prompt"), map[string]any{"message": message}, timeout, nil)
	if err != nil {
		var timeoutErr *agent.RequestTimeoutError
		if errors.As(err, &timeoutErr) {
			return map[string]any{"success": false, "error": timeoutMessage}, nil
		}
		return nil, err
	}
	if response["success"] == false {
		return response, nil
	}
	remaining := deadline.Sub(client.now())
	if remaining <= 0 {
		return map[string]any{"success": false, "error": timeoutMessage}, nil
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case raw := <-status:
		var result map[string]any
		if json.Unmarshal([]byte(raw), &result) != nil {
			return mergeResponse(response, map[string]any{"success": false, "error": "Extension command returned an invalid response"}), nil
		}
		if result["ok"] != true {
			message := stringValue(result["error"])
			if message == "" {
				message = "Extension command failed"
			}
			return mergeResponse(response, map[string]any{"success": false, "error": message}), nil
		}
		delete(result, "ok")
		return mergeResponse(response, map[string]any{"data": result}), nil
	case <-timer.C:
		return map[string]any{"success": false, "error": timeoutMessage}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-client.readerDone:
		return nil, agent.ErrProcessExited
	}
}

func isTimeout(err error) bool { var target *agent.RequestTimeoutError; return errors.As(err, &target) }
func isNetTimeout(err error) bool {
	type timeout interface{ Timeout() bool }
	var target timeout
	return errors.As(err, &target) && target.Timeout()
}
func marshalJSON(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'}), nil
}
func jsonSize(value any) int { encoded, _ := marshalJSON(value); return len(encoded) }
func promptPayloadSize(payload map[string]any) int {
	images, _ := payload["images"].([]agent.PromptImage)
	if len(images) == 0 {
		return jsonSize(payload)
	}
	copy := cloneMap(payload)
	delete(copy, "images")
	size := jsonSize(copy) + len(`,"images":[]`)
	for _, image := range images {
		size += base64.StdEncoding.EncodedLen(int(image.Size)) + len(image.MIMEType) + 48
	}
	return size
}
func cloneMap(value map[string]any) map[string]any {
	copy := make(map[string]any, len(value))
	for key, item := range value {
		copy[key] = item
	}
	return copy
}
func stringValue(value any) string { result, _ := value.(string); return result }
func stringArray(value any) []string {
	raw, _ := value.([]any)
	result := []string{}
	for _, item := range raw {
		if text, ok := item.(string); ok {
			result = append(result, text)
		}
	}
	return result
}
func numberValue(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case json.Number:
		value, err := typed.Float64()
		return value, err == nil
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	}
	return 0, false
}
func numberOrZero(value any) float64 { result, _ := numberValue(value); return result }
func copyTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}
func mergeResponse(response, extra map[string]any) map[string]any {
	result := cloneMap(response)
	for key, value := range extra {
		result[key] = value
	}
	return result
}
func randomID(prefix string) string {
	value := make([]byte, 16)
	if _, err := rand.Read(value); err == nil {
		return fmt.Sprintf("%s%x", prefix, value)
	}
	return fmt.Sprintf("%s%x", prefix, time.Now().UnixNano())
}
