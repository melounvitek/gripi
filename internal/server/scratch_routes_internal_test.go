package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	gripi "github.com/melounvitek/gripi"
	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/config"
)

func TestScratchPromptImagesStayForTheirOwnerUntilNewerOnesTakeTheirPlace(t *testing.T) {
	app := &application{scratch: scratchSessions{byOwner: map[string]*scratchSession{"alice": {key: "a"}, "bob": {key: "b"}}, ended: map[string]bool{}}}
	first, err := app.scratch.keepImage("a", bytes.Repeat([]byte{1}, 40<<20), "image/png")
	if err != nil {
		t.Fatal(err)
	}
	second, err := app.scratch.keepImage("a", bytes.Repeat([]byte{2}, 30<<20), "image/jpeg")
	if err != nil {
		t.Fatal(err)
	}
	get := func(source, owner string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, source, nil)
		request.SetPathValue("token", path.Base(source))
		request.Header.Set("Cookie", workspaceCookieName+"="+owner)
		response := httptest.NewRecorder()
		app.scratchPromptImage(response, request)
		return response
	}

	if response := get(first, "alice"); response.Code != http.StatusNotFound {
		t.Fatalf("an image that newer ones replaced = %d", response.Code)
	}
	if response := get(second, "alice"); response.Code != http.StatusOK || response.Header().Get("Content-Type") != "image/jpeg" || response.Body.Len() != 30<<20 {
		t.Fatalf("the latest image = %d %s, %d bytes", response.Code, response.Header().Get("Content-Type"), response.Body.Len())
	}
	if response := get(second, "bob"); response.Code != http.StatusNotFound {
		t.Fatalf("another user's image = %d", response.Code)
	}
	app.scratch.ended["a"] = true
	if response := get(second, "alice"); response.Code != http.StatusNotFound {
		t.Fatalf("an ended scratch session's image = %d", response.Code)
	}
}

// newFakePiScratchHandler serves a gateway whose Pi is the fake Pi, which holds the start of a new quick session's Pi
// until release, and returns the fake Pi's log.
func newFakePiScratchHandler(t *testing.T) (handler *Handler, release func(), piLog string) {
	t.Helper()
	root := t.TempDir()
	home := filepath.Join(root, "home")
	fakePi, err := filepath.Abs(filepath.Join("..", "..", "e2e", "support", "fake_pi.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		Address: "127.0.0.1:4567", Environment: "test", Home: home, BrowserAuthDisabled: true,
		SessionsRoot: filepath.Join(home, ".pi", "agent", "sessions"), ScratchRoot: filepath.Join(home, ".pi", "gripi", "scratch"),
		ReadStatePath: filepath.Join(root, "read.json"), PinnedSessionsPath: filepath.Join(root, "pinned.json"), BrowserAccessPath: filepath.Join(root, "browser.json"),
		PiCommand: []string{"node", fakePi},
	}
	hold, piLog := filepath.Join(root, "pi-start-hold"), filepath.Join(root, "fake-pi.log")
	if err := os.WriteFile(hold, nil, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GRIPI_E2E_PI_START_HOLD", hold)
	t.Setenv("GRIPI_E2E_SESSIONS_ROOT", cfg.SessionsRoot)
	t.Setenv("GRIPI_E2E_FAKE_PI_LOG", piLog)
	served, err := newPiHandler(cfg, gripi.WebFiles, randomBrowserToken)
	if err != nil {
		t.Fatal(err)
	}
	handler = served.(*Handler)
	t.Cleanup(func() { _ = handler.Close(context.Background()) })
	return handler, func() { _ = os.Remove(hold) }, piLog
}

func postScratchForm(handler http.Handler, target string, values url.Values) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4567"+target, strings.NewReader(values.Encode()))
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

// An update waits for a new quick session's Pi that starts, and once it is up, the session is an ordinary new one.
func TestAQuickSessionsPiStartHoldsAnUpdateAndThenEnds(t *testing.T) {
	handler, release, piLog := newFakePiScratchHandler(t)
	app := handler.app
	opened := postScratchForm(handler, "/scratch/open", url.Values{"new": {"1"}})
	var scratch struct {
		Session string `json:"session"`
	}
	if err := json.Unmarshal(opened.Body.Bytes(), &scratch); err != nil || scratch.Session == "" {
		t.Fatalf("open = %d %s", opened.Code, opened.Body.String())
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if contents, _ := os.ReadFile(piLog); strings.Contains(string(contents), `"sessionPath":"`+scratch.Session+`"`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the quick session's Pi didn't start")
		}
	}
	if app.rpcClients.DrainIfIdle() {
		t.Fatal("an update drained the gateway while a quick session's Pi started")
	}
	release()
	for range 2 {
		if ready := postScratchForm(handler, "/scratch/ready", url.Values{"session": {scratch.Session}}); ready.Code != http.StatusOK || strings.TrimSpace(ready.Body.String()) != `{"ready":true}` {
			t.Fatalf("ready = %d %s", ready.Code, ready.Body.String())
		}
	}
	if app.scratch.start(scratch.Session) != nil {
		t.Fatal("the quick session stayed reserved after its Pi started")
	}
	if deleted := postScratchForm(handler, "/sessions/delete", url.Values{"session": {scratch.Session}}); deleted.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", deleted.Code, deleted.Body.String())
	}
	if !app.rpcClients.DrainIfIdle() {
		t.Fatal("an update didn't drain the idle gateway")
	}
}

// A start that comes after another client saved or deleted the new quick session starts no Pi.
func TestALateQuickSessionStartStartsNoPi(t *testing.T) {
	handler, release, piLog := newFakePiScratchHandler(t)
	release()
	app := handler.app
	key := app.sessionStore.NewKey(app.scratch.root)
	start := app.startScratchPi(key, nil)
	<-start.done
	if start.err != nil || app.scratch.start(key) != nil {
		t.Fatalf("the late start ended with %v, and its record = %v", start.err, app.scratch.start(key))
	}
	if contents, _ := os.ReadFile(piLog); strings.Contains(string(contents), key) {
		t.Fatalf("a Pi started for %s: %s", key, contents)
	}
}

// Closing ends the starts of new quick sessions' Pis first, also when other shutdown work runs out of time.
func TestClosingTheGatewayEndsQuickSessionStartsFirst(t *testing.T) {
	stopping, stop := context.WithCancel(context.Background())
	defer stop()
	handler := &Handler{app: &application{
		rpcClients:        agent.NewRegistry(func(string) (agent.Client, error) { return nil, os.ErrNotExist }, nil),
		updateCoordinator: &fakeUpdateCoordinator{closeErr: context.DeadlineExceeded},
		stopping:          stopping,
		stop:              stop,
	}}
	if err := handler.Close(context.Background()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("close = %v", err)
	}
	if stopping.Err() == nil {
		t.Fatal("the gateway closed without ending the starts of new quick sessions' Pis")
	}
}
