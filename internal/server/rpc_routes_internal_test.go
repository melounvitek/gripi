package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/agent"
	agentpi "github.com/melounvitek/gripi/internal/agent/pi"
	"github.com/melounvitek/gripi/internal/agent/pi/rpc"
	"github.com/melounvitek/gripi/internal/agent/pi/sessionfile"
	"github.com/melounvitek/gripi/internal/config"
	"github.com/melounvitek/gripi/internal/rendering"
	"github.com/melounvitek/gripi/internal/sessions"
)

func TestCanonicalRPCSessionPathMovesPendingClientAndGatewayState(t *testing.T) {
	root := t.TempDir()
	sessionsRoot := filepath.Join(root, "sessions")
	attachmentsRoot := filepath.Join(root, "attachments")
	project := filepath.Join(root, "project")
	for _, path := range []string{sessionsRoot, attachmentsRoot, project} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	realPath := filepath.Join(sessionsRoot, "real.jsonl")
	header := map[string]any{"type": "session", "version": 3, "id": "real", "cwd": project}
	encoded, _ := json.Marshal(header)
	if err := os.WriteFile(realPath, append(encoded, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	pendingPath := filepath.Join(sessionsRoot, "pending.jsonl")
	client := &remapClient{state: map[string]any{"type": "response", "success": true, "data": map[string]any{"sessionFile": realPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(pendingPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(pendingPath, project, "")
	gatewayState := sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(sessionsRoot, ""))
	if err := gatewayState.SetPinned(pendingPath, true); err != nil {
		t.Fatal(err)
	}
	metadata := filepath.Join(attachmentsRoot, sessions.SessionHash(pendingPath)+".jsonl")
	if err := os.WriteFile(metadata, []byte("gateway metadata\n"), 0600); err != nil {
		t.Fatal(err)
	}
	app := &application{config: config.Config{SessionsRoot: sessionsRoot, AttachmentsRoot: attachmentsRoot}, sessionStore: NewPiStore(sessionsRoot, ""), gatewayState: gatewayState, rpcClients: registry, pendingSessions: pending}

	result, err := app.canonicalRPCSessionPath(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), pendingPath)
	if err != nil || result != realPath {
		t.Fatalf("remapped path = %q, %v", result, err)
	}
	if registry.Active(pendingPath) || !registry.Active(realPath) {
		t.Fatal("client was not moved atomically")
	}
	if _, ok := pending.CWD(pendingPath); ok {
		t.Fatal("pending metadata remained")
	}
	if remapped, ok := pending.Resolve(pendingPath); !ok || remapped != realPath {
		t.Fatalf("pending remap alias = %q, %v", remapped, ok)
	}
	migrated, err := os.ReadFile(filepath.Join(attachmentsRoot, sessions.SessionHash(realPath)+".jsonl"))
	if err != nil || string(migrated) != "gateway metadata\n" {
		t.Fatalf("migrated metadata = %q, %v", migrated, err)
	}
	_, pinned, err := gatewayState.ReadAndObserve([]*agent.Session{{Path: realPath, CWD: project}}, nil, false, nil)
	if err != nil || !pinned[realPath] {
		t.Fatalf("migrated pin = %v, %v", pinned, err)
	}
	form := url.Values{"session": {pendingPath}, "pinned": {"false"}}
	request := httptest.NewRequest(http.MethodPost, "/sessions/pin", strings.NewReader(form.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response := httptest.NewRecorder()

	app.pinSession(response, request)

	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"session":"`+realPath+`"`) {
		t.Fatalf("stale pin request = %d %s", response.Code, response.Body.String())
	}
}

func TestCanonicalRPCSessionPathNormalizesNativePhysicalPathToConfiguredRoot(t *testing.T) {
	root := t.TempDir()
	physicalRoot := filepath.Join(root, "physical-sessions")
	configuredRoot := filepath.Join(root, "configured-sessions")
	attachmentsRoot := filepath.Join(root, "attachments")
	project := filepath.Join(root, "project")
	for _, path := range []string{physicalRoot, attachmentsRoot, project} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(physicalRoot, configuredRoot); err != nil {
		t.Fatal(err)
	}
	physicalPath := filepath.Join(physicalRoot, "real.jsonl")
	configuredPath := filepath.Join(configuredRoot, "real.jsonl")
	writeSessionRecords(t, physicalPath, []map[string]any{{"type": "session", "version": 3, "id": "real", "cwd": project}})
	pendingPath := filepath.Join(configuredRoot, "pending.jsonl")
	client := &remapClient{state: map[string]any{"success": true, "data": map[string]any{"sessionFile": physicalPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(pendingPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(pendingPath, project, "")
	metadata := filepath.Join(attachmentsRoot, sessions.SessionHash(pendingPath)+".jsonl")
	if err := os.WriteFile(metadata, []byte("gateway metadata\n"), 0600); err != nil {
		t.Fatal(err)
	}
	claimed := ""
	app := &application{
		config:          config.Config{SessionsRoot: configuredRoot, AttachmentsRoot: attachmentsRoot},
		sessionStore:    NewPiStore(configuredRoot, ""),
		rpcClients:      registry,
		pendingSessions: pending,
		claimSession:    func(_ *http.Request, path string) (bool, error) { claimed = path; return true, nil },
		gatewayState:    sessions.NewGatewayState(filepath.Join(root, "read"), filepath.Join(root, "pins"), NewPiStore(configuredRoot, "")),
	}
	if err := app.gatewayState.SetPinned(pendingPath, true); err != nil {
		t.Fatal(err)
	}

	result, err := app.canonicalRPCSessionPath(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), pendingPath)
	if err != nil || result != configuredPath || claimed != configuredPath {
		t.Fatalf("result = %q, claimed = %q, err = %v", result, claimed, err)
	}
	if registry.Active(pendingPath) || registry.Active(physicalPath) || !registry.Active(configuredPath) {
		t.Fatalf("active paths: pending=%v physical=%v configured=%v", registry.Active(pendingPath), registry.Active(physicalPath), registry.Active(configuredPath))
	}
	_, pinned, err := app.gatewayState.ReadAndObserve([]*agent.Session{{Path: configuredPath, CWD: project}}, nil, false, nil)
	if err != nil || len(pinned) != 1 || !pinned[configuredPath] {
		t.Fatalf("symlink remapped pin = %v, %v", pinned, err)
	}
	migrated, err := os.ReadFile(filepath.Join(attachmentsRoot, sessions.SessionHash(configuredPath)+".jsonl"))
	if err != nil || string(migrated) != "gateway metadata\n" {
		t.Fatalf("migrated metadata = %q, %v", migrated, err)
	}
}

func TestCanonicalRPCSessionPathNormalizesExistingPhysicalPath(t *testing.T) {
	root := t.TempDir()
	physicalRoot := filepath.Join(root, "physical-sessions")
	configuredRoot := filepath.Join(root, "configured-sessions")
	project := filepath.Join(root, "project")
	for _, path := range []string{physicalRoot, project} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(physicalRoot, configuredRoot); err != nil {
		t.Fatal(err)
	}
	physicalPath := filepath.Join(physicalRoot, "existing.jsonl")
	configuredPath := filepath.Join(configuredRoot, "existing.jsonl")
	writeSessionRecords(t, physicalPath, []map[string]any{{"type": "session", "version": 3, "id": "existing", "cwd": project}})
	created := atomic.Int32{}
	registry := agent.NewRegistry(func(string) (agent.Client, error) {
		created.Add(1)
		return &remapClient{}, nil
	}, nil)
	app := &application{config: config.Config{SessionsRoot: configuredRoot}, sessionStore: NewPiStore(configuredRoot, ""), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil)}
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)

	for _, path := range []string{physicalPath, configuredPath} {
		canonical, err := app.canonicalRPCSessionPath(request, path)
		if err != nil || canonical != configuredPath {
			t.Fatalf("canonical path for %q = %q, %v", path, canonical, err)
		}
		if err := registry.WithClient(request.Context(), canonical, func(agent.Client) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	if created.Load() != 1 || registry.Active(physicalPath) || !registry.Active(configuredPath) {
		t.Fatalf("created=%d physical=%v configured=%v", created.Load(), registry.Active(physicalPath), registry.Active(configuredPath))
	}
}

func TestStartNewSessionNormalizesANotYetExistingNativePath(t *testing.T) {
	root := t.TempDir()
	physicalRoot := filepath.Join(root, "physical-sessions")
	configuredRoot := filepath.Join(root, "configured-sessions")
	project := filepath.Join(root, "project")
	for _, path := range []string{physicalRoot, project} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(physicalRoot, configuredRoot); err != nil {
		t.Fatal(err)
	}
	physicalPath := filepath.Join(physicalRoot, "pending.jsonl")
	configuredPath := filepath.Join(configuredRoot, "pending.jsonl")
	client := &remapClient{state: map[string]any{"success": true, "data": map[string]any{"sessionFile": physicalPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	claimed := ""
	app := &application{
		config:          config.Config{SessionsRoot: configuredRoot},
		sessionStore:    NewPiStore(configuredRoot, ""),
		newRPCClient:    func(string, string, string, string) (agent.Client, error) { return client, nil },
		rpcClients:      registry,
		pendingSessions: agent.NewPendingSessionRegistry(nil),
		claimSession:    func(_ *http.Request, path string) (bool, error) { claimed = path; return true, nil },
	}

	result, err := app.startNewSession(httptest.NewRequest(http.MethodPost, "http://app.test/sessions/new", nil), project, "", "")
	if err != nil || result != configuredPath || claimed != configuredPath {
		t.Fatalf("result = %q, claimed = %q, err = %v", result, claimed, err)
	}
	if registry.Active(physicalPath) || !registry.Active(configuredPath) {
		t.Fatalf("active physical=%v configured=%v", registry.Active(physicalPath), registry.Active(configuredPath))
	}
	if cwd, ok := app.pendingSessions.CWD(configuredPath); !ok || cwd != project {
		t.Fatalf("pending cwd = %q, %v", cwd, ok)
	}
}

func TestCanonicalRPCSessionPathFinalizesPendingSessionAtSameConfiguredPath(t *testing.T) {
	root := t.TempDir()
	physicalRoot := filepath.Join(root, "physical-sessions")
	configuredRoot := filepath.Join(root, "configured-sessions")
	project := filepath.Join(root, "project")
	for _, path := range []string{physicalRoot, project} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(physicalRoot, configuredRoot); err != nil {
		t.Fatal(err)
	}
	physicalPath := filepath.Join(physicalRoot, "materialized.jsonl")
	configuredPath := filepath.Join(configuredRoot, "materialized.jsonl")
	writeSessionRecords(t, physicalPath, []map[string]any{{"type": "session", "version": 3, "id": "real", "cwd": project}})
	client := &remapClient{state: map[string]any{"success": true, "data": map[string]any{"sessionFile": physicalPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(configuredPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(configuredPath, project, "")
	app := &application{config: config.Config{SessionsRoot: configuredRoot, AttachmentsRoot: t.TempDir()}, sessionStore: NewPiStore(configuredRoot, ""), rpcClients: registry, pendingSessions: pending}

	result, err := app.canonicalRPCSessionPath(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), physicalPath)
	if err != nil || result != configuredPath || !registry.Active(configuredPath) {
		t.Fatalf("result=%q active=%v err=%v", result, registry.Active(configuredPath), err)
	}
	if _, ok := pending.CWD(configuredPath); ok {
		t.Fatal("materialized session remained pending")
	}
}

func TestCanonicalRPCSessionPathDoesNotInspectAnotherWorkspacePendingClient(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "target.jsonl")
	writeSessionRecords(t, target, []map[string]any{{"type": "session", "version": 3, "id": "target", "cwd": project}})
	pendingPath := filepath.Join(root, "other-pending.jsonl")
	client := &remapClient{state: map[string]any{"success": true, "data": map[string]any{"sessionFile": target}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(pendingPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(pendingPath, project, "")
	app := &application{config: config.Config{SessionsRoot: root}, sessionStore: NewPiStore(root, ""), rpcClients: registry, pendingSessions: pending,
		ownsSession: func(_ *http.Request, path string) bool { return path == target },
	}

	result, err := app.canonicalRPCSessionPath(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), target)
	if err != nil || result != target {
		t.Fatalf("result = %q, %v", result, err)
	}
	if calls := client.getStateCalls.Load(); calls != 0 {
		t.Fatalf("unowned client GetState calls = %d", calls)
	}
}

func TestPreparePageCanonicalizesSelectedPendingSessionBeforeBuildingView(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	realPath := filepath.Join(root, "real.jsonl")
	writeSessionRecords(t, realPath, []map[string]any{{"type": "session", "version": 3, "id": "real", "timestamp": "2026-01-01T00:00:00Z", "cwd": project}})
	pendingPath := filepath.Join(root, "pending.jsonl")
	client := &remapClient{state: map[string]any{"success": true, "data": map[string]any{"sessionFile": realPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(pendingPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(pendingPath, project, "")
	app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read"), filepath.Join(root, "pinned"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: pending}
	app.guard = sessionfile.NewSynchronizer(registry)
	request := httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(pendingPath), nil)

	view, err := app.preparePage(request, false)
	if err != nil {
		t.Fatal(err)
	}
	if view.Selected == nil || view.Selected.Path != realPath || request.URL.Query().Get("session") != realPath {
		t.Fatalf("selected = %#v, query = %q", view.Selected, request.URL.Query().Get("session"))
	}
}

func TestPreparePageOrdersPendingSessionByRecentActivity(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	for index := range recentSessionLimit {
		path := filepath.Join(root, fmt.Sprintf("persisted-%02d.jsonl", index))
		writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": fmt.Sprintf("persisted-%02d", index), "timestamp": "2026-01-01T00:00:00Z", "cwd": project}})
	}
	pendingPath := filepath.Join(root, "pending.jsonl")
	pending := agent.NewPendingSessionRegistry(func() time.Time {
		return time.Date(2026, time.February, 1, 0, 0, 0, 0, time.UTC)
	})
	pending.Remember(pendingPath, project, "")
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	app := &application{config: config.Config{SessionsRoot: root, Home: root}, sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read"), filepath.Join(root, "pinned"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: pending}
	request := httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(pendingPath), nil)

	view, err := app.preparePage(request, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Sessions) != recentSessionLimit+1 {
		t.Fatalf("sessions = %d, want %d", len(view.Sessions), recentSessionLimit+1)
	}
	if view.SeparateCurrent != nil || len(view.SidebarSessions) == 0 || view.SidebarSessions[0].Path != pendingPath {
		t.Fatalf("separate current = %#v, first sidebar session = %#v", view.SeparateCurrent, view.SidebarSessions[0])
	}
}

func TestImagePromptLockFollowsRemapChainAndBlocksTheFinalPath(t *testing.T) {
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register("/intermediate", &remapClient{}); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remap("/pending", "/intermediate")
	pending.Remember("/intermediate", "/project", "")
	app := &application{config: config.Config{AttachmentsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending}
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)
	path, unlock, err := app.lockResolvedImagePromptPath(request, "/pending")
	if err != nil || path != "/intermediate" {
		t.Fatalf("locked path = %q, %v", path, err)
	}
	moved := make(chan error, 1)
	go func() { moved <- app.movePendingRPCClient(request, "/intermediate", "/real") }()
	select {
	case err := <-moved:
		t.Fatalf("final remap bypassed image lock: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	unlock()
	select {
	case err := <-moved:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("remap did not continue after image lock released")
	}
}

func TestPendingRemapVerifiesSourceOwnershipAndClaimsDestination(t *testing.T) {
	client := &remapClient{}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register("/pending", client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember("/pending", "/project", "")
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)
	claimed := ""
	app := &application{config: config.Config{AttachmentsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending,
		ownsSession:  func(_ *http.Request, path string) bool { return path == "/pending" },
		claimSession: func(_ *http.Request, path string) (bool, error) { claimed = path; return true, nil },
	}
	if err := app.movePendingRPCClient(request, "/pending", "/real"); err != nil {
		t.Fatal(err)
	}
	if claimed != "/real" || registry.Active("/pending") || !registry.Active("/real") {
		t.Fatalf("claimed=%q pending=%v real=%v", claimed, registry.Active("/pending"), registry.Active("/real"))
	}

	other := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := other.Register("/other-pending", &remapClient{}); err != nil {
		t.Fatal(err)
	}
	otherPending := agent.NewPendingSessionRegistry(nil)
	otherPending.Remember("/other-pending", "/project", "")
	app.rpcClients, app.pendingSessions = other, otherPending
	app.ownsSession = func(*http.Request, string) bool { return false }
	if err := app.movePendingRPCClient(request, "/other-pending", "/other-real"); err == nil {
		t.Fatal("unowned pending session was remapped")
	}
	if !other.Active("/other-pending") || other.Active("/other-real") {
		t.Fatal("rejected ownership changed clients")
	}
}

func TestPendingRemapRejectsADeletedDestination(t *testing.T) {
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register("/pending", &remapClient{}); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember("/pending", "/project", "")
	root := t.TempDir()
	gatewayState := sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), nil)
	if err := gatewayState.Forget("/real"); err != nil {
		t.Fatal(err)
	}
	app := &application{config: config.Config{AttachmentsRoot: root}, rpcClients: registry, pendingSessions: pending, gatewayState: gatewayState}
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)

	if err := app.movePendingRPCClient(request, "/pending", "/real"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("remap error = %v", err)
	}
	if !registry.Active("/pending") || registry.Active("/real") {
		t.Fatal("rejected remap changed clients")
	}

	sameRegistry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := sameRegistry.Register("/same", &remapClient{}); err != nil {
		t.Fatal(err)
	}
	samePending := agent.NewPendingSessionRegistry(nil)
	samePending.Remember("/same", "/project", "")
	app.rpcClients, app.pendingSessions = sameRegistry, samePending
	if err := gatewayState.Forget("/same"); err != nil {
		t.Fatal(err)
	}
	if err := app.movePendingRPCClient(request, "/same", "/same"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("same-path remap error = %v", err)
	}
	if !sameRegistry.Active("/same") {
		t.Fatal("rejected same-path remap changed client")
	}
}

func TestCompletedPendingRemapRequiresEveryDestinationOwnership(t *testing.T) {
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remap("/pending", "/intermediate")
	pending.Remap("/intermediate", "/real")
	app := &application{sessionStore: NewPiStore("", ""), pendingSessions: pending, ownsSession: func(_ *http.Request, path string) bool { return path == "/pending" || path == "/intermediate" }}
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)

	if _, err := app.canonicalRPCSessionPath(request, "/pending"); err == nil {
		t.Fatal("remap to another workspace was authorized")
	}
	response := httptest.NewRecorder()
	app.events(response, httptest.NewRequest(http.MethodGet, "http://app.test/events?session=/pending", nil))
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("chained event remap = %d %s", response.Code, response.Body.String())
	}
	app.ownsSession = func(_ *http.Request, path string) bool {
		return path == "/pending" || path == "/intermediate" || path == "/real"
	}
	if path, err := app.canonicalRPCSessionPath(request, "/pending"); err != nil || path != "/real" {
		t.Fatalf("owned remap = %q, %v", path, err)
	}
}

func TestEventsContinuesResolvingACompletedPendingSessionRemap(t *testing.T) {
	client := &remapClient{}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register("/real", client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remap("/pending", "/real")
	app := &application{config: config.Config{}, sessionStore: NewPiStore("", ""), rpcClients: registry, pendingSessions: pending}
	for iteration := 0; iteration < 2; iteration++ {
		request := httptest.NewRequest(http.MethodGet, "http://app.test/events?session="+url.QueryEscape("/pending")+"&after=0", nil)
		response := httptest.NewRecorder()
		app.events(response, request)
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"session_sync":{"error":null,"gateway_busy":false,"mode":"available"`) {
			t.Fatalf("event poll %d = %d %s", iteration, response.Code, response.Body.String())
		}
	}
}

func TestEventsReportsUnreplayableCursors(t *testing.T) {
	for _, state := range []string{"absent", "retired", "reset", "active"} {
		t.Run(state, func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, "session.jsonl")
			registry := agent.NewRegistry(func(string) (agent.Client, error) {
				t.Error("event polling must not create a client")
				return nil, os.ErrNotExist
			}, nil)
			app := &application{
				config:          config.Config{SessionsRoot: root, Home: root},
				sessionStore:    NewPiStore(root, root),
				rpcClients:      registry,
				pendingSessions: agent.NewPendingSessionRegistry(nil),
				guard:           sessionfile.NewSynchronizer(registry),
			}
			var sequence int64
			if state != "absent" {
				stdinReader, stdinWriter := io.Pipe()
				stdoutReader, stdoutWriter := io.Pipe()
				observed := make(chan struct{}, 1)
				client := &agentpi.Client{Client: rpc.NewClient(stdinWriter, stdoutReader, nil, rpc.ClientOptions{
					EventObserver: func(*rpc.Client, map[string]any) { observed <- struct{}{} },
				})}
				t.Cleanup(func() { _ = client.Close(); _ = stdinReader.Close(); _ = stdoutWriter.Close() })
				if err := registry.Register(path, client); err != nil {
					t.Fatal(err)
				}
				if state != "reset" {
					if _, err := io.WriteString(stdoutWriter, `{"type":"agent_end"}`+"\n"); err != nil {
						t.Fatal(err)
					}
					select {
					case <-observed:
					case <-time.After(time.Second):
						t.Fatal("event was not stored")
					}
					sequence = client.EventSequence()
				}
				if state == "retired" {
					if closed, err := registry.CloseClientIfIdle(path); err != nil || !closed {
						t.Fatalf("retirement = %v, %v", closed, err)
					}
					sequence = 0
				}
			}

			if state == "absent" || state == "retired" {
				path = writeNotificationSession(t, root, "Idle session")
			}

			for _, after := range []int64{0, 1, 2} {
				request := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/events?session=%s&after=%d", url.QueryEscape(path), after), nil)
				response := httptest.NewRecorder()
				app.events(response, request)
				if response.Code != http.StatusOK {
					t.Fatalf("event poll = %d %s", response.Code, response.Body.String())
				}
				var batch struct {
					Events  []map[string]any `json:"events"`
					LastSeq int64            `json:"last_seq"`
					Missed  bool             `json:"missed"`
				}
				if err := json.Unmarshal(response.Body.Bytes(), &batch); err != nil {
					t.Fatal(err)
				}
				missed := after > sequence
				eventCount := 0
				if state == "active" && after == 0 {
					eventCount = 1
				}
				if batch.Missed != missed || batch.LastSeq != sequence || batch.Events == nil || len(batch.Events) != eventCount {
					t.Errorf("after=%d: batch=%#v; want missed=%v, last_seq=%d, events=%d", after, batch, missed, sequence, eventCount)
				}
			}
		})
	}
}

func TestSidebarRendersRPCActivityIndicators(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	header, err := json.Marshal(map[string]any{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": project})
	if err != nil {
		t.Fatal(err)
	}
	contents := string(header) + "\n" + `{"type":"session_info","name":"Activity session"}` + "\n"
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name, expected, unexpected       string
		busy, compacting, quick, pending bool
	}{
		{name: "idle"},
		{name: "running", busy: true, expected: "session-running-indicator", unexpected: "session-compacting-indicator"},
		{name: "compacting", busy: true, compacting: true, expected: "session-compacting-indicator", unexpected: "session-running-indicator"},
		// A quick session that the overlay no longer shows, and that the sidebar leaves out, still works.
		{name: "quick session", busy: true, quick: true},
		{name: "pending quick session", busy: true, quick: true, pending: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := &remapClient{busy: test.busy, compacting: test.compacting}
			registry := agent.NewRegistry(func(string) (agent.Client, error) { return client, nil }, nil)
			pendingSessions := agent.NewPendingSessionRegistry(nil)
			clientPath := path
			if test.pending {
				clientPath = filepath.Join(root, "pending.jsonl")
				pendingSessions.Remember(clientPath, project, "pending")
			}
			if err := registry.Register(clientPath, client); err != nil {
				t.Fatal(err)
			}
			app := &application{
				config:          config.Config{SessionsRoot: root, Home: root},
				sessionStore:    NewPiStore(root, root),
				gatewayState:    sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")),
				rpcClients:      registry,
				pendingSessions: pendingSessions,
				heavyRequests:   make(chan struct{}, 1),
			}
			if test.quick {
				app.scratch.root = project
			}
			var err error
			app.templates, err = template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
			if err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			app.sidebar(response, httptest.NewRequest(http.MethodGet, "http://app.test/sidebar?session="+url.QueryEscape(path), nil))
			if response.Code != http.StatusOK {
				t.Fatalf("sidebar status = %d: %s", response.Code, response.Body.String())
			}
			rendered := response.Body.String()
			if test.expected != "" && !strings.Contains(rendered, test.expected) {
				t.Errorf("sidebar does not contain %q: %s", test.expected, rendered)
			}
			if test.unexpected != "" && strings.Contains(rendered, test.unexpected) {
				t.Errorf("sidebar contains %q: %s", test.unexpected, rendered)
			}
			if test.expected == "" && (strings.Contains(rendered, "session-running-indicator") || strings.Contains(rendered, "session-compacting-indicator")) {
				t.Errorf("idle sidebar contains an activity indicator: %s", rendered)
			}
			if strings.Contains(rendered, " data-sessions-working") != test.busy {
				t.Errorf("sidebar tells working = %t, want %t", !test.busy, test.busy)
			}
		})
	}
}

func TestPreparePageUsesManagedRPCLeafAndLiveSnapshot(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	records := []map[string]any{
		{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": project},
		{"type": "message", "id": "branch-a", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Branch A"}}}},
		{"type": "message", "id": "source", "parentId": "branch-a", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "tool-1", "name": "subagent", "arguments": map[string]any{"task": "Review active work"}}}}},
		{"type": "message", "id": "branch-b", "parentId": nil, "timestamp": "2026-01-01T00:00:03Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Branch B"}}}},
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
	client := &remapClient{position: rpc.SessionEntries{Known: true, LeafID: "source"}, live: agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{EventSequence: 9, ActiveToolEvents: []map[string]any{{"type": "tool_execution_update", "toolCallId": "tool-1", "toolName": "subagent"}}, AgentRunning: true})}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return client, nil }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil), instanceID: "test"}
	app.guard = sessionfile.NewSynchronizer(registry)
	request := httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(path), nil)
	view, err := app.preparePage(request, true)
	if err != nil {
		t.Fatal(err)
	}
	if view.Window.TreeLeafID != "source" || len(view.Window.Messages) < 1 || view.Window.Messages[0].Text != "Branch A" {
		t.Fatalf("managed window = %#v", view.Window)
	}
	if view.LiveOutput.EventAfter != 9 || view.LiveOutput.ComposerState != "running" || !strings.Contains(view.LiveOutput.ActiveToolEventsJSON, "tool-1") || !strings.Contains(view.LiveOutput.ActiveToolPromptsJSON, "Review active work") || view.LiveOutput.ActiveToolTimestampsJSON != `{"tool-1":"2026-01-01T00:00:02Z"}` {
		t.Fatalf("live output = %#v", view.LiveOutput)
	}
	if view.SessionSyncMode != agent.SyncManaged {
		t.Fatalf("sync mode = %s", view.SessionSyncMode)
	}
	app.templates, err = template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}
	var rendered strings.Builder
	if err := app.templates.ExecuteTemplate(&rendered, "conversation", view); err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{`data-events-after="9"`, `tool-1`, `data-composer-state="running"`, `data-session-sync-mode="managed"`} {
		if !strings.Contains(rendered.String(), expected) {
			t.Errorf("rendered conversation does not contain %q", expected)
		}
	}
}

func TestPreparePagePairsTheConversationWithTheRunStateOfTheSameMoment(t *testing.T) {
	for _, finishes := range []bool{false, true} {
		root := t.TempDir()
		path := filepath.Join(root, "session.jsonl")
		writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": root}})
		client := &remapClient{}
		registry := agent.NewRegistry(func(string) (agent.Client, error) { return client, nil }, nil)
		if err := registry.Register(path, client); err != nil {
			t.Fatal(err)
		}
		store := &runStartingStore{Store: NewPiStore(root, root), t: t, path: path, client: client, finishes: finishes}
		app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: store, gatewayState: sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil), instanceID: "test"}

		view, err := app.preparePage(httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(path), nil), true)
		if err != nil {
			t.Fatal(err)
		}
		// A run that starts during the read shows as running with its prompt; one that also ends shows its reply.
		var texts []string
		for _, message := range view.Window.Messages {
			texts = append(texts, message.Text)
		}
		want := []string{"Hello"}
		if finishes {
			want = append(want, "Hi")
		}
		if !slices.Equal(texts, want) || view.LiveOutput.AgentRunning == finishes {
			t.Fatalf("run that finishes = %v: agent running = %v with messages %q", finishes, view.LiveOutput.AgentRunning, texts)
		}
	}
}

// runStartingStore starts a run, which saves its prompt, while the window is first read, and finishes it when finishes is set.
type runStartingStore struct {
	agent.Store
	t        *testing.T
	path     string
	client   *remapClient
	finishes bool
	started  bool
}

func (store *runStartingStore) Window(key, leafID string, leafSupplied bool, cursor, after *int) (agent.Window, error) {
	if store.started {
		return store.Store.Window(key, leafID, leafSupplied, cursor, after)
	}
	store.started = true
	records := []map[string]any{
		{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": filepath.Dir(store.path)},
		{"type": "message", "id": "prompt", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Hello"}}}},
	}
	writeSessionRecords(store.t, store.path, records)
	store.client.live = agent.LiveSnapshot{EventSequence: 1, Busy: true, AgentRunning: true}
	window, err := store.Store.Window(key, leafID, leafSupplied, cursor, after)
	if store.finishes {
		records = append(records, map[string]any{"type": "message", "id": "reply", "parentId": "prompt", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "Hi"}}}})
		writeSessionRecords(store.t, store.path, records)
		store.client.live = agent.LiveSnapshot{EventSequence: 4}
	}
	return window, err
}

// The scratch overlay's page tells, as any session's page, that Pi CLI goes on with its saved scratch session.
func TestScratchPageExposesExternalFollow(t *testing.T) {
	root := t.TempDir()
	scratch := filepath.Join(root, "scratch")
	if err := os.Mkdir(scratch, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": scratch}, {"type": "message", "id": "old", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Old"}}}}})
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil), instanceID: "test", scratch: scratchSessions{root: scratch}}
	app.guard = sessionfile.NewSynchronizer(registry)
	request := httptest.NewRequest(http.MethodGet, "http://app.test/?"+url.Values{"scratch": {"1"}, "session": {path}, "session_only": {"1"}}.Encode(), nil)
	if _, err := app.preparePage(request, true); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_ = json.NewEncoder(file).Encode(map[string]any{"type": "message", "id": "external", "parentId": "old", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "External"}}}})
	_ = file.Close()
	view, err := app.preparePage(request, true)
	if err != nil {
		t.Fatal(err)
	}
	if view.Selected.Path != path || view.SessionSyncMode != agent.SyncExternalFollow || view.Window.TreeLeafID != "external" {
		t.Fatalf("scratch page: selected=%s mode=%s leaf=%s", view.Selected.Path, view.SessionSyncMode, view.Window.TreeLeafID)
	}
	// Beside the empty scratch session, which Pi hasn't saved yet, the page isn't inspected, and shows what the guard knows.
	empty := filepath.Join(root, "empty.jsonl")
	if err := registry.Register(empty, &remapClient{}); err != nil {
		t.Fatal(err)
	}
	app.pendingSessions.Remember(empty, scratch, "empty")
	if view, err = app.preparePage(request, true); err != nil {
		t.Fatal(err)
	}
	if view.SessionSyncMode != agent.SyncExternalFollow || view.Window.TreeLeafID != "external" {
		t.Fatalf("scratch page beside an empty one: mode=%s leaf=%s", view.SessionSyncMode, view.Window.TreeLeafID)
	}
}

func TestPreparePageExposesExternalFollowAndUsesPersistedLeaf(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	writeSessionRecords(t, path, []map[string]any{{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": project}, {"type": "message", "id": "old", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Old"}}}}})
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil), instanceID: "test"}
	app.guard = sessionfile.NewSynchronizer(registry)
	request := httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(path), nil)
	if _, err := app.preparePage(request, true); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_ = json.NewEncoder(file).Encode(map[string]any{"type": "message", "id": "external", "parentId": "old", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "External"}}}})
	_ = file.Close()
	view, err := app.preparePage(request, true)
	if err != nil {
		t.Fatal(err)
	}
	if !view.SessionSyncBlocked || view.SessionSyncMode != agent.SyncExternalFollow || view.Window.TreeLeafID != "external" {
		t.Fatalf("external view: blocked=%v mode=%s leaf=%s", view.SessionSyncBlocked, view.SessionSyncMode, view.Window.TreeLeafID)
	}
	app.templates, err = template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}
	var rendered strings.Builder
	if err := app.templates.ExecuteTemplate(&rendered, "conversation", view); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rendered.String(), `data-session-takeover>Take over</button>`) {
		t.Errorf("external follow conversation does not offer takeover: %s", rendered.String())
	}
	if !strings.Contains(rendered.String(), `Pi CLI.</strong> <span>New messages still appear here`) {
		t.Errorf("external follow message has incorrect spacing: %s", rendered.String())
	}

	if err := registry.Register(path, &remapClient{busy: true}); err != nil {
		t.Fatal(err)
	}
	busyView, err := app.preparePage(request, true)
	if err != nil {
		t.Fatal(err)
	}
	if !busyView.SessionSyncGatewayBusy {
		t.Fatal("external follow view does not report the busy gateway task")
	}
	rendered.Reset()
	if err := app.templates.ExecuteTemplate(&rendered, "conversation", busyView); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rendered.String(), `data-session-takeover disabled>Waiting for gateway task…</button>`) {
		t.Errorf("busy external follow conversation offers immediate takeover: %s", rendered.String())
	}
}

func TestAcceptedPromptImageSurvivesAttachmentMetadataFailure(t *testing.T) {
	path := "/pending-image"
	client := &followUpRaceClient{Client: (*rpc.Client)(nil)}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(path, "/project", "")
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, sessions.SessionHash(path)+".jsonl"), 0700); err != nil {
		t.Fatal(err)
	}
	app := &application{adapter: agentpi.New(agentpi.Options{}), config: config.Config{SessionsRoot: t.TempDir(), AttachmentsRoot: root}, rpcClients: registry, pendingSessions: pending}
	app.sessionStore = NewPiStore(app.config.SessionsRoot, "")
	app.guard = sessionfile.NewSynchronizer(registry)
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	var invalidBody bytes.Buffer
	invalidWriter := multipart.NewWriter(&invalidBody)
	_ = invalidWriter.WriteField("session", path)
	_ = invalidWriter.WriteField("message", "invalid image")
	invalidHeader := textproto.MIMEHeader{"Content-Disposition": {`form-data; name="images[]"; filename="image.txt"`}, "Content-Type": {"text/plain"}}
	invalidPart, err := invalidWriter.CreatePart(invalidHeader)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = invalidPart.Write([]byte("invalid"))
	_ = invalidWriter.Close()
	invalidRequest := httptest.NewRequest(http.MethodPost, "http://app.test/prompt", &invalidBody)
	invalidRequest.Header.Set("Content-Type", invalidWriter.FormDataContentType())
	invalidResponse := httptest.NewRecorder()
	app.prompt(invalidResponse, invalidRequest)
	if invalidResponse.Code != http.StatusBadRequest {
		t.Fatalf("invalid response = %d %s", invalidResponse.Code, invalidResponse.Body.String())
	}
	spools, err := filepath.Glob(filepath.Join(temporary, "multipart-*"))
	if err != nil || len(spools) != 0 {
		t.Fatalf("multipart spool files = %#v, %v", spools, err)
	}

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("session", path); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("message", "accepted image"); err != nil {
		t.Fatal(err)
	}
	header := textproto.MIMEHeader{"Content-Disposition": {`form-data; name="images[]"; filename="image.png"`}, "Content-Type": {"image/png"}}
	part, err := writer.CreatePart(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write([]byte("image")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "http://app.test/prompt", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.prompt(response, request)
	if response.Code != http.StatusInternalServerError || !client.prompted {
		t.Fatalf("response = %d %s, prompted=%v", response.Code, response.Body.String(), client.prompted)
	}
	images, err := filepath.Glob(filepath.Join(root, sessions.SessionHash(path), "*.png"))
	if err != nil || len(images) != 1 {
		t.Fatalf("persisted images = %#v, %v", images, err)
	}
}

func TestAbortRetiresAQueuedRunAndRestoresItsMessages(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	writeSessionRecords(t, path, []map[string]any{
		{"type": "session", "version": 3, "id": "queued-abort", "cwd": project},
		{"type": "message", "id": "before", "parentId": nil, "message": map[string]any{"role": "user", "content": []any{}}},
	})
	client := &queuedAbortClient{
		followUpRaceClient: &followUpRaceClient{Client: (*rpc.Client)(nil)},
		onClose: func() {
			file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			entry := map[string]any{"type": "message", "id": "stopped", "parentId": "before", "message": map[string]any{"role": "assistant", "content": []any{}, "stopReason": "aborted"}}
			if err := json.NewEncoder(file).Encode(entry); err != nil {
				t.Fatal(err)
			}
			if err := file.Close(); err != nil {
				t.Fatal(err)
			}
		},
		live: agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{
			AgentRunning: true,
			QueuedMessages: map[string][]string{
				"steering": {"Change direction"},
				"followUp": {"Then continue"},
			},
		}),
	}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	app := &application{config: config.Config{SessionsRoot: root}, sessionStore: NewPiStore(root, ""), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil)}
	app.guard = sessionfile.NewSynchronizer(registry)
	if state, err := inspectGuard(app.guard, context.Background(), path, true); err != nil || state.Mode != agent.SyncManaged {
		t.Fatalf("initial synchronization = %#v, %v", state, err)
	}
	request := httptest.NewRequest(http.MethodPost, "http://app.test/abort", strings.NewReader(url.Values{"session": {path}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.abortSession(response, request)

	var payload map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusOK || payload["forced"] != true || payload["editorText"] != "Change direction\n\nThen continue" {
		t.Fatalf("response = %d %#v", response.Code, payload)
	}
	if !client.closed || client.aborted || registry.Active(path) {
		t.Fatalf("closed=%v aborted=%v active=%v", client.closed, client.aborted, registry.Active(path))
	}
	state, err := inspectGuard(app.guard, context.Background(), path, false)
	if err != nil || state.Mode != agent.SyncAvailable {
		t.Fatalf("synchronization after stop = %#v, %v", state, err)
	}
}

func TestAbortDoesNotRetireAQueuedPendingSession(t *testing.T) {
	path := "/synthetic-pending-queue"
	client := &queuedAbortClient{
		followUpRaceClient: &followUpRaceClient{Client: (*rpc.Client)(nil)},
		live: agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{
			AgentRunning:   true,
			QueuedMessages: map[string][]string{"steering": {"Keep queued"}},
		}),
		onClose: func() {},
	}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(path, "/project", "")
	app := &application{config: config.Config{SessionsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending}
	app.sessionStore = NewPiStore(app.config.SessionsRoot, "")
	request := httptest.NewRequest(http.MethodPost, "http://app.test/abort", strings.NewReader(url.Values{"session": {path}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.abortSession(response, request)

	if response.Code != http.StatusOK || !client.aborted || client.closed || !registry.Active(path) {
		t.Fatalf("response=%d aborted=%v closed=%v active=%v", response.Code, client.aborted, client.closed, registry.Active(path))
	}
}

func TestAbortAllowsTrackedSyntheticPendingSession(t *testing.T) {
	path := "/synthetic-pending"
	client := &followUpRaceClient{Client: (*rpc.Client)(nil)}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(path, "/project", "")
	app := &application{config: config.Config{SessionsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending}
	app.sessionStore = NewPiStore(app.config.SessionsRoot, "")
	request := httptest.NewRequest(http.MethodPost, "http://app.test/abort", strings.NewReader(url.Values{"session": {path}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.abortSession(response, request)
	if response.Code != http.StatusOK || !client.aborted {
		t.Fatalf("response = %d %s, aborted=%v", response.Code, response.Body.String(), client.aborted)
	}
}

func TestAbortMatchesPendingClientReportingPhysicalSessionPath(t *testing.T) {
	root := t.TempDir()
	physicalRoot := filepath.Join(root, "physical-sessions")
	configuredRoot := filepath.Join(root, "configured-sessions")
	project := filepath.Join(root, "project")
	for _, path := range []string{physicalRoot, project} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(physicalRoot, configuredRoot); err != nil {
		t.Fatal(err)
	}
	physicalPath := filepath.Join(physicalRoot, "active.jsonl")
	configuredPath := filepath.Join(configuredRoot, "active.jsonl")
	writeSessionRecords(t, physicalPath, []map[string]any{{"type": "session", "version": 3, "id": "active", "cwd": project}})
	pendingPath := filepath.Join(configuredRoot, "pending.jsonl")
	client := &followUpRaceClient{Client: (*rpc.Client)(nil), interruptState: map[string]any{"success": true, "data": map[string]any{"sessionFile": physicalPath}}}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(pendingPath, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(pendingPath, project, "")
	app := &application{config: config.Config{SessionsRoot: configuredRoot}, sessionStore: NewPiStore(configuredRoot, ""), rpcClients: registry, pendingSessions: pending}
	app.guard = sessionfile.NewSynchronizer(registry)
	started, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- registry.WithExistingClient(context.Background(), pendingPath, true, func(agent.Client) error {
			close(started)
			<-release
			return nil
		})
	}()
	<-started
	request := httptest.NewRequest(http.MethodPost, "http://app.test/abort", strings.NewReader(url.Values{"session": {configuredPath}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.abortSession(response, request)
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusOK || !client.aborted {
		t.Fatalf("response = %d %s, aborted=%v", response.Code, response.Body.String(), client.aborted)
	}
}

func TestFollowUpFallsBackToOperationLaneWhenCompactionEndsBeforeAtomicQueue(t *testing.T) {
	path := "/pending-follow-up"
	started, release := make(chan struct{}), make(chan struct{})
	client := &followUpRaceClient{Client: (*rpc.Client)(nil)}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	client.queue = func() {
		go func() {
			_ = registry.WithClient(context.Background(), path, func(agent.Client) error {
				close(started)
				<-release
				return nil
			})
		}()
		<-started
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(path, t.TempDir(), "")
	app := &application{adapter: agentpi.New(agentpi.Options{}), config: config.Config{SessionsRoot: t.TempDir(), AttachmentsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending}
	app.sessionStore = NewPiStore(app.config.SessionsRoot, "")
	app.guard = sessionfile.NewSynchronizer(registry)
	request := httptest.NewRequest(http.MethodPost, "http://app.test/prompt", strings.NewReader(url.Values{"session": {path}, "message": {"after compaction"}, "streaming_behavior": {"follow_up"}}.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()

	app.prompt(response, request)
	close(release)
	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "session_operation_pending") {
		t.Fatalf("response = %d %s", response.Code, response.Body.String())
	}
	if client.followUpCalled {
		t.Fatal("follow-up bypassed the synchronized operation lane")
	}
}

func TestPreparePageOmitsCompletedSubagentSnapshotPersistedOutsideInitialWindow(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	records := []map[string]any{
		{"type": "session", "version": 3, "id": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": project},
		{"type": "message", "id": "completed-call", "parentId": nil, "timestamp": "2026-01-01T00:00:01Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "completed", "name": "subagent", "arguments": map[string]any{"task": "Completed work"}}}}},
		{"type": "message", "id": "completed-result", "parentId": "completed-call", "timestamp": "2026-01-01T00:00:02Z", "message": map[string]any{"role": "toolResult", "toolCallId": "completed", "toolName": "subagent", "content": []any{map[string]any{"type": "text", "text": "Completed result"}}, "isError": false}},
	}
	parent := "completed-result"
	for index := 0; index < 24; index++ {
		id := fmt.Sprintf("filler-%02d", index)
		records = append(records, map[string]any{"type": "message", "id": id, "parentId": parent, "timestamp": "2026-01-01T00:00:03Z", "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": strings.Repeat(fmt.Sprintf("filler-%02d ", index), 700)}}}})
		parent = id
	}
	records = append(records, map[string]any{"type": "message", "id": "running-call", "parentId": parent, "timestamp": "2026-01-01T00:01:00Z", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "running", "name": "subagent", "arguments": map[string]any{"task": "Running work"}}}}})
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

	client := &remapClient{position: rpc.SessionEntries{Known: true, LeafID: "running-call"}, live: agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{ActiveToolEvents: []map[string]any{
		{"type": "tool_execution_end", "toolCallId": "completed", "toolName": "subagent"},
		{"type": "tool_execution_start", "toolCallId": "running", "toolName": "subagent"},
		{"type": "tool_execution_end", "toolCallId": "unpersisted", "toolName": "subagent"},
	}})}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return client, nil }, nil)
	if err := registry.Register(path, client); err != nil {
		t.Fatal(err)
	}
	app := &application{config: config.Config{SessionsRoot: root, Home: root, AttachmentsRoot: filepath.Join(root, "attachments")}, adapter: agentpi.New(agentpi.Options{}), sessionStore: NewPiStore(root, root), gatewayState: sessions.NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pinned.json"), NewPiStore(root, "")), rpcClients: registry, pendingSessions: agent.NewPendingSessionRegistry(nil), instanceID: "test"}
	app.guard = sessionfile.NewSynchronizer(registry)

	view, err := app.preparePage(httptest.NewRequest(http.MethodGet, "http://app.test/?session="+url.QueryEscape(path), nil), true)
	if err != nil {
		t.Fatal(err)
	}
	if view.Window.StartIndex == 0 {
		t.Fatal("completed result unexpectedly remained inside the bounded initial window")
	}
	if strings.Contains(view.LiveOutput.ActiveToolEventsJSON, `"completed"`) || !strings.Contains(view.LiveOutput.ActiveToolEventsJSON, `"running"`) || !strings.Contains(view.LiveOutput.ActiveToolEventsJSON, `"unpersisted"`) {
		t.Fatalf("active tools = %s", view.LiveOutput.ActiveToolEventsJSON)
	}
}

func TestLiveOutputOmitsCompletedSubagentSnapshotsWithPersistedResults(t *testing.T) {
	messages := []*agent.Message{{Role: "toolResult", ToolCallID: "first", ToolName: "subagent"}}
	snapshot := agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{ActiveToolEvents: []map[string]any{
		{"type": "tool_execution_end", "toolCallId": "first", "toolName": "subagent"},
		{"type": "tool_execution_start", "toolCallId": "second", "toolName": "subagent"},
	}})

	output := liveOutputFrom(snapshot, messages, "/home/test", nil)
	if strings.Contains(output.ActiveToolEventsJSON, "first") || !strings.Contains(output.ActiveToolEventsJSON, "second") {
		t.Fatalf("active tools = %s", output.ActiveToolEventsJSON)
	}
}

func TestLiveOutputRecognizesNativeIntegerCompletedBashAsPersisted(t *testing.T) {
	recorded := time.UnixMilli(1_750_000_000_500)
	exitCode := 0
	messages := []*agent.Message{{Role: "bashExecution", Summary: "$ printf done", Text: "done", BashExitCode: &exitCode, BashRecordedAt: recorded}}
	snapshot := agentpi.LiveSnapshotFrom(rpc.LiveSnapshot{CompletedBashEvents: []map[string]any{{"type": "bash_end", "bashId": "bash-1", "command": "printf done", "startedAt": int64(1_750_000_000_000), "result": map[string]any{"output": "done", "exitCode": int64(0)}}}})
	output := liveOutputFrom(snapshot, messages, "/home/test", nil)
	if output.CompletedBashEventsJSON != "[]" || output.PersistedBashJSON != `["bash-1"]` {
		t.Fatalf("completed=%s persisted=%s", output.CompletedBashEventsJSON, output.PersistedBashJSON)
	}
}

func TestCancelledGatewayRestartDoesNotResumeRPCAdmission(t *testing.T) {
	registry := &cancelledRestartRegistry{started: make(chan struct{})}
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	shutdownCalled := false
	path := filepath.Join(t.TempDir(), "restart")
	go func() {
		result <- requestGatewayRestart(ctx, path, registry, func() error {
			shutdownCalled = true
			return nil
		})
	}()
	<-registry.started
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("restart error = %v", err)
	}
	if registry.resumed || shutdownCalled {
		t.Fatalf("resumed=%v shutdown=%v", registry.resumed, shutdownCalled)
	}
}

type cancelledRestartRegistry struct {
	started chan struct{}
	resumed bool
}

func (registry *cancelledRestartRegistry) Shutdown(ctx context.Context) error {
	close(registry.started)
	<-ctx.Done()
	return ctx.Err()
}
func (registry *cancelledRestartRegistry) ResumeAfterFailedShutdown() bool {
	registry.resumed = true
	return true
}

func TestHandlerCloseStopsUpdateCoordinator(t *testing.T) {
	coordinator := &fakeUpdateCoordinator{}
	handler := &Handler{app: &application{
		rpcClients:        agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil),
		updateCoordinator: coordinator,
		stop:              func() {},
	}}
	if err := handler.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if coordinator.closeCalls != 1 {
		t.Fatalf("close calls = %d", coordinator.closeCalls)
	}
}

func TestHandlerCloseHonorsContextWhileMaintenanceFinishes(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	maintenance, err := agent.NewMaintenance(time.Millisecond, func(context.Context) error {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		return nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	maintenance.Start(context.Background())
	<-started
	handler := &Handler{app: &application{rpcClients: agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil), rpcMaintenance: maintenance, stop: func() {}}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := handler.Close(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("close error = %v", err)
	}
	close(release)
	if err := handler.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestPendingRemapWaitsForPromptAttachmentBoundary(t *testing.T) {
	from, to := "/pending-boundary", "/real-boundary"
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(from, &remapClient{}); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(from, "/project", "")
	app := &application{config: config.Config{AttachmentsRoot: t.TempDir()}, rpcClients: registry, pendingSessions: pending}
	unlockBoundary := app.imagePromptLocks.Lock(from)
	moved := make(chan error, 1)
	go func() {
		moved <- app.movePendingRPCClient(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), from, to)
	}()
	select {
	case err := <-moved:
		t.Fatalf("remap crossed prompt boundary: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	unlockBoundary()
	if err := <-moved; err != nil {
		t.Fatal(err)
	}
	if remapped, ok := pending.Resolve(from); !ok || remapped != to {
		t.Fatalf("remap = %q, %v", remapped, ok)
	}
	if app.imagePromptLocks.Len() != 0 {
		t.Fatalf("image prompt lock entries = %d", app.imagePromptLocks.Len())
	}
}

func TestAttachmentPromptRecordingCannotRacePendingMigration(t *testing.T) {
	root := t.TempDir()
	from, to := "/pending", "/real"
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(from, &remapClient{}); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(from, "/project", "")
	app := &application{config: config.Config{AttachmentsRoot: root}, rpcClients: registry, pendingSessions: pending}
	started, record := make(chan struct{}), make(chan struct{})
	recorded := make(chan error, 1)
	go func() {
		recorded <- registry.WithClient(context.Background(), from, func(agent.Client) error {
			close(started)
			<-record
			return (sessions.AttachmentStore{Root: root}).RecordPrompt(from, "message", 1, time.Now(), []string{"/image"}, []string{"image/png"})
		})
	}()
	<-started
	request := httptest.NewRequest(http.MethodGet, "http://app.test/", nil)
	if err := app.movePendingRPCClient(request, from, to); !errors.Is(err, agent.ErrOperationPending) {
		t.Fatalf("move during prompt recording = %v", err)
	}
	close(record)
	if err := <-recorded; err != nil {
		t.Fatal(err)
	}
	if err := app.movePendingRPCClient(request, from, to); err != nil {
		t.Fatal(err)
	}
	metadata, err := os.ReadFile(filepath.Join(root, sessions.SessionHash(to)+".jsonl"))
	if err != nil || !strings.Contains(string(metadata), sessions.MessageHash("message")) {
		t.Fatalf("migrated metadata = %q, %v", metadata, err)
	}
}

func TestPendingClientMoveRollsBackWhenAttachmentMigrationFails(t *testing.T) {
	root := t.TempDir()
	from, to := "/pending", "/real"
	client := &remapClient{}
	registry := agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil)
	if err := registry.Register(from, client); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(from, "/project", "")
	source := filepath.Join(root, sessions.SessionHash(from)+".jsonl")
	if err := os.WriteFile(source, []byte("metadata\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, sessions.SessionHash(to)+".jsonl"), 0700); err != nil {
		t.Fatal(err)
	}
	released := ""
	app := &application{config: config.Config{AttachmentsRoot: root}, rpcClients: registry, pendingSessions: pending,
		claimSession:   func(*http.Request, string) (bool, error) { return true, nil },
		releaseSession: func(_ *http.Request, path string) error { released = path; return nil },
	}
	if err := app.movePendingRPCClient(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), from, to); err == nil {
		t.Fatal("attachment migration unexpectedly succeeded")
	}
	if !registry.Active(from) || registry.Active(to) {
		t.Fatal("failed migration did not roll back client move")
	}
	if _, ok := pending.CWD(from); !ok {
		t.Fatal("failed migration forgot pending metadata")
	}
	if released != to {
		t.Fatalf("released ownership = %q", released)
	}

	released = ""
	app.claimSession = func(*http.Request, string) (bool, error) { return false, nil }
	if err := app.movePendingRPCClient(httptest.NewRequest(http.MethodGet, "http://app.test/", nil), from, to); err == nil {
		t.Fatal("attachment migration unexpectedly succeeded for an existing claim")
	}
	if released != "" {
		t.Fatalf("pre-existing ownership was released: %q", released)
	}
}

func TestPendingSessionParentMigrationFailureRollsBackMetadataAndOwnership(t *testing.T) {
	root := t.TempDir()
	from, to := filepath.Join(root, "pending.jsonl"), filepath.Join(root, "native.jsonl")
	state := sessions.NewGatewayState(filepath.Join(root, "read"), filepath.Join(root, "pins"), NewPiStore(root, ""))
	if err := state.SetPinned(from, true); err != nil {
		t.Fatal(err)
	}
	// Session parents move last, after the attachments and the pin.
	if err := os.WriteFile(filepath.Join(root, "session-parents.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	registry := agent.NewRegistry(nil, nil)
	if err := registry.Register(from, &remapClient{}); err != nil {
		t.Fatal(err)
	}
	pending := agent.NewPendingSessionRegistry(nil)
	pending.Remember(from, root, "")
	attachments := filepath.Join(root, "attachments")
	if err := os.Mkdir(attachments, 0700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(attachments, sessions.SessionHash(from)+".jsonl")
	metadata := []byte("gateway metadata\n")
	if err := os.WriteFile(source, metadata, 0600); err != nil {
		t.Fatal(err)
	}
	released := ""
	app := &application{config: config.Config{AttachmentsRoot: attachments}, gatewayState: state, rpcClients: registry, pendingSessions: pending,
		claimSession:   func(*http.Request, string) (bool, error) { return true, nil },
		releaseSession: func(_ *http.Request, path string) error { released = path; return nil },
	}
	if err := app.movePendingRPCClient(httptest.NewRequest(http.MethodGet, "/", nil), from, to); err == nil {
		t.Fatal("migration read malformed session parents")
	}
	_, pins, err := state.ReadAndObserve(nil, nil, false, nil)
	if err != nil || !pins[from] || pins[to] {
		t.Fatalf("failed migration pins=%v, %v", pins, err)
	}
	contents, err := os.ReadFile(source)
	if err != nil || string(contents) != string(metadata) {
		t.Fatalf("failed migration attachments=%q, %v", contents, err)
	}
	if _, err := os.Stat(filepath.Join(attachments, sessions.SessionHash(to)+".jsonl")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed migration destination attachments: %v", err)
	}
	if !registry.Active(from) || registry.Active(to) || released != to {
		t.Fatalf("failed migration active source=%v destination=%v released=%s", registry.Active(from), registry.Active(to), released)
	}
	if _, remapped := pending.Resolve(from); remapped {
		t.Fatal("failed migration published an alias")
	}
}

func writeSessionRecords(t *testing.T, path string, records []map[string]any) {
	t.Helper()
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

type followUpRaceClient struct {
	*rpc.Client
	queue          func()
	interruptState map[string]any
	followUpCalled bool
	aborted        bool
	prompted       bool
}

func (*followUpRaceClient) Close() error                               { return nil }
func (*followUpRaceClient) Exited() bool                               { return false }
func (*followUpRaceClient) Compacting() bool                           { return false }
func (*followUpRaceClient) DeferringCompactionPrompts() bool           { return false }
func (*followUpRaceClient) EventsAfter(int64) agent.EventBatch         { return agent.EventBatch{} }
func (*followUpRaceClient) LiveSnapshot() agent.LiveSnapshot           { return agent.LiveSnapshot{} }
func (*followUpRaceClient) State(context.Context) (agent.State, error) { return agent.State{}, nil }
func (*followUpRaceClient) LiveStatus(context.Context) (agent.LiveStatus, error) {
	return agent.LiveStatus{}, nil
}
func (*followUpRaceClient) Commands(context.Context) ([]agent.Command, error) { return nil, nil }
func (*followUpRaceClient) NewSession(context.Context) (agent.Branch, error) {
	return agent.Branch{}, errUnsupportedAction
}
func (client *followUpRaceClient) DeferPrompt(context.Context, agent.Prompt) (agent.PromptResult, bool, error) {
	client.queue()
	return agent.PromptResult{}, false, nil
}
func (client *followUpRaceClient) Prompt(_ context.Context, prompt agent.Prompt) (agent.PromptResult, error) {
	if prompt.Images != nil {
		if _, err := prompt.Images(); err != nil {
			return agent.PromptResult{}, err
		}
	}
	if prompt.Delivery == agent.FollowUp {
		client.followUpCalled = true
	} else {
		client.prompted = true
	}
	return agent.PromptResult{}, nil
}
func (client *followUpRaceClient) InterruptState(context.Context) (agent.State, error) {
	return stateFrom(client.interruptState)
}
func (*followUpRaceClient) ActiveBashCommand() string { return "" }
func (client *followUpRaceClient) Cancel(context.Context) error {
	client.aborted = true
	return nil
}

type queuedAbortClient struct {
	*followUpRaceClient
	live    agent.LiveSnapshot
	onClose func()
	closed  bool
}

func (client *queuedAbortClient) Close() error {
	client.closed = true
	client.onClose()
	return nil
}
func (*queuedAbortClient) Busy() bool                              { return true }
func (*queuedAbortClient) AgentRunning() bool                      { return true }
func (*queuedAbortClient) ActiveBashCommand() string               { return "" }
func (client *queuedAbortClient) LiveSnapshot() agent.LiveSnapshot { return client.live }
func (client *queuedAbortClient) QueuedMessagesForStop() (agent.Queue, bool) {
	return client.live.Queue, true
}
func (*queuedAbortClient) SessionPosition(context.Context, string) (rpc.SessionEntries, error) {
	return rpc.SessionEntries{Known: true, LeafID: "before"}, nil
}
func (client *queuedAbortClient) SessionEntriesAfter(context.Context, string) (rpc.SessionEntries, error) {
	return rpc.SessionEntries{Known: true, LeafID: "before"}, nil
}

type remapClient struct {
	state         map[string]any
	position      rpc.SessionEntries
	live          agent.LiveSnapshot
	busy          bool
	compacting    bool
	getStateCalls atomic.Int32
}

func (client *remapClient) Close() error             { return nil }
func (client *remapClient) Busy() bool               { return client.busy }
func (client *remapClient) BusySince() *time.Time    { return nil }
func (client *remapClient) SettledAt() *time.Time    { return nil }
func (client *remapClient) AgentRunning() bool       { return false }
func (client *remapClient) Compacting() bool         { return client.compacting }
func (client *remapClient) EventSequence() int64     { return 0 }
func (client *remapClient) EventReplayCursor() int64 { return 0 }
func (client *remapClient) EventsAfter(int64) agent.EventBatch {
	return agent.EventBatch{Events: []json.RawMessage{}}
}
func (client *remapClient) ContinueEventsAfter(int64) {}
func (client *remapClient) LiveSnapshot() agent.LiveSnapshot {
	return client.live
}
func (client *remapClient) State(context.Context) (agent.State, error) {
	client.getStateCalls.Add(1)
	return stateFrom(client.state)
}
func (client *remapClient) LiveStatus(context.Context) (agent.LiveStatus, error) {
	return agent.LiveStatus{}, nil
}
func (client *remapClient) Commands(context.Context) ([]agent.Command, error) { return nil, nil }
func (client *remapClient) Prompt(context.Context, agent.Prompt) (agent.PromptResult, error) {
	return agent.PromptResult{}, errUnsupportedAction
}
func (client *remapClient) Cancel(context.Context) error { return errUnsupportedAction }
func (client *remapClient) NewSession(context.Context) (agent.Branch, error) {
	return agent.Branch{}, errUnsupportedAction
}
func (client *remapClient) SessionPosition(context.Context, string) (rpc.SessionEntries, error) {
	if !client.position.Known && client.position.Error == "" {
		return rpc.SessionEntries{Known: true}, nil
	}
	return client.position, nil
}
func (client *remapClient) SessionEntriesAfter(context.Context, string) (rpc.SessionEntries, error) {
	return client.SessionPosition(context.Background(), "")
}

// stateFrom reads a fake client's state from Pi's answer to get_state. An answer without success still names its session.
func stateFrom(response map[string]any) (agent.State, error) {
	if response["success"] == false {
		return agent.State{}, &agent.RequestError{Message: stringFromAny(response["error"])}
	}
	data := response
	if nested, ok := response["data"].(map[string]any); ok {
		data = nested
	}
	return agent.State{Key: stringFromAny(data["sessionFile"]), ID: stringFromAny(data["sessionId"]), Streaming: data["isStreaming"] == true, Compacting: data["isCompacting"] == true}, nil
}

func stringFromAny(value any) string { result, _ := value.(string); return result }
