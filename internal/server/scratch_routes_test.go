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
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/access"
	"github.com/melounvitek/gripi/internal/config"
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

// scratchReady waits until the Pi of the new quick session is up, as its page does before it sends anything.
func scratchReady(t *testing.T, handler http.Handler, session, cookie string) {
	t.Helper()
	request := formActionRequest("/scratch/ready", map[string]string{"session": session}, true)
	if cookie != "" {
		request.Header.Set("Cookie", cookie)
	}
	response := serveAction(handler, request)
	var payload struct {
		Ready bool `json:"ready"`
	}
	decodeActionJSON(t, response, &payload)
	if response.Code != http.StatusOK || !payload.Ready {
		t.Fatalf("ready = %d %+v", response.Code, payload)
	}
}

// holdPiStart holds each Pi that starts a new session at a key that the gateway named, as a new quick session's,
// until release, and fail makes such Pis exit instead, until release.
func holdPiStart(t *testing.T) (release, fail func()) {
	t.Helper()
	hold := filepath.Join(t.TempDir(), "pi-start-hold")
	if err := os.WriteFile(hold, nil, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GRIPI_E2E_PI_START_HOLD", hold)
	return func() { _ = os.Remove(hold) }, func() { _ = os.WriteFile(hold, []byte("exit"), 0600) }
}

// serveLater serves the request in the background, and sends its answer to the channel.
func serveLater(handler http.Handler, request *http.Request) <-chan *httptest.ResponseRecorder {
	answered := make(chan *httptest.ResponseRecorder, 1)
	go func() { answered <- serveAction(handler, request) }()
	return answered
}

func answeredWithin(t *testing.T, answered <-chan *httptest.ResponseRecorder, limit time.Duration) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case response := <-answered:
		return response
	case <-time.After(limit):
		t.Fatalf("no answer within %s", limit)
		return nil
	}
}

// serveSoon serves a request that must not wait for a Pi that starts.
func serveSoon(t *testing.T, handler http.Handler, request *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	return answeredWithin(t, serveLater(handler, request), 2*time.Second)
}

func notAnswered(t *testing.T, answered <-chan *httptest.ResponseRecorder) {
	t.Helper()
	select {
	case response := <-answered:
		t.Fatalf("answered = %d %s", response.Code, response.Body.String())
	case <-time.After(300 * time.Millisecond):
	}
}

// entriesBeforeFirstUser returns the types of the saved session's entries before its first user message, and that
// message's line.
func entriesBeforeFirstUser(t *testing.T, path string) (types []string, user string) {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(contents)), "\n")[1:] {
		var entry struct {
			Type    string `json:"type"`
			Message struct {
				Role string `json:"role"`
			} `json:"message"`
		}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatal(err)
		}
		if entry.Message.Role == "user" {
			return types, line
		}
		types = append(types, entry.Type)
	}
	t.Fatalf("%s has no user message: %s", path, contents)
	return nil, ""
}

// piStarts returns the process IDs of the fake Pis that started for the session at path.
func piStarts(t *testing.T, cfg config.Config, path string) []int {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join(filepath.Dir(cfg.ReadStatePath), "fake-pi.log"))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var starts []int
	for _, line := range strings.Split(string(contents), "\n") {
		var record struct {
			PID         int    `json:"pid"`
			Event       string `json:"event"`
			SessionPath string `json:"sessionPath"`
		}
		if json.Unmarshal([]byte(line), &record) == nil && record.Event == "started" && record.SessionPath == path {
			starts = append(starts, record.PID)
		}
	}
	return starts
}

// waitForPiStarts waits until count fake Pis started for the session at path, and returns their process IDs.
func waitForPiStarts(t *testing.T, cfg config.Config, path string, count int) []int {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if starts := piStarts(t, cfg, path); len(starts) >= count {
			return starts
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d Pis didn't start for %s", count, path)
		}
	}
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
	scratchReady(t, handler, first.Session, "")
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

func TestAQuickSessionCannotBeAParentBeforeItsFirstReply(t *testing.T) {
	cfg, alpha, _, _ := fakePiConfig(t)
	handler := startGateway(t, cfg)
	quick := openScratch(t, handler, nil)
	scratchReady(t, handler, quick.Session, "")
	for _, route := range []string{"/sessions/new_at_cwd", "/sessions/parent"} {
		fields := map[string]string{"parent": quick.Session, "cwd": t.TempDir(), "session": alpha}
		response := serveAction(localHandler(t, handler), formActionRequest(route, fields, true))
		if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "quick session") {
			t.Errorf("%s = %d %s", route, response.Code, response.Body.String())
		}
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
		scratchReady(t, handler, payload.Session, "gripi_workspace="+workspace)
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
	scratchReady(t, handler, scratch.Session, "")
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
	scratchReady(t, handler, second.Session, "")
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
				scratchReady(t, handler, scratch.Session, "")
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

// A new quick session opens at once, while its Pi starts on the model last chosen in a quick session, which its first
// message reaches.
func TestANewQuickSessionOpensWhileItsPiStarts(t *testing.T) {
	cfg, _, _, _ := fakePiConfig(t)
	// A new gateway may have no sessions folder yet.
	if err := os.RemoveAll(cfg.SessionsRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg.ScratchModelPath, []byte(`{"users":{"":{"provider":"e2e","modelId":"contract-model","thinkingLevel":"high"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	release, _ := holdPiStart(t)
	handler := startGateway(t, cfg)
	open := func() scratchPayload {
		t.Helper()
		response := serveSoon(t, handler, formActionRequest("/scratch/open", map[string]string{"new": "1"}, true))
		var payload scratchPayload
		decodeActionJSON(t, response, &payload)
		if response.Code != http.StatusOK || payload.Session == "" {
			t.Fatalf("open a new quick session = %d %s", response.Code, response.Body.String())
		}
		return payload
	}

	scratch := open()
	// Named as Pi names a new session's file, in its folder of the quick sessions' folder.
	folder := filepath.Join(cfg.SessionsRoot, "--"+strings.ReplaceAll(strings.TrimPrefix(cfg.ScratchRoot, "/"), "/", "-")+"--")
	name := regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jsonl$`)
	if filepath.Dir(scratch.Session) != folder || !name.MatchString(filepath.Base(scratch.Session)) {
		t.Fatalf("the new quick session's key = %s", scratch.Session)
	}
	if _, err := os.Stat(scratch.Session); !os.IsNotExist(err) {
		t.Fatalf("the new quick session's file: %v", err)
	}
	page := serveSoon(t, handler, getActionRequest(scratch.Redirect)).Body.String()
	for _, shown := range []string{`name="message"`, "data-scratch-gone hidden", "data-scratch-pending", "e2e/contract-model (high)", `data-thinking-level="high"`} {
		if !strings.Contains(page, shown) {
			t.Fatalf("the page of the quick session whose Pi starts lacks %s: %s", shown, page)
		}
	}
	if events := serveSoon(t, handler, getActionRequest("/events?session="+url.QueryEscape(scratch.Session))); events.Code != http.StatusOK || strings.Contains(events.Body.String(), `"gone"`) {
		t.Fatalf("events = %d %s", events.Code, events.Body.String())
	}
	if again := open(); again.Session != scratch.Session {
		t.Fatalf("a new quick session started beside the one whose Pi starts: %s, then %s", scratch.Session, again.Session)
	}
	for _, target := range []string{"/sidebar", "/sessions/palette"} {
		if body := serveSoon(t, handler, getActionRequest(target)).Body.String(); strings.Contains(body, scratch.Session) {
			t.Fatalf("%s lists the quick session: %s", target, body)
		}
	}
	waitForPiStarts(t, cfg, scratch.Session, 1)
	if deleted := serveSoon(t, handler, formActionRequest("/sessions/delete", map[string]string{"session": scratch.Session}, true)); deleted.Code != http.StatusConflict {
		t.Fatalf("delete while Pi starts = %d %s", deleted.Code, deleted.Body.String())
	}

	ready := serveLater(handler, formActionRequest("/scratch/ready", map[string]string{"session": scratch.Session}, true))
	notAnswered(t, ready)
	release()
	if response := answeredWithin(t, ready, 5*time.Second); response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"ready":true}` {
		t.Fatalf("ready = %d %s", response.Code, response.Body.String())
	}
	if page := serveAction(handler, getActionRequest(scratch.Redirect)).Body.String(); strings.Contains(page, "data-scratch-pending") {
		t.Fatalf("the page after Pi started = %s", page)
	}

	png := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{1}, 64)...)
	request := multipartRequest(t, "/prompt", map[string]string{"session": scratch.Session, "message": "Look"}, "images", "image.png", "image/png", png)
	request.Header.Set("Accept", "application/json")
	if prompt := serveAction(handler, request); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForSessionFile(t, scratch.Session)
	if types, user := entriesBeforeFirstUser(t, scratch.Session); !slices.Equal(types, []string{"model_change", "thinking_level_change"}) || !strings.Contains(user, `"type":"image"`) {
		t.Fatalf("entries before the first message = %v, then %s", types, user)
	}
	contents, _ := os.ReadFile(scratch.Session)
	var header struct {
		CWD string `json:"cwd"`
	}
	if err := json.Unmarshal(bytes.SplitN(contents, []byte("\n"), 2)[0], &header); err != nil || header.CWD != cfg.ScratchRoot {
		t.Fatalf("the quick session's file = %s", contents)
	}
	if starts := piStarts(t, cfg, scratch.Session); len(starts) != 1 {
		t.Fatalf("the quick session's Pi started %d times", len(starts))
	}

	// The next one's page lists this one while its Pi starts.
	release, _ = holdPiStart(t)
	defer release()
	next := open()
	if page := serveSoon(t, handler, getActionRequest(next.Redirect)).Body.String(); next.Session == scratch.Session || !strings.Contains(page, "data-scratch-pending") ||
		!strings.Contains(page, "data-scratch-recent") || !strings.Contains(page, `data-scratch-open="`+html.EscapeString(scratch.Session)+`"`) {
		t.Fatalf("the page of the next quick session, %s: %s", next.Session, page)
	}
}

// Quick sessions that open while their Pi starts change nothing for other sessions, also in the quick sessions' folder.
func TestQuickSessionStartsLeaveNormalSessionsAlone(t *testing.T) {
	cfg, alpha, _, _ := fakePiConfig(t)
	if err := os.WriteFile(cfg.ScratchModelPath, []byte(`{"users":{"":{"provider":"e2e","modelId":"contract-model","thinkingLevel":"high"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	release, _ := holdPiStart(t)
	defer release()
	handler := startGateway(t, cfg)

	if prompt := serveSoon(t, handler, formActionRequest("/prompt", map[string]string{"session": alpha, "message": "Hello"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForFakePiSettled(t, handler, alpha, 0)
	if status := serveSoon(t, handler, getActionRequest("/status?session="+url.QueryEscape(alpha))); !strings.Contains(status.Body.String(), `"model":"e2e/fixture-model"`) {
		t.Fatalf("status = %d %s", status.Code, status.Body.String())
	}
	if ready := serveSoon(t, handler, formActionRequest("/scratch/ready", map[string]string{"session": alpha}, true)); ready.Code != http.StatusOK || strings.TrimSpace(ready.Body.String()) != `{"ready":true}` {
		t.Fatalf("ready = %d %s", ready.Code, ready.Body.String())
	}

	created := serveSoon(t, handler, formActionRequest("/sessions/new_at_cwd", map[string]string{"cwd": cfg.ScratchRoot}, true))
	var session scratchPayload
	decodeActionJSON(t, created, &session)
	if created.Code != http.StatusOK || session.Session == "" {
		t.Fatalf("new session in the quick sessions' folder = %d %s", created.Code, created.Body.String())
	}
	if model := scratchModel(t, handler, "", session.Session); model != "e2e/fixture-model medium" {
		t.Fatalf("the new session runs %s", model)
	}
	if page := serveSoon(t, handler, getActionRequest(scratchPage(session.Session))).Body.String(); strings.Contains(page, "data-scratch-pending") {
		t.Fatalf("the new session's page = %s", page)
	}
	if deleted := serveSoon(t, handler, formActionRequest("/sessions/delete", map[string]string{"session": session.Session}, true)); deleted.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", deleted.Code, deleted.Body.String())
	}
}

// A new quick session whose Pi couldn't start says why, and starts its Pi again on the model last chosen in a quick
// session, also when another request started it first.
func TestAQuickSessionWhosePiCantStartStartsAgainOnItsModel(t *testing.T) {
	cfg, _, _, _ := fakePiConfig(t)
	if err := os.WriteFile(cfg.ScratchModelPath, []byte(`{"users":{"":{"provider":"e2e","modelId":"contract-model","thinkingLevel":"high"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	release, fail := holdPiStart(t)
	handler := startGateway(t, cfg)
	ready := func(session string) <-chan *httptest.ResponseRecorder {
		return serveLater(handler, formActionRequest("/scratch/ready", map[string]string{"session": session}, true))
	}
	failed := func(answered <-chan *httptest.ResponseRecorder) {
		t.Helper()
		if response := answeredWithin(t, answered, 5*time.Second); response.Code != http.StatusBadGateway || !strings.Contains(response.Body.String(), `"error":"Pi could not start: `) {
			t.Fatalf("ready = %d %s", response.Code, response.Body.String())
		}
	}

	scratch := openScratch(t, handler, map[string]string{"new": "1"})
	waiting := ready(scratch.Session)
	notAnswered(t, waiting)
	fail()
	failed(waiting)
	if saved, _ := os.ReadFile(cfg.ScratchModelPath); !strings.Contains(string(saved), "contract-model") {
		t.Fatalf("the remembered model = %s", saved)
	}
	release()
	scratchReady(t, handler, scratch.Session, "")
	png := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{1}, 64)...)
	request := multipartRequest(t, "/prompt", map[string]string{"session": scratch.Session, "message": "Look"}, "images", "image.png", "image/png", png)
	request.Header.Set("Accept", "application/json")
	if prompt := serveAction(handler, request); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
	waitForSessionFile(t, scratch.Session)
	if types, user := entriesBeforeFirstUser(t, scratch.Session); !slices.Equal(types, []string{"model_change", "thinking_level_change"}) || !strings.Contains(user, `"type":"image"`) {
		t.Fatalf("entries before the first message = %v, then %s", types, user)
	}

	// Each start fails while Pi can't start.
	fail()
	next := openScratch(t, handler, map[string]string{"new": "1"})
	failed(ready(next.Session))
	// A request that doesn't wait for the page starts the Pi, and the next start follows it.
	release, _ = holdPiStart(t)
	defer release()
	before := len(piStarts(t, cfg, next.Session))
	commands := serveLater(handler, getActionRequest("/commands?session="+url.QueryEscape(next.Session)))
	waitForPiStarts(t, cfg, next.Session, before+1)
	notAnswered(t, commands)
	// Not answered once its start runs, which then follows the creation that /commands started.
	serving := make(chan struct{})
	waiting = serveLater(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		close(serving)
		handler.ServeHTTP(response, request)
	}), formActionRequest("/scratch/ready", map[string]string{"session": next.Session}, true))
	<-serving
	notAnswered(t, waiting)
	release()
	if response := answeredWithin(t, commands, 5*time.Second); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `data-command-name="immediate-command"`) {
		t.Fatalf("commands = %d %s", response.Code, response.Body.String())
	}
	if response := answeredWithin(t, waiting, 5*time.Second); response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"ready":true}` {
		t.Fatalf("ready = %d %s", response.Code, response.Body.String())
	}
	if starts := len(piStarts(t, cfg, next.Session)); starts != before+1 {
		t.Fatalf("%d Pis started, want %d", starts, before+1)
	}
}

// A model that ends Pi as it is chosen is forgotten, and the new quick session starts again on Pi's default model.
func TestASavedQuickSessionWithAModelThatEndsPiStartsOnPisDefault(t *testing.T) {
	cfg, _, _, _ := fakePiConfig(t)
	if err := os.WriteFile(cfg.ScratchModelPath, []byte(`{"users":{"":{"provider":"e2e","modelId":"fatal-model","thinkingLevel":"high"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	handler := startGateway(t, cfg)
	scratch := openScratch(t, handler, map[string]string{"new": "1"})
	// Joining the start that chose the model fails, and asking again starts Pi without it.
	for attempt := 1; ; attempt++ {
		response := serveAction(handler, formActionRequest("/scratch/ready", map[string]string{"session": scratch.Session}, true))
		if response.Code == http.StatusOK {
			break
		}
		if attempt == 2 || response.Code != http.StatusBadGateway {
			t.Fatalf("ready, attempt %d = %d %s", attempt, response.Code, response.Body.String())
		}
	}
	if saved, _ := os.ReadFile(cfg.ScratchModelPath); strings.Contains(string(saved), "fatal-model") {
		t.Fatalf("the remembered model = %s", saved)
	}
	if model := scratchModel(t, handler, "", scratch.Session); model != "e2e/fixture-model medium" {
		t.Fatalf("the quick session runs %s", model)
	}
	if prompt := serveAction(handler, formActionRequest("/prompt", map[string]string{"session": scratch.Session, "message": "Hello"}, true)); prompt.Code != http.StatusOK {
		t.Fatalf("prompt = %d %s", prompt.Code, prompt.Body.String())
	}
}

// A gateway that stops while a new quick session's Pi starts answers the page that waits for it at once, and stops
// that Pi.
func TestAGatewayThatStopsWhileAQuickSessionStartsLeavesNoPi(t *testing.T) {
	cfg, _, _, _ := fakePiConfig(t)
	model := []byte(`{"users":{"":{"provider":"e2e","modelId":"contract-model","thinkingLevel":"high"}}}`)
	if err := os.WriteFile(cfg.ScratchModelPath, model, 0600); err != nil {
		t.Fatal(err)
	}
	holdPiStart(t)
	handler := startGateway(t, cfg)
	scratch := openScratch(t, handler, map[string]string{"new": "1"})
	pid := waitForPiStarts(t, cfg, scratch.Session, 1)[0]
	waiting := serveLater(handler, formActionRequest("/scratch/ready", map[string]string{"session": scratch.Session}, true))
	notAnswered(t, waiting)

	handler.(interface{ EndQuickSessionStarts() }).EndQuickSessionStarts()
	if response := answeredWithin(t, waiting, time.Second); response.Code != http.StatusBadGateway || !strings.Contains(response.Body.String(), `"error":`) {
		t.Fatalf("ready = %d %s", response.Code, response.Body.String())
	}
	closed := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		closed <- handler.(interface{ Close(context.Context) error }).Close(ctx)
	}()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the gateway didn't stop")
	}
	for deadline := time.Now().Add(3 * time.Second); syscall.Kill(pid, 0) != syscall.ESRCH; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("Pi %d still runs", pid)
		}
	}
	if saved, _ := os.ReadFile(cfg.ScratchModelPath); !bytes.Equal(saved, model) {
		t.Fatalf("the remembered model = %s", saved)
	}
}
