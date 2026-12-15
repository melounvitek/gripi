package rpc

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/melounvitek/gripi/internal/agent"
)

func TestClientUsesNativeFakePiRPCWithoutRewritingSessionOnReads(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required")
	}
	repo, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	contents := `{"type":"session","version":3,"id":"rpc-test","timestamp":"2026-01-01T00:00:00Z","cwd":` + quoted(project) + `}` + "\n" +
		`{"type":"message","id":"entry-1","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":[{"type":"text","text":"before"}]}}` + "\n"
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(root, "fake.log")
	t.Setenv("GRIPI_E2E_FAKE_PI_LOG", logPath)
	t.Setenv("GRIPI_E2E_SESSIONS_ROOT", root)
	client, err := Start(path, "", []string{node, filepath.Join(repo, "e2e", "support", "fake_pi.mjs")}, filepath.Join(repo, "pi_extensions", "gripi-tree.ts"), nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	state, err := client.GetState(ctx)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := state["data"].(map[string]any)
	if data["sessionFile"] != path || data["thinkingLevel"] != "medium" {
		t.Fatalf("state = %#v", state)
	}
	entries, err := client.SessionEntriesAfter(ctx, "entry-1")
	if err != nil || !entries.Known || entries.LeafID != "entry-1" || len(entries.Entries) != 0 {
		t.Fatalf("entries = %#v, err = %v", entries, err)
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != contents {
		t.Fatalf("read-only RPC changed Pi JSONL: %v", err)
	}

	bashCursor := client.EventSequence()
	bashResponse, err := client.Bash(ctx, "printf fake", true)
	if err != nil || bashResponse["success"] != true {
		t.Fatalf("bash = %#v, %v", bashResponse, err)
	}
	bashEvents := client.EventsAfter(bashCursor).Events
	if !containsEvent(bashEvents, "bash_start") || !containsEvent(bashEvents, "bash_end") {
		t.Fatalf("bash events = %#v", bashEvents)
	}

	response, err := client.Prompt(ctx, "integration prompt", nil, false)
	if err != nil || response["success"] != true {
		t.Fatalf("prompt = %#v, %v", response, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	var batch EventBatch
	for time.Now().Before(deadline) {
		batch = client.EventsAfter(0)
		if containsEvent(batch.Events, "agent_settled") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, eventType := range []string{"agent_start", "message_start", "turn_start", "tool_execution_start", "tool_execution_end", "agent_end", "agent_settled"} {
		if !containsEvent(batch.Events, eventType) {
			t.Errorf("missing %s in %#v", eventType, eventTypes(batch.Events))
		}
	}
	if client.Busy() || client.AgentRunning() {
		t.Fatal("client remained busy after agent_settled")
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) == contents || !strings.Contains(string(after), `"role":"assistant"`) {
		t.Fatal("fake Pi did not perform its native append")
	}
	for _, line := range strings.Split(strings.TrimSpace(string(after)), "\n") {
		var value map[string]any
		if json.Unmarshal([]byte(line), &value) != nil {
			t.Fatalf("invalid native JSONL: %q", line)
		}
	}
}

func TestClientObservesStoredEventsAfterReleasingItsLock(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	t.Cleanup(func() { _ = stdinReader.Close() })
	stdoutReader, stdoutWriter := io.Pipe()
	observed := make(chan map[string]any, 1)
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{EventObserver: func(client *Client, event map[string]any) {
		_ = client.EventSequence()
		observed <- event
	}})
	t.Cleanup(func() { _ = client.Close() })

	if _, err := io.WriteString(stdoutWriter, `{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-observed:
		if event["type"] != "message_end" {
			t.Fatalf("observed event = %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("event observer was not called outside the client lock")
	}
}

func TestProcessClientPreservesFinalResponseBeforeImmediateExit(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required")
	}
	root := t.TempDir()
	script := filepath.Join(root, "exit-after-response.mjs")
	contents := `import readline from "node:readline"; const lines = readline.createInterface({ input: process.stdin }); lines.once("line", line => { const request = JSON.parse(line); process.stdout.end(JSON.stringify({ type: "response", id: request.id, command: request.type, success: true, data: { final: true } }) + "\n"); }); process.stdout.once("finish", () => process.exit(0));`
	if err := os.WriteFile(script, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	for iteration := 0; iteration < 20; iteration++ {
		client, err := Start(filepath.Join(root, "unused.jsonl"), "", []string{node, script}, script, nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, requestErr := client.GetState(context.Background())
		closeErr := client.Close()
		if requestErr != nil || response["success"] != true || closeErr != nil {
			t.Fatalf("iteration %d: response=%#v request=%v close=%v", iteration, response, requestErr, closeErr)
		}
	}
}

func TestQueueCompactionFollowUpPublishesMergedQueueState(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	nativeFollowUps := make([]any, MaxQueuedMessageCount/2)
	expectedFollowUps := make([]string, MaxQueuedMessageCount/2)
	for index := range nativeFollowUps {
		nativeFollowUps[index] = fmt.Sprintf("native %d", index)
		expectedFollowUps[index] = fmt.Sprintf("native %d", index)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "queue_update", "steering": []any{"adjust"}, "followUp": nativeFollowUps})
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 2)

	response, queued, err := client.QueueCompactionFollowUp(context.Background(), "after compaction", nil)
	if err != nil || !queued || response["queued"] != true {
		t.Fatalf("queued follow-up = %#v, %v, %v", response, queued, err)
	}
	waitSequence(t, client, 3)

	batch := client.EventsAfter(2)
	if len(batch.Events) != 1 || batch.Events[0]["type"] != "queue_update" {
		t.Fatalf("queue events = %#v", batch.Events)
	}
	if got := batch.Events[0]["steering"]; !reflect.DeepEqual(got, []string{"adjust"}) {
		t.Fatalf("steering queue = %#v", got)
	}
	expectedFollowUps = append(expectedFollowUps, "after compaction")
	if got := batch.Events[0]["followUp"]; !reflect.DeepEqual(got, expectedFollowUps) {
		t.Fatalf("follow-up queue = %#v", got)
	}

	snapshot := client.LiveSnapshot()
	if !reflect.DeepEqual(snapshot.QueuedMessages, map[string][]string{"steering": {"adjust"}, "followUp": expectedFollowUps}) {
		t.Fatalf("queued snapshot = %#v", snapshot.QueuedMessages)
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end"})
	waitSequence(t, client, 5)
	batch = client.EventsAfter(3)
	if len(batch.Events) != 2 || batch.Events[1]["type"] != "queue_update" || !reflect.DeepEqual(batch.Events[1]["followUp"], expectedFollowUps[:len(expectedFollowUps)-1]) {
		t.Fatalf("compaction completion events = %#v", batch.Events)
	}
	_ = stdoutWriter.Close()
}

func TestCompactionQueueFlushesNativePromptBehaviors(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	if _, queued, err := client.QueueCompactionPrompt(context.Background(), "adjust", nil, "steer"); err != nil || !queued {
		t.Fatalf("steering queue = %v, %v", queued, err)
	}
	if _, queued, err := client.QueueCompactionPrompt(context.Background(), "/after", nil, "followUp"); err != nil || !queued {
		t.Fatalf("follow-up queue = %v, %v", queued, err)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end"})

	decoder := json.NewDecoder(stdinReader)
	for _, expected := range []struct{ message, behavior string }{{"adjust", "steer"}, {"/after", "followUp"}} {
		var command map[string]any
		if err := decoder.Decode(&command); err != nil {
			t.Fatal(err)
		}
		if command["type"] != "prompt" || command["message"] != expected.message || command["streamingBehavior"] != expected.behavior {
			t.Fatalf("command = %#v", command)
		}
		if !client.DeferringCompactionPrompts() {
			t.Fatal("client stopped deferring prompts before the queued batch was accepted")
		}
		writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "prompt", "success": true})
	}
}

func TestCompactionRetryQueuesNativeSteeringAndFollowUps(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	for _, queued := range []struct{ message, behavior string }{{"adjust", "steer"}, {"after", "followUp"}} {
		if _, accepted, err := client.QueueCompactionPrompt(context.Background(), queued.message, nil, queued.behavior); err != nil || !accepted {
			t.Fatalf("queue %q = %v, %v", queued.message, accepted, err)
		}
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end", "willRetry": true})
	decoder := json.NewDecoder(stdinReader)
	for _, expected := range []struct{ message, command string }{{"adjust", "steer"}, {"after", "follow_up"}} {
		var command map[string]any
		if err := decoder.Decode(&command); err != nil {
			t.Fatal(err)
		}
		if command["type"] != expected.command || command["message"] != expected.message || command["streamingBehavior"] != nil {
			t.Fatalf("command = %#v", command)
		}
		writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": expected.command, "success": true})
	}
}

func TestARefusedCompactionPromptComesBackAndTheNextOneIsSent(t *testing.T) {
	client, stdout, commands := queueTestClient(t, time.Second)
	writeRecord(t, stdout, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	imagePath := filepath.Join(t.TempDir(), "logs.png")
	if err := os.WriteFile(imagePath, []byte("png"), 0o600); err != nil {
		t.Fatal(err)
	}
	image := agent.PromptImage{Path: imagePath, MIMEType: "image/png", Size: 3, Src: "/attachments/session/logs.png"}
	if _, queued, err := client.QueueCompactionPrompt(context.Background(), "refused", []agent.PromptImage{image}, "steer"); err != nil || !queued {
		t.Fatalf("queue = %v, %v", queued, err)
	}
	queueDeferred(t, client, "next", "followUp")
	cursor := client.EventSequence()
	writeRecord(t, stdout, map[string]any{"type": "compaction_end"})
	refused := nextQueueCommand(t, commands, "prompt")
	if refused["message"] != "refused" {
		t.Fatalf("first prompt = %#v", refused)
	}
	writeRecord(t, stdout, map[string]any{"type": "response", "id": refused["id"], "command": "prompt", "success": false, "error": "No model selected"})
	next := nextQueueCommand(t, commands, "prompt")
	if next["message"] != "next" {
		t.Fatalf("second prompt = %#v", next)
	}
	writeRecord(t, stdout, map[string]any{"type": "response", "id": next["id"], "command": "prompt", "success": true})

	deadline := time.Now().Add(time.Second)
	for client.DeferringCompactionPrompts() && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if client.DeferringCompactionPrompts() || len(client.LiveSnapshot().QueuedMessages) != 0 {
		t.Fatalf("queue after the flush = %#v", client.LiveSnapshot().QueuedMessages)
	}
	// Like a message that Stop hands back, it goes back to the editor, with its images.
	failure := eventOfType(t, client.EventsAfter(cursor).Events, "prompt_refused")
	if failure["error"] != "Failed to send queued message: No model selected" || failure["editorText"] != "refused" || !reflect.DeepEqual(failure["images"], []map[string]any{{"src": image.Src, "mimeType": "image/png"}}) {
		t.Fatalf("failure = %#v", failure)
	}
}

func TestSessionReplacementWaitsForCompactionPrompts(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	for _, message := range []string{"first", "second"} {
		if _, queued, err := client.QueueCompactionPrompt(context.Background(), message, nil, "steer"); err != nil || !queued {
			t.Fatalf("queue %q = %v, %v", message, queued, err)
		}
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end"})
	decoder := json.NewDecoder(stdinReader)
	var first map[string]any
	if err := decoder.Decode(&first); err != nil {
		t.Fatal(err)
	}
	if first["message"] != "first" {
		t.Fatalf("first prompt = %#v", first)
	}

	replaced := make(chan error, 1)
	go func() {
		_, err := client.NewSession(context.Background(), "")
		replaced <- err
	}()
	writeRecord(t, stdoutWriter, map[string]any{"id": first["id"], "type": "response", "command": "prompt", "success": true})
	var second map[string]any
	if err := decoder.Decode(&second); err != nil {
		t.Fatal(err)
	}
	if second["type"] != "prompt" || second["message"] != "second" {
		t.Fatalf("second prompt = %#v", second)
	}
	writeRecord(t, stdoutWriter, map[string]any{"id": second["id"], "type": "response", "command": "prompt", "success": true})
	var command map[string]any
	if err := decoder.Decode(&command); err != nil {
		t.Fatal(err)
	}
	if command["type"] != "new_session" {
		t.Fatalf("replacement command = %#v", command)
	}
	writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "new_session", "success": true, "data": map[string]any{"cancelled": false}})
	if err := <-replaced; err != nil {
		t.Fatal(err)
	}
	if queued := client.LiveSnapshot().QueuedMessages; len(queued["steering"])+len(queued["followUp"]) != 0 {
		t.Fatalf("accepted prompts remained after replacement: %#v", queued)
	}
}

func TestQueueCompactionFollowUpAtomicallyReportsWhetherItQueued(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	response, queued, err := client.QueueCompactionFollowUp(context.Background(), "before", nil)
	if err != nil || queued || response != nil {
		t.Fatalf("queue before compaction = %#v, %v, %v", response, queued, err)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	response, queued, err = client.QueueCompactionFollowUp(context.Background(), "during", nil)
	if err != nil || !queued || response["queued"] != true {
		t.Fatalf("queue during compaction = %#v, %v, %v", response, queued, err)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end"})
	waitSequence(t, client, 2)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		client.mu.Lock()
		flushing := client.flushingCompactionFollowUps
		client.mu.Unlock()
		if flushing {
			break
		}
		time.Sleep(time.Millisecond)
	}
	response, queued, err = client.QueueCompactionFollowUp(context.Background(), "while flushing", nil)
	if err != nil || !queued || response["queued"] != true {
		t.Fatalf("queue while flushing = %#v, %v, %v", response, queued, err)
	}
	_ = stdoutWriter.Close()
}

func TestClientPromptsWithNativeStreamingBehavior(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })

	result := make(chan map[string]any, 1)
	errors := make(chan error, 1)
	go func() {
		response, err := client.PromptWithBehavior(context.Background(), "/review", nil, "steer")
		result <- response
		errors <- err
	}()

	var command map[string]any
	if err := json.NewDecoder(stdinReader).Decode(&command); err != nil {
		t.Fatal(err)
	}
	if command["type"] != "prompt" || command["message"] != "/review" || command["streamingBehavior"] != "steer" {
		t.Fatalf("command = %#v", command)
	}
	writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "prompt", "success": true})
	if response, err := <-result, <-errors; err != nil || response["success"] != true {
		t.Fatalf("response = %#v, %v", response, err)
	}
}

func TestImageCommandStreamsPersistedBytesWithoutLargeWrites(t *testing.T) {
	root := t.TempDir()
	imagePath := filepath.Join(root, "image.png")
	contents := bytes.Repeat([]byte("image-data"), 1<<17)
	if err := os.WriteFile(imagePath, contents, 0600); err != nil {
		t.Fatal(err)
	}
	writer := &boundedWriteCloser{}
	client := NewClient(writer, io.NopCloser(strings.NewReader("")), nil, ClientOptions{})
	<-client.readerDone
	value := map[string]any{"id": "prompt-1", "type": "prompt", "message": "hello", "streamingBehavior": "steer", "images": []agent.PromptImage{{Path: imagePath, MIMEType: "image/png", Size: int64(len(contents))}}}
	if err := client.writeCommandUnlocked(value, "prompt", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if writer.maximum > RPCReadChunkBytes {
		t.Fatalf("largest write = %d", writer.maximum)
	}
	var payload map[string]any
	if err := json.Unmarshal(writer.bytes, &payload); err != nil {
		t.Fatal(err)
	}
	images := payload["images"].([]any)
	image := images[0].(map[string]any)
	if image["type"] != "image" || image["mimeType"] != "image/png" || image["data"] != base64.StdEncoding.EncodeToString(contents) {
		t.Fatal("streamed payload changed native Pi image shape")
	}
	if payload["streamingBehavior"] != "steer" {
		t.Fatalf("streaming behavior = %#v", payload["streamingBehavior"])
	}

	if err := os.WriteFile(imagePath, append(contents, 'x'), 0600); err != nil {
		t.Fatal(err)
	}
	changedWriter := &boundedWriteCloser{}
	client.stdin = changedWriter
	if err := client.writeCommandUnlocked(value, "prompt", time.Time{}); err == nil || len(changedWriter.bytes) != 0 {
		t.Fatalf("changed persisted image was streamed: bytes=%d err=%v", len(changedWriter.bytes), err)
	}
}

type boundedWriteCloser struct {
	bytes   []byte
	maximum int
}

func (writer *boundedWriteCloser) Write(value []byte) (int, error) {
	writer.maximum = max(writer.maximum, len(value))
	writer.bytes = append(writer.bytes, value...)
	return len(value), nil
}
func (*boundedWriteCloser) Close() error { return nil }

func TestClientCompactionFlushDoesNotBlockStdoutAndTimesOut(t *testing.T) {
	stdinReader, stdinWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{RequestTimeout: 30 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	response, err := client.FollowUp(context.Background(), strings.Repeat("blocked", 1<<20), nil)
	if err != nil || response["queued"] != true {
		t.Fatalf("queued follow-up = %#v, %v", response, err)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_end"})
	written := make(chan struct{})
	go func() {
		writeRecord(t, stdoutWriter, map[string]any{"type": "turn_start"})
		close(written)
	}()
	waitSequence(t, client, 3)
	select {
	case <-written:
	case <-time.After(time.Second):
		t.Fatal("stdout remained blocked behind compaction follow-up flush")
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		client.mu.Lock()
		flushing := client.flushingCompactionFollowUps
		client.mu.Unlock()
		if !flushing {
			if queued := client.LiveSnapshot().QueuedMessages["followUp"]; len(queued) != 1 {
				t.Fatalf("prompt rejected before acceptance was not restored: %#v", queued)
			}
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("timed-out compaction flush remained active")
}

func TestClientBoundsFollowUpsWaitingForCompaction(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start"})
	waitSequence(t, client, 1)
	for index := 0; index < MaxCompactionFollowUps; index++ {
		response, err := client.FollowUp(context.Background(), fmt.Sprintf("follow-up %d", index), nil)
		if err != nil || response["success"] != true {
			t.Fatalf("follow-up %d = %#v, %v", index, response, err)
		}
	}
	response, err := client.FollowUp(context.Background(), "one too many", nil)
	if err != nil || response["success"] != false {
		t.Fatalf("unbounded follow-up = %#v, %v", response, err)
	}
	client.mu.Lock()
	count, bytes := client.compactionFollowUpCount, client.compactionFollowUpBytes
	client.mu.Unlock()
	if count != MaxCompactionFollowUps || bytes > MaxCompactionFollowUpBytes {
		t.Fatalf("bounded follow-ups: count=%d bytes=%d", count, bytes)
	}
	snapshot := client.LiveSnapshot()
	if len(snapshot.QueuedMessages["followUp"]) == 0 || len(snapshot.QueuedMessages["followUp"]) > MaxQueuedMessageCount || jsonSize(snapshot.QueuedMessages) > MaxQueuedMessageBytes {
		t.Fatalf("visible follow-ups are not bounded: %#v", snapshot.QueuedMessages)
	}
	_ = stdoutWriter.Close()
}

func TestClientBoundsQueuedMessagesAndExtensionUISnapshots(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })
	queued := make([]any, MaxQueuedMessageCount*2)
	for index := range queued {
		queued[index] = strings.Repeat("\"\n", MaxSnapshotStringBytes/2)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "queue_update", "steering": queued, "followUp": queued})
	sequence := int64(1)
	for index := 0; index < MaxExtensionUIItems*2; index++ {
		writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "id": fmt.Sprintf("dialog-%03d", index), "method": "input", "title": strings.Repeat("d", MaxExtensionUIItemBytes)})
		writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setStatus", "statusKey": fmt.Sprintf("status-%03d", index), "statusText": strings.Repeat("s", MaxExtensionUIItemBytes)})
		writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setWidget", "widgetKey": fmt.Sprintf("widget-%03d", index), "widgetLines": []any{strings.Repeat("w", MaxExtensionUIItemBytes)}})
		sequence += 3
	}
	waitSequence(t, client, sequence)
	snapshot := client.LiveSnapshot()
	if len(snapshot.QueuedMessages["steering"])+len(snapshot.QueuedMessages["followUp"]) > MaxQueuedMessageCount || jsonSize(snapshot.QueuedMessages) > MaxQueuedMessageBytes {
		t.Fatalf("queued snapshot is unbounded: count=%d bytes=%d", len(snapshot.QueuedMessages["steering"])+len(snapshot.QueuedMessages["followUp"]), jsonSize(snapshot.QueuedMessages))
	}
	dialogs := snapshot.ExtensionUI["pending_dialogs"].([]map[string]any)
	statuses := snapshot.ExtensionUI["statuses"].([]map[string]any)
	widgets := snapshot.ExtensionUI["widgets"].([]map[string]any)
	if len(dialogs) > MaxExtensionUIItems || len(statuses) > MaxExtensionUIItems || len(widgets) > MaxExtensionUIItems || jsonSize(snapshot.ExtensionUI) > MaxExtensionUISnapshotBytes {
		t.Fatalf("extension snapshot is unbounded: dialogs=%d statuses=%d widgets=%d bytes=%d", len(dialogs), len(statuses), len(widgets), jsonSize(snapshot.ExtensionUI))
	}
	if dialogs[len(dialogs)-1]["id"] != fmt.Sprintf("dialog-%03d", MaxExtensionUIItems*2-1) {
		t.Fatalf("extension eviction did not preserve latest dialog: %#v", dialogs[len(dialogs)-1])
	}
	_ = stdoutWriter.Close()
}

func TestExtensionEditorPrefillIsKeptWholeOrDropped(t *testing.T) {
	request := func(prefill string) map[string]any {
		return boundedExtensionUIEvent(map[string]any{"type": "extension_ui_request", "id": "notes", "method": "editor", "title": "Notes", "prefill": prefill})
	}
	draft := strings.Repeat("d", MaxSnapshotStringBytes)
	if event := request(draft); event["prefill"] != draft {
		t.Fatalf("editor draft was not kept whole: %d bytes", len(stringValue(event["prefill"])))
	}
	event := request(strings.Repeat("d", MaxExtensionUIItemBytes))
	if _, kept := event["prefill"]; kept || event["title"] != "Notes" {
		t.Fatalf("oversized editor draft was not dropped on its own: %#v", event)
	}
}

func TestClientFailsExplicitlyOnOversizedFallbackLine(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{FallbackRPCLineBytes: RPCReadChunkBytes + 1024, RequestTimeout: time.Second})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	result := make(chan error, 1)
	go func() {
		_, err := client.GetState(context.Background())
		result <- err
	}()
	var command map[string]any
	if err := json.NewDecoder(stdinReader).Decode(&command); err != nil {
		t.Fatal(err)
	}
	oversized := map[string]any{"type": "response", "id": command["id"], "success": true, "data": strings.Repeat("x", RPCReadChunkBytes+2048)}
	writeRecord(t, stdoutWriter, oversized)
	if err := <-result; !errors.Is(err, ErrRPCLineTooLarge) {
		t.Fatalf("oversized fallback error = %v", err)
	}
}

func TestClientAcceptsFallbackResponseNearConfiguredLimit(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	limit := RPCReadChunkBytes + 32<<10
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{FallbackRPCLineBytes: limit, RequestTimeout: time.Second})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	result := make(chan error, 1)
	go func() {
		response, err := client.GetState(context.Background())
		if err == nil && response["success"] != true {
			err = errors.New("response was unsuccessful")
		}
		result <- err
	}()
	var command map[string]any
	if err := json.NewDecoder(stdinReader).Decode(&command); err != nil {
		t.Fatal(err)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "response", "id": command["id"], "success": true, "data": strings.Repeat("x", limit-(4<<10))})
	if err := <-result; err != nil {
		t.Fatal(err)
	}
}

func TestClientDeliversAssembledDeltaOnlyMessageUpdates(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })
	timestamp := "2026-08-07T08:26:06.648Z"

	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "content": []any{}, "timestamp": timestamp}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_start", "contentIndex": 0}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "contentIndex": 0, "delta": "First"}})
	waitSequence(t, client, 3)

	batch := client.EventsAfter(0)
	partial := gatewayPartialMessage(t, batch.Events)
	if partial["timestamp"] != timestamp || !reflect.DeepEqual(partial["content"], []any{map[string]any{"type": "thinking", "thinking": "First"}}) {
		t.Fatalf("first partial message = %#v", partial)
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "contentIndex": 0, "delta": " thought"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_start", "contentIndex": 1}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 1, "delta": "Answer"}})
	waitSequence(t, client, 6)

	batch = client.EventsAfter(batch.LastSeq)
	partial = gatewayPartialMessage(t, batch.Events)
	wantContent := []any{
		map[string]any{"type": "thinking", "thinking": "First thought"},
		map[string]any{"type": "text", "text": "Answer"},
	}
	if !reflect.DeepEqual(partial["content"], wantContent) {
		t.Fatalf("complete partial content = %#v, want %#v", partial["content"], wantContent)
	}
	_ = stdoutWriter.Close()
}

func TestClientFinishesDeltaOnlyPartsAndDeliversCompleteToolCalls(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "content": []any{}}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_start", "contentIndex": 0}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 0, "delta": "provisional"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_end", "contentIndex": 0, "content": "authoritative"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "toolcall_start", "contentIndex": 1}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "toolcall_delta", "contentIndex": 1, "delta": `{"path":"/tmp/file`}})
	toolCall := map[string]any{"type": "toolCall", "id": "read-1", "name": "read", "arguments": map[string]any{"path": "/tmp/file"}}
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "toolcall_end", "contentIndex": 1, "toolCall": toolCall}})
	waitSequence(t, client, 7)

	partial := gatewayPartialMessage(t, client.EventsAfter(0).Events)
	wantContent := []any{map[string]any{"type": "text", "text": "authoritative"}, toolCall}
	if !reflect.DeepEqual(partial["content"], wantContent) {
		t.Fatalf("finished partial content = %#v, want %#v", partial["content"], wantContent)
	}
	_ = stdoutWriter.Close()
}

func TestClientPreservesCumulativeMessageUpdatesAndClearsFinishedStreams(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "content": []any{}}})
	legacyMessage := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "legacy partial"}}}
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "message": legacyMessage, "assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 0, "delta": "legacy partial"}})
	waitSequence(t, client, 2)

	batch := client.EventsAfter(0)
	update := eventOfType(t, batch.Events, "message_update")
	if !reflect.DeepEqual(update["message"], legacyMessage) || update["gatewayPartialMessage"] != nil {
		t.Fatalf("legacy update = %#v", update)
	}

	finalMessage := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "final"}}}
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_end", "message": finalMessage})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "contentIndex": 0, "delta": "late"}})
	waitSequence(t, client, 4)

	batch = client.EventsAfter(batch.LastSeq)
	if !reflect.DeepEqual(eventOfType(t, batch.Events, "message_end")["message"], finalMessage) {
		t.Fatalf("final events = %#v", batch.Events)
	}
	if update = eventOfType(t, batch.Events, "message_update"); update["gatewayPartialMessage"] != nil {
		t.Fatalf("late update retained finished stream = %#v", update)
	}
	_ = stdoutWriter.Close()
}

func TestClientKeepsAssistantStreamAcrossNonAssistantMessages(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant", "content": []any{}}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_start", "contentIndex": 0}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "contentIndex": 0, "delta": "Before"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "custom", "content": []any{}}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_end", "message": map[string]any{"role": "custom", "content": []any{}}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "contentIndex": 0, "delta": " after"}})
	waitSequence(t, client, 6)

	partial := gatewayPartialMessage(t, client.EventsAfter(0).Events)
	if !reflect.DeepEqual(partial["content"], []any{map[string]any{"type": "thinking", "thinking": "Before after"}}) {
		t.Fatalf("interleaved partial = %#v", partial)
	}
	_ = stdoutWriter.Close()
}

func TestClientBoundsReplayAndCoalescesLiveUpdates(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{EventBufferLimit: 2, EventBufferBytes: 1 << 20})
	t.Cleanup(func() { _ = client.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "message": map[string]any{"content": "one"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "message": map[string]any{"content": "two"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_start"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_end"})
	waitSequence(t, client, 4)
	batch := client.EventsAfter(0)
	if !batch.Missed || batch.LastSeq != 4 || len(batch.Events) != 0 {
		t.Fatalf("bounded batch = %#v", batch)
	}
	batch = client.EventsAfter(client.EventReplayCursor())
	if len(batch.Events) != 2 || batch.Events[0]["type"] != "turn_start" || batch.Events[1]["type"] != "turn_end" {
		t.Fatalf("replay = %#v", batch)
	}
	_ = stdoutWriter.Close()
}

func TestClientContinuesTheEventNumbersOfTheClientItReplaces(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })
	// Pi can send events while it starts, before the registry hands the client out.
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "id": "status", "method": "setStatus", "statusKey": "fixture", "statusText": "ready"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "message": map[string]any{"content": "first"}})
	// A third event grows the buffer past the coalesced update's place in it.
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_start"})
	waitSequence(t, client, 3)

	client.ContinueEventsAfter(20)
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_update", "message": map[string]any{"content": "second"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_end"})
	waitSequence(t, client, 25)

	if batch := client.EventsAfter(0); !batch.Missed || batch.LastSeq != 25 {
		t.Fatalf("cursor before the replaced client's last event = %#v, want missed", batch)
	}
	batch := client.EventsAfter(20)
	var types []string
	for _, event := range batch.Events {
		types = append(types, event["type"].(string))
	}
	// The second update replaced the first, as it would without renumbering.
	if batch.Missed || batch.LastSeq != 25 || !reflect.DeepEqual(types, []string{"extension_ui_request", "turn_start", "message_update", "turn_end"}) {
		t.Fatalf("events after the replaced client's last event = %#v", batch)
	}
	if update := eventOfType(t, batch.Events, "message_update"); !reflect.DeepEqual(update["message"], map[string]any{"content": "second"}) {
		t.Fatalf("coalesced update = %#v", update)
	}
	if snapshot := client.LiveSnapshot(); snapshot.EventSequence != 25 || snapshot.EventReplayCursor != 20 {
		t.Fatalf("snapshot numbers = %d, %d", snapshot.EventSequence, snapshot.EventReplayCursor)
	}
	_ = stdoutWriter.Close()
}

func TestClientKeepsCurrentReplayCursorThroughImageToolResultLifecycle(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{EventBufferBytes: 1 << 20})
	t.Cleanup(func() { _ = client.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_start"})
	waitSequence(t, client, 1)
	cursor := client.EventSequence()
	imageData := strings.Repeat("a", 600<<10)
	imageContent := []any{map[string]any{"type": "text", "text": "Read image file"}, map[string]any{"type": "image", "data": imageData, "mimeType": "image/png"}}
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "read-image", "toolName": "read", "result": map[string]any{"content": imageContent}, "isError": false})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_start", "message": map[string]any{"role": "toolResult", "toolCallId": "read-image", "content": imageContent}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "message_end", "message": map[string]any{"role": "toolResult", "toolCallId": "read-image", "content": imageContent}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_end", "toolResults": []any{map[string]any{"role": "toolResult", "toolCallId": "read-image", "content": imageContent}}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "agent_end", "messages": []any{map[string]any{"role": "toolResult", "toolCallId": "read-image", "content": imageContent}}})
	waitSequence(t, client, 6)

	batch := client.EventsAfter(cursor)
	if batch.Missed {
		t.Fatalf("image lifecycle missed current cursor: replay floor = %d", client.EventReplayCursor())
	}
	if !reflect.DeepEqual(eventTypes(batch.Events), []any{"tool_execution_end", "message_start", "message_end", "turn_end", "agent_end"}) {
		t.Fatalf("image lifecycle events = %v", eventTypes(batch.Events))
	}
	redundant, _ := json.Marshal([]any{batch.Events[0], batch.Events[1], batch.Events[3], batch.Events[4]})
	if strings.Contains(string(redundant), imageData) {
		t.Fatal("redundant image data retained outside final tool result message")
	}
	final, _ := json.Marshal(batch.Events[2])
	if !strings.Contains(string(final), imageData) {
		t.Fatal("final tool result message lost image data")
	}
	_ = stdoutWriter.Close()
}

func TestClientSamplesOversizedNativeToolUpdatesAndBoundsActiveSnapshots(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{OversizedToolUpdateSampleInterval: time.Hour})
	t.Cleanup(func() { _ = client.Close() })
	payload := strings.Repeat("x", RPCReadChunkBytes)
	writeNativeToolUpdate(t, stdoutWriter, "sampled", "bash", map[string]any{"content": []any{map[string]any{"type": "text", "text": payload}}})
	waitSequence(t, client, 1)
	writeNativeToolUpdate(t, stdoutWriter, "sampled", "bash", map[string]any{"content": []any{map[string]any{"type": "text", "text": payload + "second"}}})
	time.Sleep(20 * time.Millisecond)
	if client.EventSequence() != 1 {
		t.Fatalf("immediate oversized update was not coalesced at read time: sequence=%d", client.EventSequence())
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "sampled", "toolName": "bash"})
	writeNativeToolUpdate(t, stdoutWriter, "subagent", "subagent", map[string]any{"content": []any{map[string]any{"type": "text", "text": payload}}, "details": map[string]any{"task": payload, "tools": []any{map[string]any{"name": "read", "output": payload}}, "usage": map[string]any{"turns": 2}}})
	deadline := time.Now().Add(2 * time.Second)
	for len(client.LiveSnapshot().ActiveToolEvents) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	batch := client.EventsAfter(0)
	if countEvent(batch.Events, "tool_execution_update") != 1 {
		t.Fatalf("oversized replay = %#v", eventTypes(batch.Events))
	}
	snapshot := client.LiveSnapshot()
	if len(snapshot.ActiveToolEvents) != 1 {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	encoded, _ := json.Marshal(snapshot.ActiveToolEvents[0])
	if len(encoded) > MaxActiveToolSnapshotBytes {
		t.Fatalf("snapshot bytes = %d", len(encoded))
	}
	_ = stdoutWriter.Close()
}

func TestClientRetainsCompletedSubagentSnapshotsUntilAgentEnd(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })
	payload := strings.Repeat("x", RPCReadChunkBytes)

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "first", "toolName": "subagent"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "second", "toolName": "subagent"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "first", "toolName": "subagent", "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": payload}}, "details": map[string]any{"status": "done", "tools": []any{map[string]any{"name": "read", "output": payload}}, "usage": map[string]any{"turns": 2}}}})
	waitSequence(t, client, 3)

	snapshot := client.LiveSnapshot()
	if len(snapshot.ActiveToolEvents) != 2 {
		t.Fatalf("completed sibling disappeared from snapshot: %#v", snapshot.ActiveToolEvents)
	}
	byID := map[string]map[string]any{}
	for _, event := range snapshot.ActiveToolEvents {
		byID[stringValue(event["toolCallId"])] = event
		encoded, _ := json.Marshal(event)
		if len(encoded) > MaxActiveToolSnapshotBytes {
			t.Fatalf("snapshot bytes = %d", len(encoded))
		}
	}
	if byID["first"]["type"] != "tool_execution_end" {
		t.Fatalf("completed snapshot = %#v", byID["first"])
	}
	if byID["second"]["type"] != "tool_execution_start" {
		t.Fatalf("running snapshot = %#v", byID["second"])
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "agent_end"})
	waitSequence(t, client, 4)
	if events := client.LiveSnapshot().ActiveToolEvents; len(events) != 0 {
		t.Fatalf("snapshots after agent end = %#v", events)
	}
	_ = stdoutWriter.Close()
}

func TestClientKeepsOneGatewayTimestampAcrossSubagentEventsAndBoundedCompaction(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	observed := time.UnixMilli(0)
	clockCalls := 0
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{Clock: func() time.Time {
		value := observed.Add(time.Duration(clockCalls) * time.Hour)
		clockCalls++
		return value
	}})
	t.Cleanup(func() { _ = client.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "subagent-1", "toolName": "subagent"})
	waitSequence(t, client, 1)
	assertSubagentGatewayTimestamp(t, client.EventsAfter(0).Events, observed.UnixMilli())

	payload := strings.Repeat("x", MaxActiveToolSnapshotBytes*2)
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_update", "toolCallId": "subagent-1", "toolName": "subagent", "partialResult": map[string]any{"content": []any{map[string]any{"type": "text", "text": payload}}, "details": map[string]any{"status": "running", "tools": []any{}, "usage": map[string]any{"turns": 1}}}})
	waitSequence(t, client, 2)
	assertSubagentGatewayTimestamp(t, client.EventsAfter(1).Events, observed.UnixMilli())
	assertSubagentGatewayTimestamp(t, client.LiveSnapshot().ActiveToolEvents, observed.UnixMilli())

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "subagent-1", "toolName": "subagent", "result": map[string]any{}})
	waitSequence(t, client, 3)
	assertSubagentGatewayTimestamp(t, client.EventsAfter(2).Events, observed.UnixMilli())
	assertSubagentGatewayTimestamp(t, client.LiveSnapshot().ActiveToolEvents, observed.UnixMilli())
	if clockCalls != 1 {
		t.Fatalf("gateway clock calls = %d", clockCalls)
	}
	_ = stdoutWriter.Close()
}

func TestClientKeepsSubagentSnapshotsInInvocationOrder(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "first", "toolName": "subagent"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "second", "toolName": "subagent"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "third", "toolName": "subagent"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_update", "toolCallId": "second", "toolName": "subagent", "partialResult": map[string]any{}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "first", "toolName": "subagent", "result": map[string]any{}})
	waitSequence(t, client, 5)

	for attempt := 0; attempt < 3; attempt++ {
		if ids := activeToolEventIDs(client.LiveSnapshot().ActiveToolEvents); !reflect.DeepEqual(ids, []string{"first", "second", "third"}) {
			t.Fatalf("snapshot %d order = %#v", attempt, ids)
		}
	}
	_ = stdoutWriter.Close()
}

func TestClientEvictsOldestCompletedSubagentInInvocationOrder(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	for index := range MaxActiveToolSnapshots {
		writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": fmt.Sprintf("tracked-%02d", index), "toolName": "subagent"})
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "tracked-03", "toolName": "subagent", "result": map[string]any{}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "tracked-01", "toolName": "subagent", "result": map[string]any{}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "new-running", "toolName": "subagent"})
	waitSequence(t, client, MaxActiveToolSnapshots+3)

	ids := activeToolEventIDs(client.LiveSnapshot().ActiveToolEvents)
	if slices.Contains(ids, "tracked-01") || !slices.Contains(ids, "tracked-03") || ids[len(ids)-1] != "new-running" {
		t.Fatalf("snapshot order after eviction = %#v", ids)
	}
	_ = stdoutWriter.Close()
}

func TestClientBoundsCompletedSubagentSnapshotsAndLabelsErrorFallbacks(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinReader.Close()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close() })

	for index := range MaxActiveToolSnapshots {
		writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": fmt.Sprintf("tracked-%02d", index), "toolName": "subagent"})
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "untracked", "toolName": "subagent", "result": map[string]any{}})
	waitSequence(t, client, MaxActiveToolSnapshots+1)

	snapshot := client.LiveSnapshot()
	if len(snapshot.ActiveToolEvents) != MaxActiveToolSnapshots {
		t.Fatalf("snapshot count = %d", len(snapshot.ActiveToolEvents))
	}
	for _, event := range snapshot.ActiveToolEvents {
		if event["toolCallId"] == "untracked" {
			t.Fatal("untracked completion bypassed the snapshot bound")
		}
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_end", "toolCallId": "tracked-00", "toolName": "subagent", "result": map[string]any{"details": map[string]any{"ignored": strings.Repeat("x", MaxActiveToolSnapshotBytes)}}, "isError": true})
	waitSequence(t, client, MaxActiveToolSnapshots+2)
	completedFound := false
	for _, event := range client.LiveSnapshot().ActiveToolEvents {
		if event["toolCallId"] != "tracked-00" {
			continue
		}
		completedFound = true
		result, _ := event["result"].(map[string]any)
		content, _ := result["content"].([]any)
		part, _ := content[0].(map[string]any)
		if part["text"] != "Subagent failed" {
			t.Fatalf("error fallback = %#v", event)
		}
	}
	if !completedFound {
		t.Fatal("tracked completion snapshot is missing")
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "tool_execution_start", "toolCallId": "new-running", "toolName": "subagent"})
	waitSequence(t, client, MaxActiveToolSnapshots+3)
	snapshot = client.LiveSnapshot()
	if len(snapshot.ActiveToolEvents) != MaxActiveToolSnapshots {
		t.Fatalf("snapshot count after newer start = %d", len(snapshot.ActiveToolEvents))
	}
	for _, event := range snapshot.ActiveToolEvents {
		if event["toolCallId"] == "tracked-00" {
			t.Fatal("completed snapshot was retained ahead of a newer running subagent")
		}
		if event["toolCallId"] == "new-running" {
			_ = stdoutWriter.Close()
			return
		}
	}
	t.Fatal("newer running subagent snapshot is missing")
}

func TestClientStopsWaitingWhenTheDialogExpires(t *testing.T) {
	now := time.Now()
	client, emit := snapshotTestClient(t, ClientOptions{Now: func() time.Time { return now }})
	emit(map[string]any{"type": "extension_ui_request", "id": "question", "method": "input", "timeout": 1000})
	if !client.HasPendingRequests() {
		t.Fatal("missing pending dialog")
	}
	now = now.Add(time.Second)
	if client.HasPendingRequests() {
		t.Fatal("expired dialog still pending")
	}
}

func TestClientAllowsOnlyOneExtensionUIAnswer(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "id": "confirm-1", "method": "confirm"})
	waitSequence(t, client, 1)
	confirmed := true
	firstDone := make(chan error, 1)
	go func() {
		_, err := client.ExtensionUIResponse(context.Background(), "confirm-1", nil, &confirmed, false)
		firstDone <- err
	}()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		snapshot := client.LiveSnapshot()
		dialogs := snapshot.ExtensionUI["pending_dialogs"].([]map[string]any)
		if len(dialogs) == 0 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if client.HasPendingRequests() {
		t.Error("dialog still pending while the answer is being sent")
	}
	second, err := client.ExtensionUIResponse(context.Background(), "confirm-1", nil, &confirmed, false)
	if err != nil || second["success"] != false {
		t.Fatalf("second response = %#v, %v", second, err)
	}
	var command map[string]any
	if err := json.NewDecoder(stdinReader).Decode(&command); err != nil {
		t.Fatal(err)
	}
	if err := <-firstDone; err != nil {
		t.Fatal(err)
	}
}

func TestClientReloadsThroughThePrivateExtensionBridge(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setStatus", "statusKey": "old", "statusText": "stale"})
	waitSequence(t, client, 1)
	result := make(chan map[string]any, 1)
	errors := make(chan error, 1)
	go func() {
		response, err := client.Reload(context.Background())
		result <- response
		errors <- err
	}()

	decoder := json.NewDecoder(stdinReader)
	var stateCommand map[string]any
	if err := decoder.Decode(&stateCommand); err != nil {
		t.Fatal(err)
	}
	if stateCommand["type"] != "get_state" {
		t.Fatalf("state command = %#v", stateCommand)
	}
	writeRecord(t, stdoutWriter, map[string]any{"id": stateCommand["id"], "type": "response", "command": "get_state", "success": true, "data": map[string]any{"isStreaming": false, "isCompacting": false}})

	var command map[string]any
	if err := decoder.Decode(&command); err != nil {
		t.Fatal(err)
	}
	message, _ := command["message"].(string)
	parts := strings.Fields(message)
	if command["type"] != "prompt" || len(parts) != 3 || parts[0] != "/gripi_reload" {
		t.Fatalf("command = %#v", command)
	}
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setStatus", "statusKey": "gripi_reload:" + parts[1], "statusText": `{"ok":true}`})
	writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "prompt", "success": true})

	if err := <-errors; err != nil {
		t.Fatal(err)
	}
	if response := <-result; response["success"] != true {
		t.Fatalf("response = %#v", response)
	}
	if snapshot := client.LiveSnapshot(); snapshot.ExtensionUI != nil {
		t.Fatalf("extension UI was not reset: %#v", snapshot.ExtensionUI)
	}
	if events := client.EventsAfter(1).Events; len(events) != 1 || events[0]["type"] != "extension_ui_reset" {
		t.Fatalf("reload events = %#v", events)
	}
}

func TestClientRejectsReloadDuringCompaction(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{RequestTimeout: 20 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "compaction_start", "reason": "manual"})
	waitSequence(t, client, 1)

	response, err := client.Reload(context.Background())
	if err != nil || response["success"] != false || response["error"] != "Wait for compaction to finish before reloading" {
		t.Fatalf("response = %#v, %v", response, err)
	}
}

func TestClientRejectsReloadWhileCompactionFollowUpsAreFlushing(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	client.mu.Lock()
	client.flushingCompactionFollowUps = true
	client.mu.Unlock()

	response, err := client.Reload(context.Background())
	if err != nil || response["success"] != false || response["error"] != "Session is busy" {
		t.Fatalf("response = %#v, %v", response, err)
	}
}

func TestClientRejectsBashDuringReload(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	client.mu.Lock()
	client.reloading = true
	client.mu.Unlock()

	if _, err := client.Bash(context.Background(), "sleep 1", false); !errors.Is(err, agent.ErrOperationPending) {
		t.Fatalf("bash error = %v", err)
	}
}

func TestClientStreamsTheEndOfARunningShellsOutput(t *testing.T) {
	stdoutReader, stdoutWriter := io.Pipe()
	var client *Client
	requests := make(chan map[string]any, 1)
	// Pi prints the first line before the client learns that it has written the command.
	stdin := stdinFunc(func(value []byte) (int, error) {
		var request map[string]any
		if err := json.Unmarshal(value, &request); err != nil {
			return 0, err
		}
		if _, err := io.WriteString(stdoutWriter, `{"type":"bash_execution_update","id":`+quoted(request["id"].(string))+`,"delta":"zero\n"}`+"\n"); err != nil {
			return 0, err
		}
		for deadline := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
			client.mu.Lock()
			stored := client.activeBashOutput != ""
			client.mu.Unlock()
			if stored {
				break
			}
			if time.Now().After(deadline) {
				return 0, errors.New("output printed before the start was not kept")
			}
		}
		requests <- request
		return len(value), nil
	})
	client = NewClient(stdin, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdoutWriter.Close() })
	done := make(chan error, 1)
	go func() {
		_, err := client.Bash(context.Background(), "make", true)
		done <- err
	}()
	var id string
	select {
	case request := <-requests:
		id = request["id"].(string)
	case err := <-done:
		t.Fatalf("shell did not start: %v", err)
	}
	for deadline := time.Now().Add(time.Second); client.ActiveBashCommand() == ""; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("shell did not start")
		}
	}
	if events := client.EventsAfter(0).Events; len(events) != 2 || events[0]["type"] != "bash_start" || events[1]["type"] != "bash_update" || events[1]["output"] != "zero\n" {
		t.Fatalf("start events = %#v", events)
	}
	cursor := client.EventSequence()
	updates := func() []map[string]any {
		t.Helper()
		var result []map[string]any
		for _, event := range client.EventsAfter(cursor).Events {
			if event["type"] == "bash_update" {
				result = append(result, event)
			}
		}
		return result
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "bash_execution_update", "id": id, "delta": "one\n"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "bash_execution_update", "id": "bash-other", "delta": "elsewhere\n"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "bash_execution_update", "id": id, "delta": "two\n"})
	// The end of an agent run that overlaps the command leaves the command's update alone.
	writeRecord(t, stdoutWriter, map[string]any{"type": "agent_end", "messages": []any{}})
	waitSequence(t, client, cursor+3)
	// The update stands on its own, like the command's start.
	if got := updates(); len(got) != 1 || got[0]["bashId"] != id || got[0]["command"] != "make" || got[0]["excludeFromContext"] != true || got[0]["output"] != "zero\none\ntwo\n" {
		t.Fatalf("updates = %#v", got)
	}
	if output := client.LiveSnapshot().ActiveBash["output"]; output != "zero\none\ntwo\n" {
		t.Fatalf("snapshot output = %#v", output)
	}

	// Like an active tool's snapshot, a large output keeps only its end, cut between characters.
	writeRecord(t, stdoutWriter, map[string]any{"type": "bash_execution_update", "id": id, "delta": strings.Repeat("é", MaxActiveToolSnapshotBytes) + "last"})
	waitSequence(t, client, cursor+4)
	output := client.LiveSnapshot().ActiveBash["output"].(string)
	if len(output) > MaxActiveToolSnapshotBytes || len(output) < MaxActiveToolSnapshotBytes-1 || !utf8.ValidString(output) || !strings.HasSuffix(output, "élast") {
		t.Fatalf("bounded output = %d bytes, valid %v, ends %q", len(output), utf8.ValidString(output), output[max(0, len(output)-8):])
	}

	writeRecord(t, stdoutWriter, map[string]any{"type": "response", "id": id, "command": "bash", "success": true, "data": map[string]any{"output": "last", "exitCode": 0}})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := updates(); len(got) != 0 || !containsEvent(client.EventsAfter(cursor).Events, "bash_end") || client.LiveSnapshot().ActiveBash != nil {
		t.Fatalf("ended shell still streams: %#v", client.EventsAfter(cursor).Events)
	}
}

type stdinFunc func([]byte) (int, error)

func (write stdinFunc) Write(value []byte) (int, error) { return write(value) }
func (stdinFunc) Close() error                          { return nil }

func TestClientTimesOutResponsesAndDiscardsLateRPCReplies(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{RequestTimeout: 30 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	commandRead := make(chan map[string]any, 1)
	go func() {
		var command map[string]any
		_ = json.NewDecoder(stdinReader).Decode(&command)
		commandRead <- command
	}()
	_, err := client.GetState(context.Background())
	var timeout *agent.RequestTimeoutError
	if !errors.As(err, &timeout) || timeout.Command != "get_state" {
		t.Fatalf("timeout = %v", err)
	}
	command := <-commandRead
	writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "get_state", "success": true})
	writeRecord(t, stdoutWriter, map[string]any{"type": "turn_start"})
	waitSequence(t, client, 1)
	batch := client.EventsAfter(0)
	if len(batch.Events) != 1 || batch.Events[0]["type"] != "turn_start" {
		t.Fatalf("late response became event: %#v", batch)
	}
}

func TestClientReconcilesAcceptedCommandAfterCallerCancellation(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{RequestTimeout: time.Second})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		response, err := client.GetState(ctx)
		if err == nil && response["success"] != true {
			err = errors.New("unsuccessful response")
		}
		result <- err
	}()
	var command map[string]any
	if err := json.NewDecoder(stdinReader).Decode(&command); err != nil {
		t.Fatal(err)
	}
	cancel()
	writeRecord(t, stdoutWriter, map[string]any{"id": command["id"], "type": "response", "command": "get_state", "success": true})
	if err := <-result; err != nil {
		t.Fatalf("accepted command was abandoned: %v", err)
	}
}

func TestClientLeavesASwitchWhoseCallerLeftAndDropsItsLateResponse(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	commands := json.NewDecoder(stdinReader)
	ctx, cancel := context.WithCancel(context.Background())
	left := make(chan error, 1)
	go func() {
		_, err := client.NewSession(ctx, "")
		left <- err
	}()
	var abandoned map[string]any
	if err := commands.Decode(&abandoned); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-left:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("left switch = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("the switch outlived its caller")
	}

	state := make(chan map[string]any, 1)
	go func() {
		response, _ := client.GetState(context.Background())
		state <- response
	}()
	var next map[string]any
	if err := commands.Decode(&next); err != nil {
		t.Fatal(err)
	}
	// A switch that Pi made after all closes the client, so this one was cancelled.
	writeRecord(t, stdoutWriter, map[string]any{"id": abandoned["id"], "type": "response", "command": "new_session", "success": true, "data": map[string]any{"cancelled": true}})
	writeRecord(t, stdoutWriter, map[string]any{"id": next["id"], "type": "response", "command": "get_state", "success": true, "data": map[string]any{"sessionFile": "/next.jsonl"}})
	if response := <-state; response["command"] != "get_state" || response["data"].(map[string]any)["sessionFile"] != "/next.jsonl" {
		t.Fatalf("next response = %#v", response)
	}
	if events := client.EventsAfter(0).Events; len(events) != 0 {
		t.Fatalf("late response became an event: %#v", events)
	}
}

func TestClientTimesOutBlockedPipeWritesWithoutLeakingRequest(t *testing.T) {
	stdinReader, stdinWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{RequestTimeout: 20 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	started := time.Now()
	_, err = client.Prompt(context.Background(), strings.Repeat("blocked", 1<<20), nil, false)
	var timeout *agent.RequestTimeoutError
	if !errors.As(err, &timeout) || time.Since(started) > time.Second {
		t.Fatalf("blocked write = %v after %s", err, time.Since(started))
	}
}

func TestClientSnapshotsAndAnswersExtensionUIState(t *testing.T) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	client := NewClient(stdinWriter, stdoutReader, nil, ClientOptions{})
	t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
	writeRecord(t, stdoutWriter, map[string]any{"type": "queue_update", "steering": []any{"adjust"}, "followUp": []any{"next"}})
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "id": "confirm-1", "method": "confirm", "title": "Approve?", "timeout": 10000})
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setStatus", "statusKey": "release", "statusText": "waiting"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setWidget", "widgetKey": "release", "widgetLines": []any{"one"}, "widgetPlacement": "belowEditor"})
	writeRecord(t, stdoutWriter, map[string]any{"type": "extension_ui_request", "method": "setTitle", "title": "Release"})
	waitSequence(t, client, 5)
	snapshot := client.LiveSnapshot()
	if snapshot.QueuedMessages["steering"][0] != "adjust" || snapshot.ExtensionUI == nil {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	if widgets := snapshot.ExtensionUI["widgets"].([]map[string]any); len(widgets) != 1 || widgets[0]["widgetPlacement"] != "belowEditor" {
		t.Fatalf("widgets = %#v", widgets)
	}
	pending, _ := snapshot.ExtensionUI["pending_dialogs"].([]map[string]any)
	if len(pending) != 1 || pending[0]["id"] != "confirm-1" {
		t.Fatalf("pending dialogs = %#v", snapshot.ExtensionUI["pending_dialogs"])
	}
	commandRead := make(chan map[string]any, 1)
	go func() {
		decoder := json.NewDecoder(stdinReader)
		var command map[string]any
		_ = decoder.Decode(&command)
		commandRead <- command
	}()
	confirmed := true
	response, err := client.ExtensionUIResponse(context.Background(), "confirm-1", nil, &confirmed, false)
	if err != nil || response["success"] != true {
		t.Fatalf("extension response = %#v, %v", response, err)
	}
	command := <-commandRead
	if command["type"] != "extension_ui_response" || command["id"] != "confirm-1" || command["confirmed"] != true {
		t.Fatalf("command = %#v", command)
	}
	if dialogs := client.LiveSnapshot().ExtensionUI["pending_dialogs"].([]map[string]any); len(dialogs) != 0 {
		t.Fatalf("answered dialog remained: %#v", dialogs)
	}
}

func TestPiStartsWithoutGatewaySettingsAndASavedVariableWins(t *testing.T) {
	t.Setenv("APP_ENV", "production")
	t.Setenv("GRIPI_PORT", "4567")
	dump := filepath.Join(t.TempDir(), "environment")
	client, err := Start("unused.jsonl", "", []string{"/bin/sh", "-c", `env > "$0"`, dump}, "unused.ts", []string{"APP_ENV=saved"}, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	<-client.waitDone
	contents, err := os.ReadFile(dump)
	if err != nil {
		t.Fatal(err)
	}
	settings := slices.DeleteFunc(strings.Split(string(contents), "\n"), func(line string) bool {
		return !strings.HasPrefix(line, "APP_ENV=") && !strings.HasPrefix(line, "GRIPI_")
	})
	if !slices.Contains(settings, "APP_ENV=saved") || slices.Contains(settings, "GRIPI_PORT=4567") {
		t.Fatalf("Pi got %q", settings)
	}
}

func writeNativeToolUpdate(t *testing.T, writer io.Writer, id, toolName string, partialResult map[string]any) {
	t.Helper()
	partial, err := json.Marshal(partialResult)
	if err != nil {
		t.Fatal(err)
	}
	line := `{"type":"tool_execution_update","toolCallId":` + quoted(id) + `,"toolName":` + quoted(toolName) + `,"partialResult":` + string(partial) + "}\n"
	if _, err := io.WriteString(writer, line); err != nil {
		t.Fatal(err)
	}
}

func writeRecord(t *testing.T, writer io.Writer, value map[string]any) {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	encoded = append(encoded, '\n')
	if _, err = writer.Write(encoded); err != nil {
		t.Fatal(err)
	}
}
func waitSequence(t *testing.T, client *Client, want int64) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if client.EventSequence() >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("event sequence = %d, want %d", client.EventSequence(), want)
}
func eventOfType(t *testing.T, events []map[string]any, eventType string) map[string]any {
	t.Helper()
	for _, event := range events {
		if event["type"] == eventType {
			return event
		}
	}
	t.Fatalf("%s event missing from %#v", eventType, events)
	return nil
}

func gatewayPartialMessage(t *testing.T, events []map[string]any) map[string]any {
	t.Helper()
	for _, event := range events {
		if event["type"] != "message_update" {
			continue
		}
		message, _ := event["gatewayPartialMessage"].(map[string]any)
		if message != nil {
			return message
		}
	}
	t.Fatalf("gateway partial message missing from %#v", events)
	return nil
}

func assertSubagentGatewayTimestamp(t *testing.T, events []map[string]any, want int64) {
	t.Helper()
	if len(events) != 1 {
		t.Fatalf("subagent events = %#v, timestamp want %d", events, want)
	}
	value, ok := numberValue(events[0]["gatewayTimestamp"])
	if !ok || value != float64(want) {
		t.Fatalf("subagent events = %#v, timestamp want %d", events, want)
	}
}

func activeToolEventIDs(events []map[string]any) []string {
	ids := make([]string, 0, len(events))
	for _, event := range events {
		ids = append(ids, stringValue(event["toolCallId"]))
	}
	return ids
}
func containsEvent(events []map[string]any, want string) bool { return countEvent(events, want) > 0 }
func countEvent(events []map[string]any, want string) int {
	count := 0
	for _, event := range events {
		if event["type"] == want {
			count++
		}
	}
	return count
}
func eventTypes(events []map[string]any) []any {
	result := make([]any, 0, len(events))
	for _, event := range events {
		result = append(result, event["type"])
	}
	return result
}
func quoted(value string) string { encoded, _ := json.Marshal(value); return string(encoded) }
