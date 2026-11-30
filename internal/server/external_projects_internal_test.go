package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	gripi "github.com/melounvitek/gripi"
	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/agent/pi/rpc"
	"github.com/melounvitek/gripi/internal/agent/pi/sessionfile"
	"github.com/melounvitek/gripi/internal/config"
)

func TestNewCLIProjectsStayOutOfSelectorsUntilTakeoverAcrossRestarts(t *testing.T) {
	root := t.TempDir()
	writeNotificationSession(t, root, "Existing project")
	cfg := config.Config{Home: root, SessionsRoot: root, ReadStatePath: filepath.Join(root, "read.json"), PinnedSessionsPath: filepath.Join(root, "pins.json"), BrowserAuthDisabled: true}
	start := func() *Handler {
		handler, err := NewPiHandler(cfg, gripi.WebFiles)
		if err != nil {
			t.Fatal(err)
		}
		result := handler.(*Handler)
		t.Cleanup(func() { _ = result.Close(context.Background()) })
		return result
	}
	handler := start()
	// The CLI session starts after gateway startup, before any page was requested.
	cwd := filepath.Join(root, "cli-project")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "cli-session.jsonl")
	writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "cli", "timestamp": "2026-01-01T00:00:00Z", "cwd": cwd}})
	check := func(app *application, adopted bool) {
		t.Helper()
		for _, target := range []string{"/sidebar?no_session=1", "/?session=" + url.QueryEscape(path)} {
			view, err := app.preparePage(httptest.NewRequest(http.MethodGet, "http://app.test"+target, nil), strings.HasPrefix(target, "/?"))
			if err != nil {
				t.Fatal(err)
			}
			if len(view.Sessions) != 2 {
				t.Fatalf("CLI session disappeared from All projects: %d sessions", len(view.Sessions))
			}
			for _, projects := range [][]string{view.KnownCWDs, view.NewSessionCWDs} {
				if !slices.Contains(projects, root) || slices.Contains(projects, cwd) != adopted {
					t.Fatalf("adopted=%t projects=%v", adopted, projects)
				}
			}
		}
	}
	check(handler.app, false)
	if err := handler.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	handler = start()
	check(handler.app, false)

	app := handler.app
	client := &remapClient{position: rpc.SessionEntries{Known: true, LeafID: "external"}}
	app.rpcClients = agent.NewRegistry(func(string) (agent.Client, error) { return client, nil }, nil)
	app.guard = sessionfile.NewSynchronizer(app.rpcClients)
	if _, err := inspectGuard(app.guard, context.Background(), path, false); err != nil {
		t.Fatal(err)
	}
	appendExternalSessionReply(t, path, "external", "")
	check(app, false)
	request := httptest.NewRequest(http.MethodPost, "http://app.test/sessions/takeover", strings.NewReader(url.Values{"session": {path}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()
	app.takeOverSession(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("takeover = %d: %s", response.Code, response.Body.String())
	}
	check(app, true)
	if err := handler.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	check(start().app, true)
}

func TestCreatingSessionInGripiAddsItsProject(t *testing.T) {
	app, _, _ := externalSessionTestApplication(t)
	cwd := filepath.Join(app.config.Home, "new-project")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(app.config.SessionsRoot, "gateway-session.jsonl")
	app.newRPCClient = func(string, string, string, string) (agent.Client, error) {
		writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "gateway", "timestamp": "2026-01-01T00:00:00Z", "cwd": cwd}})
		return &remapClient{state: map[string]any{"data": map[string]any{"sessionFile": path}}}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "http://app.test/sessions/new_at_cwd", strings.NewReader(url.Values{"cwd": {cwd}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()
	app.newSessionAtCWD(response, request)
	if response.Code != http.StatusSeeOther {
		t.Fatalf("create session = %d: %s", response.Code, response.Body.String())
	}
	view, err := app.preparePage(httptest.NewRequest(http.MethodGet, "http://app.test/sidebar?no_session=1", nil), false)
	if err != nil || !slices.Contains(view.KnownCWDs, cwd) || !slices.Contains(view.NewSessionCWDs, cwd) {
		t.Fatalf("new gateway project missing: view=%#v, %v", view, err)
	}
	projects, err := app.gatewayState.ProjectCWDs(nil)
	if err != nil || !projects[cwd] {
		t.Fatalf("gateway project not persisted: %v, %v", projects, err)
	}
}

func TestCreatingSessionInGitWorktreeLeavesItOutOfProjects(t *testing.T) {
	app, _, _ := externalSessionTestApplication(t)
	repository := filepath.Join(app.config.Home, "repository")
	worktree := filepath.Join(app.config.Home, "worktree")
	for _, args := range [][]string{
		{"init", "-q", repository},
		{"-C", repository, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Start"},
		{"-C", repository, "worktree", "add", "-q", worktree},
	} {
		if output, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, output)
		}
	}
	path := filepath.Join(app.config.SessionsRoot, "worktree-session.jsonl")
	app.newRPCClient = func(string, string, string, string) (agent.Client, error) {
		writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "worktree", "timestamp": "2026-01-01T00:00:00Z", "cwd": worktree}})
		return &remapClient{state: map[string]any{"data": map[string]any{"sessionFile": path}}}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "http://app.test/sessions/new_at_cwd", strings.NewReader(url.Values{"cwd": {worktree}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()
	app.newSessionAtCWD(response, request)
	if response.Code != http.StatusSeeOther {
		t.Fatalf("create session = %d: %s", response.Code, response.Body.String())
	}
	view, err := app.preparePage(httptest.NewRequest(http.MethodGet, "http://app.test/sidebar?no_session=1", nil), false)
	if err != nil || slices.Contains(view.KnownCWDs, worktree) || slices.Contains(view.NewSessionCWDs, worktree) {
		t.Fatalf("worktree offered as a project: known=%v, new session=%v, %v", view.KnownCWDs, view.NewSessionCWDs, err)
	}
	projects, err := app.gatewayState.ProjectCWDs(nil)
	if err != nil || projects[worktree] {
		t.Fatalf("worktree persisted as a project: %v, %v", projects, err)
	}
}
