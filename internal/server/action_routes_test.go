package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	gripi "github.com/melounvitek/gripi"
	"github.com/melounvitek/gripi/internal/config"
	gateway "github.com/melounvitek/gripi/internal/server"
	"github.com/melounvitek/gripi/internal/sessions"
)

func TestSavingTheDefaultModelIsExplicitAndOnlyOnMain(t *testing.T) {
	handler, session, _, project := fakePiGateway(t)
	settings := func() string {
		t.Helper()
		response := serveAction(handler, getActionRequest("/sessions/model_settings?session="+url.QueryEscape(session)))
		if response.Code != http.StatusOK {
			t.Fatalf("model settings = %d %s", response.Code, response.Body)
		}
		return response.Body.String()
	}
	fields := map[string]string{"session": session, "provider": "e2e", "model": "contract-model", "thinking": "high"}
	apply := func(status int) {
		t.Helper()
		response := serveAction(handler, formActionRequest("/sessions/model_settings", fields, true))
		if response.Code != status {
			t.Fatalf("apply = %d %s", response.Code, response.Body)
		}
	}
	apply(http.StatusOK)
	if got := settings(); !strings.Contains(got, `"canSaveDefault":true`) || !strings.Contains(got, `"defaultModel":null`) {
		t.Fatal(got)
	}
	fields["saveDefault"] = "true"
	apply(http.StatusOK)
	if got := settings(); !strings.Contains(got, `"defaultModel":{"id":"contract-model","provider":"e2e"}`) {
		t.Fatal(got)
	}
	handler.(interface{ SetWorkers(gateway.Workers) }).SetWorkers(&fakeWorkers{repository: project, placed: map[string]bool{session: true}})
	fields["model"] = "fixture-model"
	apply(http.StatusUnprocessableEntity)
	if got := settings(); !strings.Contains(got, `"canSaveDefault":false`) || !strings.Contains(got, `"defaultModel":{"id":"contract-model","provider":"e2e"}`) {
		t.Fatal(got)
	}
}

func TestGoGatewayMutationRoutesUseNativeFakePiContracts(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	sessionsRoot := filepath.Join(home, ".pi", "agent", "sessions")
	attachmentsRoot := filepath.Join(home, ".pi", "gripi", "attachments")
	project := filepath.Join(root, "project")
	for _, directory := range []string{sessionsRoot, attachmentsRoot, project} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	sessionPath := filepath.Join(sessionsRoot, "fixture.jsonl")
	writeActionSession(t, sessionPath, project)
	_, file, _, _ := runtime.Caller(0)
	fakePi := filepath.Join(filepath.Dir(file), "..", "..", "e2e", "support", "fake_pi.mjs")
	fakeLog := filepath.Join(root, "fake-pi.log")
	t.Setenv("GRIPI_E2E_SESSIONS_ROOT", sessionsRoot)
	t.Setenv("GRIPI_E2E_FAKE_PI_LOG", fakeLog)
	cfg := config.Config{
		Address: "127.0.0.1:4567", Environment: "test", Home: home,
		SessionsRoot: sessionsRoot, AttachmentsRoot: attachmentsRoot,
		ReadStatePath: filepath.Join(root, "read.json"), PinnedSessionsPath: filepath.Join(root, "pinned.json"),
		BrowserAccessPath: filepath.Join(root, "browser.json"), BrowserAuthDisabled: true,
		PiCommand: []string{"node", fakePi}, RPCIdleTimeout: 0,
	}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if closer, ok := handler.(interface{ Close(context.Context) error }); ok {
			_ = closer.Close(context.Background())
		}
	}()

	prompt := multipartRequest(t, "/prompt", map[string]string{"session": sessionPath, "message": "Go mutation integration"}, "images[]", "fixture.png", "image/png", []byte("fixture-image"))
	prompt.Header.Set("Accept", "application/json")
	promptResponse := serveAction(handler, prompt)
	if promptResponse.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", promptResponse.Code, promptResponse.Body.String())
	}
	var promptPayload map[string]any
	decodeActionJSON(t, promptResponse, &promptPayload)
	if promptPayload["session"] != sessionPath || !strings.Contains(promptPayload["redirect"].(string), url.QueryEscape(sessionPath)) {
		t.Fatalf("prompt payload = %#v", promptPayload)
	}
	waitForDeferredSidebar(t, handler)
	metadata, err := os.ReadFile(filepath.Join(attachmentsRoot, sessions.SessionHash(sessionPath)+".jsonl"))
	if err != nil || !strings.Contains(string(metadata), `"count":1`) || !strings.Contains(string(metadata), `"mime_types":["image/png"]`) {
		t.Fatalf("attachment metadata = %s, %v", metadata, err)
	}

	waitForFakePiSettled(t, handler, sessionPath, 0)
	extensionImageRequest := multipartRequest(t, "/prompt", map[string]string{"session": sessionPath, "message": "/immediate-command"}, "images[]", "ignored.png", "image/png", []byte("ignored-extension-image"))
	extensionImageRequest.Header.Set("Accept", "application/json")
	extensionImage := serveAction(handler, extensionImageRequest)
	if extensionImage.Code != http.StatusOK {
		t.Fatalf("extension image = %d %s", extensionImage.Code, extensionImage.Body.String())
	}
	exported := serveAction(handler, formActionRequest("/sessions/export", map[string]string{"session": sessionPath, "filename": `..\Quarterly report`}, false))
	if exported.Code != http.StatusOK || exported.Header().Get("Content-Type") != "text/html; charset=utf-8" || exported.Header().Get("Content-Disposition") != `attachment; filename="Quarterly report.html"` || !strings.Contains(exported.Body.String(), "Fixture session export") {
		t.Fatalf("export = %d %#v %s", exported.Code, exported.Header(), exported.Body.String())
	}
	defaultExport := serveAction(handler, formActionRequest("/sessions/export", map[string]string{"session": sessionPath}, false))
	if defaultExport.Code != http.StatusOK || defaultExport.Header().Get("Content-Disposition") != `attachment; filename=pi-session-fixture.html` {
		t.Fatalf("default export = %d %#v %s", defaultExport.Code, defaultExport.Header(), defaultExport.Body.String())
	}

	reloaded := serveAction(handler, getActionRequest("/?session="+url.QueryEscape(sessionPath)))
	if reloaded.Code != http.StatusOK || !strings.Contains(reloaded.Body.String(), "/session_images/") || !strings.Contains(reloaded.Body.String(), `alt="Attached image"`) {
		t.Fatalf("reloaded attachment = %d %s", reloaded.Code, reloaded.Body.String())
	}
	bash := formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "!!printf go"}, true)
	bashResponse := serveAction(handler, bash)
	if bashResponse.Code != http.StatusOK || !strings.Contains(bashResponse.Body.String(), `"command":"bash"`) || !strings.Contains(bashResponse.Body.String(), `"exclude_from_context":true`) {
		t.Fatalf("bash = %d %s", bashResponse.Code, bashResponse.Body.String())
	}

	for _, command := range []struct{ name, input, behavior, message string }{
		{"login", "/login anthropic", "steer", "`/login` isn’t available in Gripi. Run `/login` in the Pi CLI, then restart the Gripi gateway to load the new credentials."},
		{"logout", "/logout", "steer", "`/logout` isn’t available in Gripi. Run `/logout` in the Pi CLI, then restart the Gripi gateway to reload credentials."},
	} {
		result := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": command.input, "streaming_behavior": command.behavior}, true))
		if result.Code != http.StatusOK || !strings.Contains(result.Body.String(), `"command":"`+command.name+`"`) || !strings.Contains(result.Body.String(), command.message) {
			t.Fatalf("%s = %d %s", command.name, result.Code, result.Body.String())
		}
	}

	beforeReload, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatal(err)
	}
	reload := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "/reload"}, true))
	if reload.Code != http.StatusOK || !strings.Contains(reload.Body.String(), `"command":"reload"`) {
		t.Fatalf("reload = %d %s", reload.Code, reload.Body.String())
	}
	if afterReload, err := os.ReadFile(sessionPath); err != nil || !bytes.Equal(afterReload, beforeReload) {
		t.Fatalf("reload changed Pi JSONL: %v", err)
	}

	settingsResponse := serveAction(handler, getActionRequest("/sessions/model_settings?session="+url.QueryEscape(sessionPath)))
	if settingsResponse.Code != http.StatusOK || !strings.Contains(settingsResponse.Body.String(), `"fixture-model"`) {
		t.Fatalf("model settings = %d %s", settingsResponse.Code, settingsResponse.Body.String())
	}
	var settingsPayload struct {
		ScopedModels []map[string]string `json:"scopedModels"`
	}
	decodeActionJSON(t, settingsResponse, &settingsPayload)
	if len(settingsPayload.ScopedModels) != 2 || settingsPayload.ScopedModels[1]["provider"] != "e2e" || settingsPayload.ScopedModels[1]["id"] != "contract-model" {
		t.Fatalf("scoped models = %#v", settingsPayload.ScopedModels)
	}
	setSettings := serveAction(handler, formActionRequest("/sessions/model_settings", map[string]string{"session": sessionPath, "provider": "e2e", "model": "contract-model", "thinking": "high"}, true))
	if setSettings.Code != http.StatusOK || !strings.Contains(setSettings.Body.String(), `"thinking":"high"`) {
		t.Fatalf("set model = %d %s", setSettings.Code, setSettings.Body.String())
	}
	cycle := serveAction(handler, formActionRequest("/sessions/cycle_thinking", map[string]string{"session": sessionPath}, true))
	if cycle.Code != http.StatusOK || !strings.Contains(cycle.Body.String(), `"thinking":"off"`) {
		t.Fatalf("cycle thinking = %d %s", cycle.Code, cycle.Body.String())
	}

	steerCursor := fakePiEventCursor(t, handler, sessionPath)
	steerStart := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "Start the steer scenario"}, true))
	if steerStart.Code != http.StatusOK {
		t.Fatalf("steer start = %d %s", steerStart.Code, steerStart.Body.String())
	}
	activeName := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "/name Active session", "streaming_behavior": "steer"}, true))
	if activeName.Code != http.StatusOK || !strings.Contains(activeName.Body.String(), `"command":"name"`) {
		t.Fatalf("active name = %d %s", activeName.Code, activeName.Body.String())
	}
	activeModel := serveAction(handler, formActionRequest("/sessions/model_settings", map[string]string{"session": sessionPath, "provider": "e2e", "model": "contract-model", "thinking": "off"}, true))
	if activeModel.Code != http.StatusOK || !strings.Contains(activeModel.Body.String(), `"thinking":"off"`) {
		t.Fatalf("active model = %d %s", activeModel.Code, activeModel.Body.String())
	}
	steeredSlash := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "/unknown-steer", "streaming_behavior": "steer"}, true))
	if steeredSlash.Code != http.StatusOK || !strings.Contains(steeredSlash.Body.String(), `"steer":true`) {
		t.Fatalf("steered slash = %d %s", steeredSlash.Code, steeredSlash.Body.String())
	}
	waitForFakePiSettled(t, handler, sessionPath, steerCursor)

	activeTreeStart := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "Start the steer scenario"}, true))
	if activeTreeStart.Code != http.StatusOK {
		t.Fatalf("active tree start = %d %s", activeTreeStart.Code, activeTreeStart.Body.String())
	}
	activeTree := serveAction(handler, formActionRequest("/sessions/tree", map[string]string{"session": sessionPath, "entry_id": "user-1", "summary_mode": "none"}, true))
	if activeTree.Code != http.StatusOK {
		t.Fatalf("active tree = %d %s", activeTree.Code, activeTree.Body.String())
	}

	followUpCursor := fakePiEventCursor(t, handler, sessionPath)
	followUpStart := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "Start the follow-up scenario"}, true))
	if followUpStart.Code != http.StatusOK {
		t.Fatalf("follow-up start = %d %s", followUpStart.Code, followUpStart.Body.String())
	}
	followUpCommand := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "/logout", "streaming_behavior": "follow_up"}, true))
	if followUpCommand.Code != http.StatusOK || !strings.Contains(followUpCommand.Body.String(), `"follow_up":true`) || strings.Contains(followUpCommand.Body.String(), `"command":"logout"`) {
		t.Fatalf("follow-up slash command = %d %s", followUpCommand.Code, followUpCommand.Body.String())
	}
	waitForFakePiSettled(t, handler, sessionPath, followUpCursor)

	tree := serveAction(handler, getActionRequest("/sessions/tree_entries?session="+url.QueryEscape(sessionPath)+"&filter=all"))
	if tree.Code != http.StatusOK || !strings.Contains(tree.Body.String(), `"settings"`) || !strings.Contains(tree.Body.String(), `"entries"`) {
		t.Fatalf("tree = %d %s", tree.Code, tree.Body.String())
	}
	var treePayload map[string]any
	decodeActionJSON(t, tree, &treePayload)
	entries := treePayload["entries"].([]any)
	entryID := entries[0].(map[string]any)["entryId"].(string)
	label := serveAction(handler, formActionRequest("/sessions/tree/label", map[string]string{"session": sessionPath, "entry_id": entryID, "label": "Checkpoint"}, true))
	if label.Code != http.StatusOK || !strings.Contains(label.Body.String(), `"label":"Checkpoint"`) {
		t.Fatalf("tree label = %d %s", label.Code, label.Body.String())
	}
	navigate := serveAction(handler, formActionRequest("/sessions/tree", map[string]string{"session": sessionPath, "entry_id": entryID, "summary_mode": "none"}, true))
	if navigate.Code != http.StatusOK || !strings.Contains(navigate.Body.String(), `"cancelled":false`) {
		t.Fatalf("tree navigate = %d %s", navigate.Code, navigate.Body.String())
	}

	compact := serveAction(handler, formActionRequest("/compact", map[string]string{"session": sessionPath, "instructions": "Keep decisions"}, false))
	if compact.Code != http.StatusSeeOther {
		t.Fatalf("compact = %d %s", compact.Code, compact.Body.String())
	}
	forkPoints := serveAction(handler, getActionRequest("/sessions/fork_messages?session="+url.QueryEscape(sessionPath)))
	if forkPoints.Code != http.StatusOK || !strings.Contains(forkPoints.Body.String(), `"entryId"`) {
		t.Fatalf("fork messages = %d %s", forkPoints.Code, forkPoints.Body.String())
	}
	imageCloneRequest := multipartRequest(t, "/prompt", map[string]string{"session": sessionPath, "message": "/clone"}, "images[]", "ignored.png", "image/png", []byte("ignored-image"))
	imageCloneRequest.Header.Set("Accept", "application/json")
	imageClone := serveAction(handler, imageCloneRequest)
	if imageClone.Code != http.StatusOK {
		t.Fatalf("image clone = %d %s", imageClone.Code, imageClone.Body.String())
	}
	clone := serveAction(handler, formActionRequest("/sessions/clone", map[string]string{"session": sessionPath}, true))
	if clone.Code != http.StatusOK {
		t.Fatalf("clone = %d %s", clone.Code, clone.Body.String())
	}
	var clonePayload map[string]any
	decodeActionJSON(t, clone, &clonePayload)
	clonePath := clonePayload["session"].(string)
	if clonePath == sessionPath || !strings.Contains(clonePayload["redirect"].(string), url.QueryEscape(clonePath)) {
		t.Fatalf("clone payload = %#v", clonePayload)
	}
	fork := serveAction(handler, formActionRequest("/sessions/fork", map[string]string{"session": clonePath, "entry_id": entryID}, true))
	if fork.Code != http.StatusOK || !strings.Contains(fork.Body.String(), `"text"`) {
		t.Fatalf("fork = %d %s", fork.Code, fork.Body.String())
	}
	var forkPayload map[string]any
	decodeActionJSON(t, fork, &forkPayload)
	forkPath := forkPayload["session"].(string)
	activeBeforeNew := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": forkPath, "message": "Start the steer scenario"}, true))
	if activeBeforeNew.Code != http.StatusOK {
		t.Fatalf("active before new = %d %s", activeBeforeNew.Code, activeBeforeNew.Body.String())
	}
	replaced := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": forkPath, "message": "/new", "streaming_behavior": "steer"}, true))
	if replaced.Code != http.StatusOK {
		t.Fatalf("active new = %d %s", replaced.Code, replaced.Body.String())
	}
	var replacedPayload map[string]any
	decodeActionJSON(t, replaced, &replacedPayload)
	if replacedPayload["session"] == forkPath {
		t.Fatalf("active new did not replace session: %#v", replacedPayload)
	}

	newSession := serveAction(handler, formActionRequest("/sessions/new_at_cwd", map[string]string{"cwd": project, "project": filepath.Join(root, "stale-project")}, true))
	if newSession.Code != http.StatusOK || !strings.Contains(newSession.Body.String(), `"session"`) {
		t.Fatalf("new session = %d %s", newSession.Code, newSession.Body.String())
	}
	var newPayload map[string]any
	decodeActionJSON(t, newSession, &newPayload)
	if strings.Contains(newPayload["redirect"].(string), "project=") {
		t.Fatalf("new session redirect retained stale project filter: %#v", newPayload)
	}
	pendingPath := newPayload["session"].(string)
	pendingPage := serveAction(handler, getActionRequest("/?session="+url.QueryEscape(pendingPath)))
	if pendingPage.Code != http.StatusOK || !strings.Contains(pendingPage.Body.String(), "New session (pending first assistant response)") {
		t.Fatalf("pending session page = %d %s", pendingPage.Code, pendingPage.Body.String())
	}
	pendingPin := serveAction(handler, formActionRequest("/sessions/pin", map[string]string{"session": pendingPath, "pinned": "true"}, true))
	if pendingPin.Code != http.StatusOK || !strings.Contains(pendingPin.Body.String(), `"pinned":true`) {
		t.Fatalf("pending pin = %d %s", pendingPin.Code, pendingPin.Body.String())
	}
	pendingClone := serveAction(handler, formActionRequest("/sessions/clone", map[string]string{"session": pendingPath}, true))
	if pendingClone.Code != http.StatusOK {
		t.Fatalf("pending clone = %d %s", pendingClone.Code, pendingClone.Body.String())
	}
	sidebarAfterPendingClone := serveAction(handler, getActionRequest("/sidebar"))
	if strings.Contains(sidebarAfterPendingClone.Body.String(), pendingPath) {
		t.Fatalf("old pending session remained in sidebar: %s", sidebarAfterPendingClone.Body.String())
	}
	if !strings.Contains(sidebarAfterPendingClone.Body.String(), "<h2>Pinned</h2>") {
		t.Fatalf("pending pin did not follow clone: %s", sidebarAfterPendingClone.Body.String())
	}

	log, err := os.ReadFile(fakeLog)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{`"type":"prompt"`, `"streamingBehavior":"steer"`, `"message":"/unknown-steer"`, `"streamingBehavior":"followUp"`, `"message":"/logout"`, `"mimeType":"image/png"`, `"type":"export_html"`, `"type":"bash"`, `"excludeFromContext":true`, `"type":"set_model"`, `"modelId":"contract-model"`, `/gripi_reload`, `/gripi_tree_snapshot`, `"type":"compact"`, `"type":"clone"`, `"type":"fork"`, `"type":"new_session"`} {
		if !strings.Contains(string(log), expected) {
			t.Errorf("fake Pi log does not contain %s", expected)
		}
	}
	extensionCommandChecked := false
	for _, line := range strings.Split(strings.TrimSpace(string(log)), "\n") {
		var entry struct {
			Command struct {
				Type       string `json:"type"`
				Message    string `json:"message"`
				OutputPath string `json:"outputPath"`
				Images     []any  `json:"images"`
			} `json:"command"`
		}
		if json.Unmarshal([]byte(line), &entry) == nil && entry.Command.Message == "/immediate-command" {
			extensionCommandChecked = true
			if len(entry.Command.Images) != 0 {
				t.Fatalf("extension command received ignored images: %#v", entry.Command.Images)
			}
		}
		if entry.Command.Type == "export_html" {
			if _, err := os.Stat(entry.Command.OutputPath); !os.IsNotExist(err) {
				t.Fatalf("temporary export was not removed: %s (%v)", entry.Command.OutputPath, err)
			}
		}
	}
	if !extensionCommandChecked {
		t.Fatal("fake Pi did not receive the extension command")
	}
	for _, localCommand := range []string{"/login anthropic"} {
		if strings.Contains(string(log), localCommand) {
			t.Errorf("fake Pi received local command %q", localCommand)
		}
	}
}

func TestGoGatewayRejectsInvalidMutationValuesBeforeStartingPi(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	sessionsRoot := filepath.Join(root, "sessions")
	if err := os.MkdirAll(project, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sessionsRoot, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(sessionsRoot, "session.jsonl")
	writeActionSession(t, path, project)
	cfg := config.Config{Address: "127.0.0.1:4567", Environment: "test", Home: root, SessionsRoot: sessionsRoot, AttachmentsRoot: filepath.Join(root, "attachments"), ReadStatePath: filepath.Join(root, "read"), PinnedSessionsPath: filepath.Join(root, "pinned"), BrowserAccessPath: filepath.Join(root, "browser"), BrowserAuthDisabled: true, PiCommand: []string{"false"}}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name, route string
		values      map[string]string
		message     string
	}{
		{"empty prompt", "/prompt", map[string]string{"session": path, "message": "  "}, "Message cannot be empty"},
		{"streaming behavior", "/prompt", map[string]string{"session": path, "message": "hello", "streaming_behavior": "later"}, "Invalid streaming behavior"},
		{"thinking level", "/sessions/model_settings", map[string]string{"session": path, "provider": "e2e", "model": "fixture", "thinking": "extreme"}, "Invalid thinking level"},
		{"provider bytes", "/sessions/model_settings", map[string]string{"session": path, "provider": strings.Repeat("p", providerIDTestBytes+1), "model": "fixture", "thinking": "off"}, "Provider is too long"},
		{"model bytes", "/sessions/model_settings", map[string]string{"session": path, "provider": "e2e", "model": strings.Repeat("m", modelIDTestBytes+1), "thinking": "off"}, "Model is too long"},
		{"export filename", "/sessions/export", map[string]string{"session": path, "filename": strings.Repeat("x", exportFilenameTestBytes)}, "Export filename is too long"},
		{"tree entry", "/sessions/tree", map[string]string{"session": path, "entry_id": strings.Repeat("x", treeEntryIDTestBytes+1)}, "Tree entry id is too long"},
		{"fork entry", "/sessions/fork", map[string]string{"session": path, "entry_id": strings.Repeat("x", treeEntryIDTestBytes+1)}, "Fork entry id is too long"},
		{"tree label", "/sessions/tree/label", map[string]string{"session": path, "entry_id": "entry", "label": strings.Repeat("x", treeLabelTestBytes+1)}, "Label is too long"},
		{"extension id", "/extension_ui_response", map[string]string{"session": path, "id": strings.Repeat("x", extensionIDTestBytes+1), "cancelled": "true"}, "Missing extension UI request id"},
		// The lower per-value cap avoids retaining a giant editor response while preserving normal Pi editor workflows.
		{"extension value", "/extension_ui_response", map[string]string{"session": path, "id": "dialog", "value": strings.Repeat("x", extensionValueTestBytes+1)}, "Extension UI response is too long"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			result := serveAction(handler, formActionRequest(test.route, test.values, true))
			if result.Code != http.StatusBadRequest || !strings.Contains(result.Body.String(), test.message) {
				t.Fatalf("response = %d %s", result.Code, result.Body.String())
			}
		})
	}
}

const (
	treeEntryIDTestBytes    = 1_024
	treeLabelTestBytes      = 4_096
	extensionIDTestBytes    = 1_024
	providerIDTestBytes     = 4_096
	modelIDTestBytes        = 4_096
	extensionValueTestBytes = 1 << 20
	exportFilenameTestBytes = 256
)

func TestGoGatewayRejectsForgedSessionPathsWithoutStartingPi(t *testing.T) {
	root := t.TempDir()
	sessionsRoot := filepath.Join(root, "sessions")
	if err := os.Mkdir(sessionsRoot, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "pi-started")
	script := filepath.Join(root, "pi")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ntouch "+marker+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{Address: "127.0.0.1:4567", Environment: "test", Home: root, SessionsRoot: sessionsRoot, AttachmentsRoot: filepath.Join(root, "attachments"), BrowserAccessPath: filepath.Join(root, "browser"), BrowserAuthDisabled: true, PiCommand: []string{script}}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range []string{"/sessions/new", "/sessions/export", "/abort"} {
		response := serveAction(handler, formActionRequest(route, map[string]string{"session": filepath.Join(root, "forged.jsonl")}, true))
		if response.Code != http.StatusNotFound {
			t.Fatalf("%s = %d %s", route, response.Code, response.Body.String())
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("Pi start marker error = %v", err)
	}
}

func TestGoGatewayValidatesAndBrowsesNewSessionDirectories(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"alpha", "alpine", ".away", "beta"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	cfg := config.Config{Address: "127.0.0.1:4567", Environment: "test", Home: root, SessionsRoot: filepath.Join(root, "sessions"), AttachmentsRoot: filepath.Join(root, "attachments"), BrowserAccessPath: filepath.Join(root, "browser.json"), BrowserAuthDisabled: true, PiCommand: []string{"false"}}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	validate := serveAction(handler, getActionRequest("/sessions/validate_cwd?cwd="+url.QueryEscape(filepath.Join(root, "alpha"))))
	if validate.Code != http.StatusOK || !strings.Contains(validate.Body.String(), `"valid":true`) {
		t.Fatalf("validate = %d %s", validate.Code, validate.Body.String())
	}
	tilde := serveAction(handler, getActionRequest("/sessions/validate_cwd?cwd="+url.QueryEscape("~/alpha")))
	if tilde.Code != http.StatusOK || !strings.Contains(tilde.Body.String(), filepath.Join(root, "alpha")) {
		t.Fatalf("tilde validate = %d %s", tilde.Code, tilde.Body.String())
	}
	// Hidden folders are listed too; the picker decides when to show them.
	browse := serveAction(handler, getActionRequest("/sessions/browse_cwd?cwd="+url.QueryEscape("~")))
	for _, name := range []string{".away", "alpha", "alpine", "beta"} {
		if browse.Code != http.StatusOK || !strings.Contains(browse.Body.String(), filepath.Join(root, name)) {
			t.Fatalf("browse misses %s: %d %s", name, browse.Code, browse.Body.String())
		}
	}
	missing := serveAction(handler, getActionRequest("/sessions/browse_cwd?cwd="+url.QueryEscape("~/al")))
	if missing.Code != http.StatusOK || !strings.Contains(missing.Body.String(), `"valid":false`) {
		t.Fatalf("browse of a missing folder = %d %s", missing.Code, missing.Body.String())
	}
	invalid := serveAction(handler, getActionRequest("/sessions/validate_cwd?cwd="+url.QueryEscape(filepath.Join(root, "missing"))))
	if invalid.Code != http.StatusUnprocessableEntity || !strings.Contains(invalid.Body.String(), `"valid":false`) {
		t.Fatalf("invalid = %d %s", invalid.Code, invalid.Body.String())
	}
	inaccessible := filepath.Join(root, "inaccessible")
	if err := os.Mkdir(inaccessible, 0400); err != nil {
		t.Fatal(err)
	}
	blocked := serveAction(handler, getActionRequest("/sessions/validate_cwd?cwd="+url.QueryEscape(inaccessible)))
	if blocked.Code != http.StatusUnprocessableEntity || !strings.Contains(blocked.Body.String(), "Directory is not accessible") {
		t.Fatalf("inaccessible = %d %s", blocked.Code, blocked.Body.String())
	}
	if listed := serveAction(handler, getActionRequest("/sessions/browse_cwd?cwd="+url.QueryEscape(root))); strings.Contains(listed.Body.String(), "inaccessible") {
		t.Fatalf("browse lists an inaccessible folder: %s", listed.Body.String())
	}
}

func TestNewSessionSaysWhyPiCouldNotStart(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "pi")
	for _, test := range []struct {
		command []string
		want    string
	}{
		{[]string{missing}, "Pi could not start: fork/exec " + missing + ": no such file or directory"},
		{[]string{"false"}, "Pi could not start: it exited before the session was ready"},
	} {
		cfg := testConfig(t)
		cfg.PiCommand = test.command
		response := serveAction(newHandler(t, cfg), formActionRequest("/sessions/new_at_cwd", map[string]string{"cwd": t.TempDir()}, true))
		var payload map[string]any
		decodeActionJSON(t, response, &payload)
		if response.Code != http.StatusBadGateway || payload["error"] != test.want {
			t.Fatalf("%v: %d %v", test.command, response.Code, payload["error"])
		}
	}
}

func TestSessionRenameAndDeleteUseNativePiSemantics(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	sessionsRoot := filepath.Join(home, ".pi", "agent", "sessions")
	attachmentsRoot := filepath.Join(home, ".pi", "gripi", "attachments")
	project := filepath.Join(root, "project")
	for _, directory := range []string{sessionsRoot, attachmentsRoot, project} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	currentPath := filepath.Join(sessionsRoot, "current.jsonl")
	targetPath := filepath.Join(sessionsRoot, "target.jsonl")
	writeActionSession(t, currentPath, project)
	writeActionSession(t, targetPath, project)
	_, file, _, _ := runtime.Caller(0)
	fakePi := filepath.Join(filepath.Dir(file), "..", "..", "e2e", "support", "fake_pi.mjs")
	t.Setenv("GRIPI_E2E_SESSIONS_ROOT", sessionsRoot)
	cfg := config.Config{
		Address: "127.0.0.1:4567", Environment: "test", Home: home,
		SessionsRoot: sessionsRoot, AttachmentsRoot: attachmentsRoot,
		ReadStatePath: filepath.Join(root, "read.json"), PinnedSessionsPath: filepath.Join(root, "pinned.json"),
		BrowserAccessPath: filepath.Join(root, "browser.json"), BrowserAuthDisabled: true,
		PiCommand: []string{"node", fakePi}, RPCIdleTimeout: time.Hour,
	}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if closer, ok := handler.(interface{ Close(context.Context) error }); ok {
			_ = closer.Close(context.Background())
		}
	}()

	rename := serveAction(handler, formActionRequest("/sessions/rename", map[string]string{"session": targetPath, "name": "Renamed in sidebar"}, true))
	if rename.Code != http.StatusOK || !strings.Contains(rename.Body.String(), `"name":"Renamed in sidebar"`) {
		t.Fatalf("rename = %d %s", rename.Code, rename.Body.String())
	}
	contents, err := os.ReadFile(targetPath)
	if err != nil || !strings.Contains(string(contents), `"type":"session_info"`) || !strings.Contains(string(contents), `"name":"Renamed in sidebar"`) {
		t.Fatalf("renamed session = %s, %v", contents, err)
	}
	started := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": targetPath, "message": "Start the steer scenario"}, true))
	if started.Code != http.StatusOK {
		t.Fatalf("start target = %d %s", started.Code, started.Body.String())
	}
	busyDelete := serveAction(handler, formActionRequest("/sessions/delete", map[string]string{"session": targetPath, "current_session": currentPath}, true))
	if busyDelete.Code != http.StatusConflict || !strings.Contains(busyDelete.Body.String(), "Cannot delete a running session") {
		t.Fatalf("busy delete = %d %s", busyDelete.Code, busyDelete.Body.String())
	}
	if _, err := os.Stat(targetPath); err != nil {
		t.Fatalf("busy session was deleted: %v", err)
	}
	aborted := serveAction(handler, formActionRequest("/abort", map[string]string{"session": targetPath}, true))
	if aborted.Code != http.StatusOK {
		t.Fatalf("abort target = %d %s", aborted.Code, aborted.Body.String())
	}
	waitForFakePiSettled(t, handler, targetPath, 0)

	currentDelete := serveAction(handler, formActionRequest("/sessions/delete", map[string]string{"session": currentPath, "current_session": currentPath}, true))
	if currentDelete.Code != http.StatusConflict || !strings.Contains(currentDelete.Body.String(), "Cannot delete the current session") {
		t.Fatalf("current delete = %d %s", currentDelete.Code, currentDelete.Body.String())
	}
	if _, err := os.Stat(currentPath); err != nil {
		t.Fatalf("current session was deleted: %v", err)
	}

	pin := serveAction(handler, formActionRequest("/sessions/pin", map[string]string{"session": targetPath, "pinned": "true"}, true))
	if pin.Code != http.StatusOK {
		t.Fatalf("pin = %d %s", pin.Code, pin.Body.String())
	}
	attachmentDirectory := filepath.Join(attachmentsRoot, sessions.SessionHash(targetPath))
	if err := os.MkdirAll(attachmentDirectory, 0700); err != nil {
		t.Fatal(err)
	}
	attachmentMetadata := filepath.Join(attachmentsRoot, sessions.SessionHash(targetPath)+".jsonl")
	if err := os.WriteFile(attachmentMetadata, []byte("metadata"), 0600); err != nil {
		t.Fatal(err)
	}

	deleted := serveAction(handler, formActionRequest("/sessions/delete", map[string]string{"session": targetPath, "current_session": currentPath}, true))
	if deleted.Code != http.StatusOK || !strings.Contains(deleted.Body.String(), `"deleted":true`) {
		t.Fatalf("delete = %d %s", deleted.Code, deleted.Body.String())
	}
	for _, path := range []string{targetPath, attachmentDirectory, attachmentMetadata} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("deleted path remains at %s: %v", path, err)
		}
	}
	pinned, err := os.ReadFile(cfg.PinnedSessionsPath)
	if err != nil || strings.Contains(string(pinned), targetPath) {
		t.Fatalf("pinned state = %s, %v", pinned, err)
	}
}

func TestDeletingASessionDoesNotWaitForACloneThatWaitsOnADialog(t *testing.T) {
	handler, sessionPath, waitForDialog := startConfirmCloneGateway(t)
	created := serveAction(handler, formActionRequest("/sessions/new", map[string]string{"session": sessionPath}, true))
	if created.Code != http.StatusOK {
		t.Fatalf("new session = %d %s", created.Code, created.Body.String())
	}
	var newSession struct{ Session string }
	decodeActionJSON(t, created, &newSession)
	go serveAction(handler, formActionRequest("/sessions/clone", map[string]string{"session": sessionPath}, true))
	waitForDialog()

	deleted := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		deleted <- serveAction(handler, formActionRequest("/sessions/delete", map[string]string{"session": newSession.Session}, true))
	}()
	select {
	case response := <-deleted:
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"deleted":true`) {
			t.Fatalf("delete = %d %s", response.Code, response.Body.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deleting another session waited for the clone")
	}
}

func TestAnsweringADialogLetsTheCloneThatWaitsOnItFinish(t *testing.T) {
	handler, sessionPath, waitForDialog := startConfirmCloneGateway(t)
	cloned := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		cloned <- serveAction(handler, formActionRequest("/sessions/clone", map[string]string{"session": sessionPath}, true))
	}()
	waitForDialog()

	answered := serveAction(handler, formActionRequest("/extension_ui_response", map[string]string{"session": sessionPath, "id": "e2e-confirm-clone", "confirmed": "true"}, true))
	if answered.Code != http.StatusOK {
		t.Fatalf("answer = %d %s", answered.Code, answered.Body.String())
	}
	select {
	case response := <-cloned:
		var clone struct{ Session string }
		decodeActionJSON(t, response, &clone)
		if response.Code != http.StatusOK || clone.Session == "" || clone.Session == sessionPath {
			t.Fatalf("clone = %d %+v", response.Code, clone)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the clone did not finish after the answer")
	}
}

func TestLeavingACloneThatWaitsOnADialogFreesTheSession(t *testing.T) {
	handler, sessionPath, waitForDialog := startConfirmCloneGateway(t)
	ctx, cancel := context.WithCancel(context.Background())
	left := make(chan struct{})
	go func() {
		serveAction(handler, formActionRequest("/sessions/clone", map[string]string{"session": sessionPath}, true).WithContext(ctx))
		close(left)
	}()
	waitForDialog()

	cancel()
	select {
	case <-left:
	case <-time.After(5 * time.Second):
		t.Fatal("the clone outlived its request")
	}
	prompted := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": sessionPath, "message": "Still there?"}, true))
	if prompted.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompted.Code, prompted.Body.String())
	}
}

// startConfirmCloneGateway serves a saved session through the fake Pi, which asks before it clones a session, as an
// extension can. waitForDialog returns once the gateway has the question.
func startConfirmCloneGateway(t *testing.T) (handler http.Handler, sessionPath string, waitForDialog func()) {
	t.Helper()
	root := t.TempDir()
	home := filepath.Join(root, "home")
	sessionsRoot := filepath.Join(home, ".pi", "agent", "sessions")
	project := filepath.Join(root, "project")
	for _, directory := range []string{sessionsRoot, project} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	sessionPath = filepath.Join(sessionsRoot, "fixture.jsonl")
	writeActionSession(t, sessionPath, project)
	_, file, _, _ := runtime.Caller(0)
	fakeLog := filepath.Join(root, "fake-pi.log")
	t.Setenv("GRIPI_E2E_SESSIONS_ROOT", sessionsRoot)
	t.Setenv("GRIPI_E2E_FAKE_PI_LOG", fakeLog)
	t.Setenv("GRIPI_E2E_CONFIRM_CLONE", "1")
	cfg := config.Config{
		Address: "127.0.0.1:4567", Environment: "test", Home: home,
		SessionsRoot: sessionsRoot, AttachmentsRoot: filepath.Join(home, ".pi", "gripi", "attachments"),
		ReadStatePath: filepath.Join(root, "read.json"), PinnedSessionsPath: filepath.Join(root, "pinned.json"),
		BrowserAccessPath: filepath.Join(root, "browser.json"), BrowserAuthDisabled: true,
		PiCommand: []string{"node", filepath.Join(filepath.Dir(file), "..", "..", "e2e", "support", "fake_pi.mjs")}, RPCIdleTimeout: time.Hour,
	}
	handler, err := gateway.NewPiHandler(cfg, gripi.WebFiles)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if closer, ok := handler.(interface{ Close(context.Context) error }); ok {
			_ = closer.Close(context.Background())
		}
	})
	return handler, sessionPath, func() {
		t.Helper()
		// Polls for events only once the clone has the session, as one that checks the session file just when the
		// clone starts makes the clone fail as busy.
		dialogShown := func() bool {
			log, _ := os.ReadFile(fakeLog)
			if !strings.Contains(string(log), `"type":"clone"`) {
				return false
			}
			response := serveAction(handler, getActionRequest("/events?session="+url.QueryEscape(sessionPath)))
			return response.Code == http.StatusOK && strings.Contains(response.Body.String(), `"id":"e2e-confirm-clone"`)
		}
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
			if dialogShown() {
				return
			}
		}
		t.Fatal("fake Pi did not ask before the clone")
	}
}

func waitForDeferredSidebar(t *testing.T, handler http.Handler) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		sidebar := serveAction(handler, getActionRequest("/sidebar"))
		if sidebar.Code == http.StatusOK && strings.Contains(sidebar.Body.String(), "data-sidebar-metadata-deferred") {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("sidebar metadata was not deferred while Pi was busy")
}

func fakePiEventCursor(t *testing.T, handler http.Handler, sessionPath string) int64 {
	t.Helper()
	response := serveAction(handler, getActionRequest("/events?session="+url.QueryEscape(sessionPath)))
	if response.Code != http.StatusOK {
		t.Fatalf("events = %d %s", response.Code, response.Body.String())
	}
	var payload struct {
		LastSeq int64 `json:"last_seq"`
	}
	decodeActionJSON(t, response, &payload)
	return payload.LastSeq
}

func waitForFakePiSettled(t *testing.T, handler http.Handler, sessionPath string, after int64) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		response := serveAction(handler, getActionRequest(fmt.Sprintf("/events?session=%s&after=%d", url.QueryEscape(sessionPath), after)))
		if response.Code == http.StatusOK && strings.Contains(response.Body.String(), `"type":"agent_settled"`) && strings.Contains(response.Body.String(), `"gateway_busy":false`) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("fake Pi did not settle")
}

func writeActionSession(t *testing.T, path, cwd string) {
	t.Helper()
	records := []map[string]any{
		{"type": "session", "version": 3, "id": "go-action", "timestamp": "2026-01-01T00:00:00Z", "cwd": cwd},
		{"type": "message", "id": "user-1", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Fixture prompt"}}, "timestamp": 1_767_225_601_000}},
		{"type": "message", "id": "assistant-1", "parentId": "user-1", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "Fixture answer"}}, "stopReason": "stop", "timestamp": 1_767_225_602_000}},
	}
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	encoder := json.NewEncoder(file)
	for _, record := range records {
		if err := encoder.Encode(record); err != nil {
			t.Fatal(err)
		}
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}

func multipartRequest(t *testing.T, target string, fields map[string]string, fileField, fileName, contentType string, contents []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for key, value := range fields {
		if err := writer.WriteField(key, value); err != nil {
			t.Fatal(err)
		}
	}
	header := make(map[string][]string)
	header["Content-Disposition"] = []string{fmt.Sprintf(`form-data; name="%s"; filename="%s"`, fileField, fileName)}
	header["Content-Type"] = []string{contentType}
	part, err := writer.CreatePart(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(contents); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4567"+target, &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	return request
}

func formActionRequest(target string, fields map[string]string, jsonResponse bool) *http.Request {
	values := url.Values{}
	for key, value := range fields {
		values.Set(key, value)
	}
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4567"+target, strings.NewReader(values.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if jsonResponse {
		request.Header.Set("Accept", "application/json")
	}
	return request
}

func getActionRequest(target string) *http.Request {
	return httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4567"+target, nil)
}

func serveAction(handler http.Handler, request *http.Request) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func decodeActionJSON(t *testing.T, response *httptest.ResponseRecorder, target any) {
	t.Helper()
	if err := json.NewDecoder(response.Body).Decode(target); err != nil && err != io.EOF {
		t.Fatal(err)
	}
}
