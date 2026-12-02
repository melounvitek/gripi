package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io/fs"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/access"
	"github.com/melounvitek/gripi/internal/sessions"
)

type scratchPayload struct {
	Session  string `json:"session"`
	Redirect string `json:"redirect"`
}

// openScratch asks for the scratch window's session: with no fields the one it showed last, with new a new saved one,
// with incognito a new incognito one, and with session a saved one.
func openScratch(t *testing.T, handler http.Handler, fields map[string]string) scratchPayload {
	t.Helper()
	response := serveAction(handler, formActionRequest("/scratch/open", fields, true))
	var payload scratchPayload
	decodeActionJSON(t, response, &payload)
	if response.Code != http.StatusOK || payload.Session == "" {
		t.Fatalf("open scratch %v = %d %s", fields, response.Code, response.Body.String())
	}
	return payload
}

// waitForSessionFile waits until Pi saved its reply in the session at path.
func waitForSessionFile(t *testing.T, path string) {
	t.Helper()
	for deadline := time.Now().Add(4 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if contents, err := os.ReadFile(path); err == nil && bytes.Contains(contents, []byte(`"role":"assistant"`)) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("Pi didn't save its reply in %s", path)
		}
	}
}

func startIncognito(t *testing.T, handler http.Handler) scratchPayload {
	t.Helper()
	return openScratch(t, handler, map[string]string{"incognito": "1"})
}

// sidebarShowsScratch tells whether the sidebar's button names, by its hash, the scratch session that it opens.
func sidebarShowsScratch(handler http.Handler, session string) bool {
	return strings.Contains(serveAction(handler, getActionRequest("/sidebar")).Body.String(), `data-scratch-session="`+sessions.SessionHash(session)+`"`)
}

func scratchPage(session string) string {
	return "/?" + url.Values{"scratch": {"1"}, "session": {session}, "session_only": {"1"}}.Encode()
}

// A scratch session is saved by default, in the scratch folder, and only the scratch window lists it.
func TestScratchSessionsAreSavedAndListedOnlyInTheScratchWindow(t *testing.T) {
	cfg, alpha, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	first := openScratch(t, handler, nil)
	if first.Redirect != scratchPage(first.Session) {
		t.Fatalf("redirect = %s", first.Redirect)
	}
	if again := openScratch(t, handler, nil); again.Session != first.Session {
		t.Fatalf("the window opened %s, then %s", first.Session, again.Session)
	}
	// A new session is the empty one there is.
	if fresh := openScratch(t, handler, map[string]string{"new": "1"}); fresh.Session != first.Session {
		t.Fatalf("a new scratch session started beside the empty one: %s, then %s", first.Session, fresh.Session)
	}
	if page := serveAction(handler, getActionRequest(first.Redirect)).Body.String(); !strings.Contains(page, "/events?session="+url.QueryEscape(first.Session)) || !strings.Contains(page, "scratch-fresh") {
		t.Fatalf("the empty scratch session's page = %s", page)
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": first.Session, "message": "Remember scratchpad"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, first.Session, 0)
	contents, err := os.ReadFile(first.Session)
	if err != nil {
		t.Fatal(err)
	}
	var header struct {
		CWD string `json:"cwd"`
	}
	if err := json.Unmarshal(bytes.SplitN(contents, []byte("\n"), 2)[0], &header); err != nil || header.CWD != cfg.ScratchRoot {
		t.Fatalf("the scratch session's file = %s", contents)
	}
	if again := openScratch(t, handler, nil); again.Session != first.Session {
		t.Fatalf("the window opened %s after %s", again.Session, first.Session)
	}

	second := openScratch(t, handler, map[string]string{"new": "1"})
	if second.Session == first.Session {
		t.Fatal("a new scratch session opened the used one")
	}
	page := serveAction(handler, getActionRequest(second.Redirect)).Body.String()
	if !strings.Contains(page, `data-scratch-open="`+html.EscapeString(first.Session)+`"`) || !strings.Contains(page, "Remember scratchpad") {
		t.Fatalf("the new scratch session's page doesn't list the earlier one: %s", page)
	}
	for _, target := range []string{"/sidebar", "/sessions/palette", "/?session=" + url.QueryEscape(alpha), "/?session=" + url.QueryEscape(first.Session)} {
		if body := serveAction(handler, getActionRequest(target)).Body.String(); strings.Contains(body, url.QueryEscape(first.Session)) || strings.Contains(body, first.Session) || strings.Contains(body, cfg.ScratchRoot) {
			t.Fatalf("%s shows the scratch session or its folder: %s", target, body)
		}
	}
	if sessions := serveAction(localHandler(t, handler), getActionRequest("/sessions")).Body.String(); !strings.Contains(sessions, first.Session) {
		t.Fatalf("gripi list doesn't show the saved scratch session: %s", sessions)
	}

	// The session opened from the list is the one that the window shows next.
	if opened := openScratch(t, handler, map[string]string{"session": first.Session}); opened.Session != first.Session {
		t.Fatalf("opened %s, want %s", opened.Session, first.Session)
	}
	if again := openScratch(t, handler, nil); again.Session != first.Session {
		t.Fatalf("the window opened %s after %s", again.Session, first.Session)
	}
	if page := serveAction(handler, getActionRequest(first.Redirect)).Body.String(); !strings.Contains(page, "Remember scratchpad") || strings.Contains(page, "scratch-fresh") {
		t.Fatalf("the saved scratch session's page = %s", page)
	}
	// The empty new one stays, for the next new one.
	if fresh := openScratch(t, handler, map[string]string{"new": "1"}); fresh.Session != second.Session {
		t.Fatalf("a new scratch session started beside the empty one: %s, then %s", second.Session, fresh.Session)
	}
	if response := serveAction(handler, formActionRequest("/scratch/open", map[string]string{"session": alpha}, true)); response.Code != http.StatusNotFound {
		t.Fatalf("open another session in the scratch window = %d %s", response.Code, response.Body.String())
	}
	if page := serveAction(handler, getActionRequest(scratchPage(alpha))).Body.String(); !strings.Contains(page, "data-scratch-gone>") {
		t.Fatalf("the scratch window shows another session: %s", page)
	}

	response := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": first.Session, "message": "/name Renamed"}, true))
	var result struct {
		Message string `json:"message"`
	}
	decodeActionJSON(t, response, &result)
	if response.Code != http.StatusOK || !strings.Contains(result.Message, "isn’t available in a quick session") {
		t.Fatalf("/name in a saved scratch session = %d %+v", response.Code, result)
	}
}

// Each workspace has saved scratch sessions of its own, in a folder of its own.
func TestSavedScratchSessionsBelongToTheirWorkspace(t *testing.T) {
	cfg, _, _, _ := fakePiConfig(t)
	root := filepath.Dir(cfg.ReadStatePath)
	cfg.MultiUserMode = true
	cfg.WorkspaceSecretPath, cfg.WorkspaceAccessPath, cfg.WorkspaceOwnershipPath = filepath.Join(root, "secret"), filepath.Join(root, "workspace-access.json"), filepath.Join(root, "owners.json")
	handler := startGateway(t, cfg)
	workspaces := access.NewWorkspaceStore(cfg.WorkspaceAccessPath)
	as := func(workspace string, request *http.Request) *httptest.ResponseRecorder {
		request.Header.Set("Cookie", "gripi_workspace="+workspace)
		return serveAction(handler, request)
	}
	scratch := make(map[string]scratchPayload)
	for _, workspace := range []string{"workspace-a", "workspace-b"} {
		if err := workspaces.ApproveWorkspace(workspace); err != nil {
			t.Fatal(err)
		}
		response := as(workspace, formActionRequest("/scratch/open", nil, true))
		var payload scratchPayload
		decodeActionJSON(t, response, &payload)
		if payload.Session == "" {
			t.Fatalf("%s got no scratch session: %d %s", workspace, response.Code, response.Body.String())
		}
		scratch[workspace] = payload
		if prompt := as(workspace, formActionRequest("/prompt", map[string]string{"session": payload.Session, "message": "Note of " + workspace}, true)); prompt.Code != http.StatusOK {
			t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
		}
	}
	a, b := scratch["workspace-a"].Session, scratch["workspace-b"].Session
	waitForSessionFile(t, a)
	waitForSessionFile(t, b)
	cwd := func(path string) string {
		contents, _ := os.ReadFile(path)
		var header struct {
			CWD string `json:"cwd"`
		}
		_ = json.Unmarshal(bytes.SplitN(contents, []byte("\n"), 2)[0], &header)
		return header.CWD
	}
	if cwd(a) == cwd(b) || filepath.Dir(cwd(a)) != cfg.ScratchRoot || strings.Contains(cwd(a), "workspace-a") {
		t.Fatalf("scratch folders: %s and %s", cwd(a), cwd(b))
	}

	fresh := as("workspace-b", formActionRequest("/scratch/open", map[string]string{"new": "1"}, true))
	var next scratchPayload
	decodeActionJSON(t, fresh, &next)
	if page := as("workspace-b", getActionRequest(next.Redirect)).Body.String(); strings.Contains(page, "Note of workspace-a") || !strings.Contains(page, "Note of workspace-b") {
		t.Fatalf("workspace-b's scratch window lists %s", page)
	}
	if page := as("workspace-b", getActionRequest(scratchPage(a))).Body.String(); strings.Contains(page, "Note of workspace-a") || !strings.Contains(page, "data-scratch-gone>") {
		t.Fatalf("workspace-b sees workspace-a's scratch session: %s", page)
	}
	if response := as("workspace-b", formActionRequest("/scratch/open", map[string]string{"session": a}, true)); response.Code != http.StatusNotFound {
		t.Fatalf("workspace-b opened workspace-a's scratch session: %d %s", response.Code, response.Body.String())
	}
}

// A saved scratch session continues in a folder as Pi's fork of it there, and leaves the scratch sessions.
func TestASavedScratchSessionContinuesInAFolder(t *testing.T) {
	cfg, _, _, project := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := openScratch(t, handler, nil)
	if !sidebarShowsScratch(handler, scratch.Session) {
		t.Fatal("the sidebar's button doesn't name the scratch session")
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Remember scratchpad"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, scratch.Session, 0)
	inside := filepath.Join(cfg.ScratchRoot, "inside")
	if err := os.Mkdir(inside, 0700); err != nil {
		t.Fatal(err)
	}
	if response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": inside, "fork_from": scratch.Session}, true)); response.Code != http.StatusUnprocessableEntity {
		t.Fatalf("continue in the scratch sessions' folder = %d %s", response.Code, response.Body.String())
	}

	response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": project, "fork_from": scratch.Session}, true))
	var continued scratchPayload
	decodeActionJSON(t, response, &continued)
	if response.Code != http.StatusOK || continued.Session == "" || continued.Session == scratch.Session {
		t.Fatalf("continue = %d %s", response.Code, response.Body.String())
	}
	if sidebar := serveAction(handler, getActionRequest("/sidebar")).Body.String(); !strings.Contains(sidebar, `data-session-path="`+continued.Session+`"`) {
		t.Fatalf("the sidebar doesn't list the continued session: %s", sidebar)
	}
	if _, err := os.Stat(scratch.Session); !os.IsNotExist(err) {
		t.Fatalf("the scratch session stayed: %v", err)
	}
	if sidebarShowsScratch(handler, scratch.Session) {
		t.Fatal("the sidebar's button names the scratch session that continued in a folder")
	}
	if next := openScratch(t, handler, nil); next.Session == scratch.Session {
		t.Fatal("the window opened the scratch session that continued in a folder")
	}
}

// Files that the gateway or Pi wrote, by path, with their modification times. The gateway's Pi extension, which it
// installs as Pi first starts, and logs don't count.
func writtenFiles(t *testing.T, roots ...string) map[string]time.Time {
	t.Helper()
	files := make(map[string]time.Time)
	for _, root := range roots {
		_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if err == nil && !entry.IsDir() && !strings.HasSuffix(path, ".log") && !strings.Contains(path, "/pi-extensions/") {
				if info, err := entry.Info(); err == nil {
					files[path] = info.ModTime()
				}
			}
			return nil
		})
	}
	return files
}

func TestIncognitoScratchSessionIsNeverListedOrSaved(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	cfg, alpha, _, _ := fakePiConfig(t)
	cfg.RPCIdleTimeout, cfg.RPCIdleSweep = time.Millisecond, 5*time.Millisecond
	handler := startGateway(t, cfg)
	stateRoot := filepath.Dir(cfg.ReadStatePath)
	// The first page load writes what the gateway keeps about the existing sessions.
	serveAction(handler, getActionRequest("/?session="+url.QueryEscape(alpha)))
	before := writtenFiles(t, stateRoot, cfg.Home)

	scratch := startIncognito(t, handler)
	if again := openScratch(t, handler, nil); again.Session != scratch.Session {
		t.Fatalf("the window opened %s, then %s", scratch.Session, again.Session)
	}
	// Turning incognito on again, such as in another tab, opens the one there is.
	if again := startIncognito(t, handler); again.Session != scratch.Session {
		t.Fatalf("a second incognito session replaced %s with %s", scratch.Session, again.Session)
	}
	if scratch.Redirect != scratchPage(scratch.Session) {
		t.Fatalf("redirect = %s", scratch.Redirect)
	}
	shown := "/events?session=" + url.QueryEscape(scratch.Session)
	if page := serveAction(handler, getActionRequest(scratch.Redirect)); page.Code != http.StatusOK || !strings.Contains(page.Body.String(), shown) {
		t.Fatalf("scratch page = %d %s", page.Code, page.Body.String())
	}
	prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Hello"}, true))
	if prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	// Pi isn't stopped for being idle, which would lose the session.
	waitForFakePiSettled(t, handler, scratch.Session, 0)
	time.Sleep(50 * time.Millisecond)
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Still there?"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt after the idle timeout = %d %s", prompt.Code, prompt.Body.String())
	}

	for _, target := range []string{"/sidebar", "/sessions/palette", "/?session=" + url.QueryEscape(alpha), "/?session=" + url.QueryEscape(scratch.Session)} {
		if body := serveAction(handler, getActionRequest(target)).Body.String(); strings.Contains(body, url.QueryEscape(scratch.Session)) || strings.Contains(body, scratch.Session) {
			t.Fatalf("%s shows the scratch session: %s", target, body)
		}
	}
	local := localHandler(t, handler)
	for _, target := range []string{"/sessions", "/conversation?session=" + url.QueryEscape(scratch.Session)} {
		response := serveAction(local, getActionRequest(target))
		if strings.Contains(response.Body.String(), scratch.Session) || (strings.HasPrefix(target, "/conversation") && response.Code != http.StatusNotFound) {
			t.Fatalf("gripi command %s reached the scratch session: %d %s", target, response.Code, response.Body.String())
		}
	}

	after := writtenFiles(t, stateRoot, cfg.Home)
	for path, modified := range after {
		if previous, existed := before[path]; !existed || !previous.Equal(modified) {
			t.Fatalf("the scratch session wrote %s", path)
		}
	}
	roots, _ := filepath.Glob(filepath.Join(temporary, "gripi-scratch-*"))
	if folders := writtenFiles(t, roots...); len(roots) != 1 || len(folders) != 1 {
		t.Fatalf("scratch folders hold %v, want only the gateway's lock", folders)
	}

	// A new session ends the incognito one.
	if next := openScratch(t, handler, map[string]string{"new": "1"}); next.Session == scratch.Session {
		t.Fatal("a new scratch session opened the incognito one")
	}
	sessions, _ := filepath.Glob(filepath.Join(temporary, "gripi-scratch-*", "gateway-*", "session-*"))
	if len(sessions) != 0 {
		t.Fatalf("the ended incognito session kept %v", sessions)
	}
	// The overlay's page of a scratch session that ended says so, and shows no other session in its place.
	ended := serveAction(handler, getActionRequest(scratch.Redirect))
	if body := ended.Body.String(); !strings.Contains(body, "data-scratch-gone>") || strings.Contains(body, url.QueryEscape(alpha)) || !strings.Contains(ended.Header().Get("Content-Security-Policy"), "frame-ancestors 'self'") {
		t.Fatalf("the page of an ended incognito session = %s", body)
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Again"}, true)); prompt.Code != http.StatusNotFound {
		t.Fatalf("prompt to an ended incognito session = %d %s", prompt.Code, prompt.Body.String())
	}
	if next := startIncognito(t, handler); next.Session == scratch.Session {
		t.Fatal("a new incognito session reused the ended one's key")
	}
}

func TestIncognitoScratchSessionsBelongToTheirWorkspace(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, _, _, _ := fakePiConfig(t)
	root := filepath.Dir(cfg.ReadStatePath)
	cfg.MultiUserMode = true
	cfg.WorkspaceSecretPath, cfg.WorkspaceAccessPath, cfg.WorkspaceOwnershipPath = filepath.Join(root, "secret"), filepath.Join(root, "workspace-access.json"), filepath.Join(root, "owners.json")
	handler := startGateway(t, cfg)
	workspaces := access.NewWorkspaceStore(cfg.WorkspaceAccessPath)
	scratch := make(map[string]scratchPayload)
	for _, workspace := range []string{"workspace-a", "workspace-b"} {
		if err := workspaces.ApproveWorkspace(workspace); err != nil {
			t.Fatal(err)
		}
		request := formActionRequest("/scratch/open", map[string]string{"incognito": "1"}, true)
		request.Header.Set("Cookie", "gripi_workspace="+workspace)
		response := serveAction(handler, request)
		var payload scratchPayload
		decodeActionJSON(t, response, &payload)
		if payload.Session == "" {
			t.Fatalf("%s got no scratch session: %d %s", workspace, response.Code, response.Body.String())
		}
		scratch[workspace] = payload
	}
	if scratch["workspace-a"].Session == scratch["workspace-b"].Session {
		t.Fatal("two workspaces share a scratch session")
	}

	shown := "/events?session=" + url.QueryEscape(scratch["workspace-a"].Session)
	request := getActionRequest(scratch["workspace-a"].Redirect)
	request.Header.Set("Cookie", "gripi_workspace=workspace-b")
	if page := serveAction(handler, request); strings.Contains(page.Body.String(), shown) {
		t.Fatal("another workspace sees the scratch session")
	}
	prompt := formActionRequest("/prompt", map[string]string{"session": scratch["workspace-a"].Session, "message": "Hello"}, true)
	prompt.Header.Set("Cookie", "gripi_workspace=workspace-b")
	if response := serveAction(handler, prompt); response.Code != http.StatusNotFound {
		t.Fatalf("another workspace's prompt = %d %s", response.Code, response.Body.String())
	}
	own := getActionRequest(scratch["workspace-a"].Redirect)
	own.Header.Set("Cookie", "gripi_workspace=workspace-a")
	if page := serveAction(handler, own); !strings.Contains(page.Body.String(), shown) {
		t.Fatalf("its own workspace doesn't see the scratch session: %d", page.Code)
	}

	// The model chosen in one workspace's scratch session doesn't start another's.
	choose := formActionRequest("/sessions/model_settings", map[string]string{"session": scratch["workspace-a"].Session, "provider": "e2e", "model": "contract-model", "thinking": "high"}, true)
	choose.Header.Set("Cookie", "gripi_workspace=workspace-a")
	if response := serveAction(handler, choose); response.Code != http.StatusOK {
		t.Fatalf("choose a model = %d %s", response.Code, response.Body.String())
	}
	var next scratchPayload
	for _, fields := range []map[string]string{{"new": "1"}, {"incognito": "1"}} {
		request = formActionRequest("/scratch/open", fields, true)
		request.Header.Set("Cookie", "gripi_workspace=workspace-b")
		if response := serveAction(handler, request); response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &next) != nil {
			t.Fatalf("open %v = %d %s", fields, response.Code, response.Body.String())
		}
	}
	if next.Session == scratch["workspace-b"].Session {
		t.Fatal("workspace-b's incognito session didn't end")
	}
	if model := scratchModel(t, handler, "workspace-b", next.Session); model != "e2e/fixture-model medium" {
		t.Fatalf("another workspace's scratch session runs %s", model)
	}
}

// Pi keeps a scratch session only in memory, so it is gone once its Pi ends, such as after a crash.
func TestAnIncognitoScratchSessionEndsWithItsPi(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, _, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	if !sidebarShowsScratch(handler, scratch.Session) {
		t.Fatal("the sidebar's button doesn't name the incognito session")
	}
	contents, err := os.ReadFile(filepath.Join(filepath.Dir(cfg.ReadStatePath), "fake-pi.log"))
	if err != nil {
		t.Fatal(err)
	}
	var started struct {
		PID int `json:"pid"`
	}
	if err := json.Unmarshal([]byte(strings.SplitN(string(contents), "\n", 2)[0]), &started); err != nil || started.PID == 0 {
		t.Fatalf("fake Pi log %q: %v", contents, err)
	}
	if err := syscall.Kill(started.PID, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}

	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		response := serveAction(handler, getActionRequest("/events?session="+url.QueryEscape(scratch.Session)))
		var events struct {
			Gone bool `json:"gone"`
		}
		decodeActionJSON(t, response, &events)
		if events.Gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("events after Pi ended = %d %s", response.Code, response.Body.String())
		}
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Hello"}, true)); prompt.Code == http.StatusOK {
		t.Fatalf("a prompt started the ended scratch session again: %s", prompt.Body.String())
	}
	if sidebarShowsScratch(handler, scratch.Session) {
		t.Fatal("the sidebar's button names the ended scratch session")
	}
	if next := openScratch(t, handler, nil); next.Session == scratch.Session {
		t.Fatal("the ended scratch session was opened again")
	}
	if saved, _ := filepath.Glob(filepath.Join(cfg.SessionsRoot, "*", "*.jsonl")); len(saved) != 0 {
		t.Fatalf("Pi saved %v", saved)
	}
}

// What needs a saved session, or keeps something about it, isn't offered for a scratch session.
func TestIncognitoScratchSessionRefusesWhatNeedsASavedSession(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, _, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	session := url.QueryEscape(scratch.Session)

	for _, target := range []string{"/sessions/fork_messages?session=" + session, "/sessions/tree_entries?session=" + session} {
		if response := serveAction(handler, getActionRequest(target)); response.Code != http.StatusConflict {
			t.Errorf("GET %s = %d %s", target, response.Code, response.Body.String())
		}
	}
	for _, target := range []string{"/sessions/new", "/sessions/rename", "/sessions/delete", "/sessions/tree", "/sessions/tree/label", "/sessions/fork", "/sessions/clone", "/sessions/export", "/sessions/takeover", "/sessions/pin", "/sessions/mark_read", "/workers/move", "/workers/return", "/workers/forward", "/workers/unforward"} {
		fields := map[string]string{"session": scratch.Session, "name": "Renamed", "entry_id": "x", "pinned": "true", "worker": "box", "port": "3000"}
		if response := serveAction(handler, formActionRequest(target, fields, true)); response.Code != http.StatusConflict {
			t.Errorf("POST %s = %d %s", target, response.Code, response.Body.String())
		}
	}
	// A scratch session can't be a sub-session's parent, which Gripi would keep.
	if response := serveAction(handler, formActionRequest("/sessions/new_at_cwd", map[string]string{"cwd": t.TempDir(), "parent": scratch.Session}, true)); response.Code == http.StatusOK {
		t.Errorf("a sub-session of the scratch session started: %s", response.Body.String())
	}
	for _, message := range []string{"/name Renamed", "/fork", "/tree", "/new", "/clone"} {
		response := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": message}, true))
		var result struct {
			Message string `json:"message"`
		}
		decodeActionJSON(t, response, &result)
		if response.Code != http.StatusOK || !strings.Contains(result.Message, "isn’t available in a quick session") {
			t.Errorf("prompt %q = %d %+v", message, response.Code, result)
		}
	}
	commands := serveAction(handler, getActionRequest("/commands?session="+session)).Body.String()
	for _, name := range []string{"name", "export", "fork", "tree", "clone", "new"} {
		if strings.Contains(commands, `data-command-name="`+name+`"`) {
			t.Errorf("the scratch session's commands offer /%s", name)
		}
	}
	if !strings.Contains(commands, `data-command-name="compact"`) {
		t.Fatalf("commands = %s", commands)
	}
}

// Pi keeps a scratch session only in memory, so a page shows its conversation from Pi.
func TestIncognitoScratchSessionShowsItsConversationAfterAReload(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, _, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Remember scratchpad"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, scratch.Session, 0)

	page := serveAction(handler, getActionRequest(scratch.Redirect)).Body.String()
	if !strings.Contains(page, "Remember scratchpad") || !strings.Contains(page, "message--assistant") {
		t.Fatalf("scratch page after the reply = %s", page)
	}
	older := serveAction(handler, getActionRequest("/conversation_older?session="+url.QueryEscape(scratch.Session)+"&cursor=1"))
	var payload struct {
		HTML string `json:"html"`
	}
	decodeActionJSON(t, older, &payload)
	if older.Code != http.StatusOK || !strings.Contains(payload.HTML, "Remember scratchpad") || strings.Contains(payload.HTML, "message--assistant") {
		t.Fatalf("older messages = %d %s", older.Code, payload.HTML)
	}
}

// A scratch session continues in a folder as Pi's fork of it there, a saved session, and the scratch session ends.
func TestAnIncognitoScratchSessionContinuesInAFolder(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	cfg, _, _, project := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Remember scratchpad"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, scratch.Session, 0)
	if response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": filepath.Join(project, "missing"), "fork_from": scratch.Session}, true)); response.Code != http.StatusUnprocessableEntity {
		t.Fatalf("continue in a missing folder = %d %s", response.Code, response.Body.String())
	}
	// A page of a scratch session that has ended, such as in another tab, continues no other one.
	if response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": project, "fork_from": "ended.jsonl"}, true)); response.Code != http.StatusNotFound || !strings.Contains(response.Body.String(), "This quick session has ended.") {
		t.Fatalf("continue an ended scratch session = %d %s", response.Code, response.Body.String())
	}

	response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": project, "fork_from": scratch.Session}, true))
	var continued scratchPayload
	decodeActionJSON(t, response, &continued)
	if response.Code != http.StatusOK || continued.Session == "" || continued.Session == scratch.Session {
		t.Fatalf("continue = %d %s", response.Code, response.Body.String())
	}
	contents, err := os.ReadFile(continued.Session)
	if err != nil {
		t.Fatal(err)
	}
	var header struct {
		CWD string `json:"cwd"`
	}
	if err := json.Unmarshal(bytes.SplitN(contents, []byte("\n"), 2)[0], &header); err != nil || header.CWD != project || !bytes.Contains(contents, []byte("Remember scratchpad")) {
		t.Fatalf("the continued session's file = %s", contents)
	}
	if page := serveAction(handler, getActionRequest(continued.Redirect)).Body.String(); !strings.Contains(page, "Remember scratchpad") {
		t.Fatalf("the continued session's page = %s", page)
	}
	if sidebar := serveAction(handler, getActionRequest("/sidebar")).Body.String(); !strings.Contains(sidebar, `data-session-path="`+continued.Session+`"`) {
		t.Fatalf("the sidebar doesn't list the continued session: %s", sidebar)
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": continued.Session, "message": "Still there?"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt to the continued session = %d %s", prompt.Code, prompt.Body.String())
	}

	if ended := serveAction(handler, getActionRequest(scratch.Redirect)).Body.String(); !strings.Contains(ended, "data-scratch-gone>") {
		t.Fatalf("the scratch session's page after it continued = %s", ended)
	}
	if folders, _ := filepath.Glob(filepath.Join(temporary, "gripi-scratch-*", "gateway-*", "session-*")); len(folders) != 0 {
		t.Fatalf("continuing kept %v", folders)
	}
	if again := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": project, "fork_from": scratch.Session}, true)); again.Code != http.StatusNotFound {
		t.Fatalf("continue without a scratch session = %d %s", again.Code, again.Body.String())
	}
}

// While Pi works, the scratch session stays as it is.
func TestAScratchSessionContinuesOnlyWhilePiWaits(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, _, _, project := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Start the abort scenario"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}

	response := serveAction(handler, formActionRequest("/scratch/continue", map[string]string{"cwd": project, "fork_from": scratch.Session}, true))
	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "Session is busy") {
		t.Fatalf("continue while Pi works = %d %s", response.Code, response.Body.String())
	}
	if again := openScratch(t, handler, nil); again.Session != scratch.Session {
		t.Fatalf("the scratch session ended: %s, then %s", scratch.Session, again.Session)
	}
	if saved, _ := filepath.Glob(filepath.Join(cfg.SessionsRoot, "*", "*.jsonl")); len(saved) != 0 {
		t.Fatalf("Pi saved %v", saved)
	}
}

// A scratch session's images stay in memory: in the prompt, in Pi, and on their way to the page.
func TestIncognitoScratchSessionImagesNeverReachDisk(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	cfg, _, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	scratch := startIncognito(t, handler)
	png := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{1}, 2<<20)...)

	request := multipartRequest(t, "/prompt", map[string]string{"session": scratch.Session, "message": "Look"}, "images", "image.png", "image/png", png)
	request.Header.Set("Accept", "application/json")
	prompt := serveAction(handler, request)
	if prompt.Code != http.StatusOK {
		t.Fatalf("image prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, scratch.Session, 0)
	if attachments := writtenFiles(t, cfg.AttachmentsRoot); len(attachments) != 0 {
		t.Fatalf("the image was saved to %v", attachments)
	}
	if written, _ := filepath.Glob(filepath.Join(temporary, "multipart-*")); len(written) != 0 {
		t.Fatalf("the upload was written to %v", written)
	}

	page := serveAction(handler, getActionRequest(scratch.Redirect)).Body.String()
	source := regexp.MustCompile(`/session_images/[^"]+`).FindString(page)
	if source == "" {
		t.Fatalf("the page shows no image: %s", page)
	}
	image := serveAction(handler, getActionRequest(html.UnescapeString(source)))
	if image.Code != http.StatusOK || image.Header().Get("Content-Type") != "image/png" || !bytes.Equal(image.Body.Bytes(), png) {
		t.Fatalf("image = %d %s, %d bytes", image.Code, image.Header().Get("Content-Type"), image.Body.Len())
	}

	// Pi takes a prompt and repeats it as one line of its output, which Gripi reads up to 65 MiB.
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("session", scratch.Session)
	for index := range 4 {
		part, _ := writer.CreatePart(textproto.MIMEHeader{"Content-Disposition": {fmt.Sprintf(`form-data; name="images"; filename="%d.png"`, index)}, "Content-Type": {"image/png"}})
		_, _ = part.Write(bytes.Repeat([]byte{2}, 9<<20))
	}
	_ = writer.Close()
	request = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4567/prompt", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	if large := serveAction(handler, request); large.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("36 MiB of images = %d %s", large.Code, large.Body.String())
	}
	// Quotes take twice their size in the line.
	request = multipartRequest(t, "/prompt", map[string]string{"session": scratch.Session, "message": strings.Repeat(`"`, 25<<20)}, "images", "image.png", "image/png", png)
	if large := serveAction(handler, request); large.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("25 MiB of quotes = %d %s", large.Code, large.Body.String())
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Still there?"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt after refused ones = %d %s", prompt.Code, prompt.Body.String())
	}
}

// scratchModel is the model and thinking level that the session of the workspace runs, as "provider/id level".
func scratchModel(t *testing.T, handler http.Handler, workspace, session string) string {
	t.Helper()
	request := getActionRequest("/sessions/model_settings?session=" + url.QueryEscape(session))
	if workspace != "" {
		request.Header.Set("Cookie", "gripi_workspace="+workspace)
	}
	response := serveAction(handler, request)
	var settings struct {
		State struct {
			Model struct {
				Provider string `json:"provider"`
				ID       string `json:"id"`
			} `json:"model"`
			ThinkingLevel string `json:"thinkingLevel"`
		} `json:"state"`
	}
	decodeActionJSON(t, response, &settings)
	return settings.State.Model.Provider + "/" + settings.State.Model.ID + " " + settings.State.ThinkingLevel
}

func TestAScratchSessionStartsOnTheModelLastChosenInOne(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, alpha, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	choose := func(session string) {
		t.Helper()
		fields := map[string]string{"session": session, "provider": "e2e", "model": "contract-model", "thinking": "high"}
		if response := serveAction(handler, formActionRequest("/sessions/model_settings", fields, true)); response.Code != http.StatusOK {
			t.Fatalf("choose a model = %d %s", response.Code, response.Body.String())
		}
	}

	// What is chosen in other sessions doesn't count.
	choose(alpha)
	first := startIncognito(t, handler)
	if model := scratchModel(t, handler, "", first.Session); model != "e2e/fixture-model medium" {
		t.Fatalf("the first scratch session runs %s", model)
	}
	choose(first.Session)
	// A saved scratch session starts on what was chosen in an incognito one, and the other way round.
	second := openScratch(t, handler, map[string]string{"new": "1"})
	if model := scratchModel(t, handler, "", second.Session); model != "e2e/contract-model high" {
		t.Fatalf("the next scratch session runs %s", model)
	}
	if response := serveAction(handler, formActionRequest("/sessions/cycle_thinking", map[string]string{"session": second.Session}, true)); response.Code != http.StatusOK {
		t.Fatalf("cycle thinking = %d %s", response.Code, response.Body.String())
	}
	if model := scratchModel(t, handler, "", startIncognito(t, handler).Session); model != "e2e/contract-model off" {
		t.Fatalf("the scratch session after a cycled thinking level runs %s", model)
	}

	// The choice outlasts the gateway.
	_ = handler.(interface{ Close(context.Context) error }).Close(context.Background())
	handler = startGateway(t, cfg)
	if model := scratchModel(t, handler, "", startIncognito(t, handler).Session); model != "e2e/contract-model off" {
		t.Fatalf("the scratch session after a restart runs %s", model)
	}
}

// A scratch session starts on Pi's default model when Pi can't choose the one last chosen, and a choice that ends Pi
// doesn't end the next scratch session's too.
func TestAScratchSessionStartsWithoutAModelThatPiCantChoose(t *testing.T) {
	for _, test := range []struct{ name, model string }{{"gone", "gone-model"}, {"fatal", "fatal-model"}} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("TMPDIR", t.TempDir())
			cfg, _, _, _ := fakePiConfig(t)
			if err := os.WriteFile(cfg.ScratchModelPath, []byte(`{"users":{"":{"provider":"e2e","modelId":"`+test.model+`","thinkingLevel":"high"}}}`), 0600); err != nil {
				t.Fatal(err)
			}
			handler := startGateway(t, cfg)
			scratch := startIncognito(t, handler)
			if test.model == "fatal-model" {
				scratch = openScratch(t, handler, nil)
			}
			if model := scratchModel(t, handler, "", scratch.Session); model != "e2e/fixture-model medium" {
				t.Fatalf("the scratch session runs %s", model)
			}
			if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Hello"}, true)); prompt.Code != http.StatusOK {
				t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
			}
		})
	}
}

// Refusing a scratch session's routes leaves a malformed request to another session refused as before.
func TestScratchRefusalsKeepRefusingMalformedRequests(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	cfg, alpha, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4567/sessions/rename", strings.NewReader("session="+url.QueryEscape(alpha)+"&name=Renamed&bad=%ZZ"))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if response := serveAction(handler, request); response.Code != http.StatusBadRequest {
		t.Fatalf("malformed rename = %d %s", response.Code, response.Body.String())
	}
}
