package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A gripi sudo request notifies the session's owner at once, unless a client of theirs shows the session.
func TestSudoRequestNotifiesAtOnceUnlessTheSessionIsFocused(t *testing.T) {
	handler := newPushTestHandler(t, false, true)
	path := writeNotificationSession(t, handler.app.config.SessionsRoot, "Server setup")
	delivered := make(chan map[string]any, 10)
	handler.app.pushNotifier = pushNotifierFunc(func(_ context.Context, owner string, payload []byte) error {
		var notification map[string]any
		if err := json.Unmarshal(payload, &notification); err != nil {
			return err
		}
		notification["owner"] = owner
		delivered <- notification
		return nil
	})
	other := filepath.Join(handler.app.config.SessionsRoot, "other")
	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}
	other = writeNotificationSession(t, other, "Other")
	// ask runs gripi sudo in a session until the returned function stops it, once its request shows.
	ask := func(path string, argv ...string) (stop func()) {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			request := httptest.NewRequestWithContext(ctx, http.MethodPost, "http://gripi/sudo", strings.NewReader(url.Values{"session": {path}, "cwd": {"/srv"}, "argv": argv}.Encode()))
			request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			handler.Local().ServeHTTP(httptest.NewRecorder(), request)
		}()
		for deadline := time.Now().Add(5 * time.Second); len(handler.app.sudoRequests.of(path)) == 0; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("gripi sudo asked nothing")
			}
		}
		return func() {
			cancel()
			<-done
		}
	}
	next := func() map[string]any {
		t.Helper()
		select {
		case notification := <-delivered:
			return notification
		case <-time.After(5 * time.Second):
			t.Fatal("no notification")
			return nil
		}
	}

	stop := ask(path, "apt-get", "install", "-y", "two words")
	first := next()
	stop()
	if first["type"] != "gripi-notification" || first["owner"] != singleUserOwner || first["title"] != "Server setup" || first["body"] != `sudo: apt-get install -y "two words"` || first["plain"] != true || first["url"] != "/?session="+url.QueryEscape(path) || !strings.HasPrefix(first["tag"].(string), "gripi-sudo:") {
		t.Fatalf("notification = %v", first)
	}
	focus := pushJSON(t, map[string]any{"client_id": "window", "session": path, "focused": true, "sequence": 1})
	if response := pushRequest(handler, http.MethodPut, "/web-push/presence", focus, ""); response.Code != http.StatusNoContent {
		t.Fatalf("presence = %d %s", response.Code, response.Body)
	}
	ask(path, "echo", "seen")()
	stop = ask(other, "echo", "unseen")
	if last := next(); last["body"] != "sudo: echo unseen" || last["title"] != "Other" || last["tag"] == first["tag"] {
		t.Fatalf("notification after one for a focused session = %v", last)
	}
	stop()

	// A countdown sends a denial-only tag, not the ID that Run now accepts.
	requests := &handler.app.sudoRequests
	requests.mu.Lock()
	requests.remember(sudoTarget{session: other}, []byte("secret")).confirmed = true
	requests.mu.Unlock()
	stop = ask(other, "echo", "away")
	defer stop()
	auto := next()
	tag := auto["tag"].(string)
	prompt := requests.of(other)[0]
	packed, _ := json.Marshal(auto)
	if auto["body"] != "sudo auto-run: echo away" || !strings.HasPrefix(tag, "gripi-sudo-auto:") || strings.Contains(string(packed), prompt.ID) {
		t.Fatalf("auto-run notification = %v", auto)
	}
	if requests.cancel(tag, func(string) bool { return false }) {
		t.Fatal("an unrelated owner denied a request")
	}
	post := func(path string) int {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "http://example.com"+path, strings.NewReader(url.Values{"id": {tag}}.Encode()))
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		handler.ServeHTTP(response, request)
		return response.Code
	}
	if post("/sudo/answer") != http.StatusConflict || post("/sudo/cancel") != http.StatusOK || post("/sudo/cancel") != http.StatusConflict {
		t.Fatal("the notification must only deny the pending command, once")
	}

	// sudo asking again after a wrong password notifies too.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	run := &sudoRun{ctx: ctx, request: &sudoRequest{view: sudoRequestView{Session: other, Display: "echo again"}}, delivered: true}
	go handler.app.sudoRequests.password(ctx, run)
	if again := next(); again["body"] != "sudo: echo again" {
		t.Fatalf("notification of asking again = %v", again)
	}
}

func TestSudoRequestNotifiesEachBrowserWithoutWaitingForAnother(t *testing.T) {
	root := t.TempDir()
	path := writeNotificationSession(t, root, "Fan-out")
	started := make(chan string, 2)
	release := make(chan struct{})
	defer close(release)
	app := notificationTestApplication(t, root, false, false, pushNotifierFunc(func(_ context.Context, owner string, _ []byte) error {
		started <- owner
		<-release
		return nil
	}))
	app.completionNotifications = newCompletionNotifier(app)
	for _, token := range []string{"desktop", "phone"} {
		if _, err := app.browserStore.ApproveCurrentBrowser(token, "test"); err != nil {
			t.Fatal(err)
		}
		owner, _ := app.pushOwner(requestWithCookie("gripi_browser=" + token))
		if err := app.pushSubscriptions.Upsert(owner, pushRouteSubscription(token)); err != nil {
			t.Fatal(err)
		}
	}

	go app.notifySudo(sudoRequestView{ID: "request", Session: path, Display: "true"})
	for range 2 {
		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("one browser held up the notification of another")
		}
	}
}

func TestSudoCountdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var requests sudoRequests
		view := sudoRequestView{Session: "session", Worker: "worker", User: "alice"}
		entry := requests.remember(view.target(), []byte("secret"))
		entry.confirmed = true
		until := entry.until
		allowed := func(string) bool { return true }
		ask := func(ctx context.Context, command string) <-chan *sudoRequest {
			result := make(chan *sudoRequest, 1)
			prompt := view
			prompt.Display = command
			go func() {
				answer, err := requests.ask(ctx, prompt)
				if err != nil {
					t.Error(err)
				}
				result <- answer
			}()
			synctest.Wait()
			return result
		}
		ctx := t.Context()
		first := ask(ctx, "first")
		time.Sleep(5 * time.Second)
		second := ask(ctx, "second")
		time.Sleep(4 * time.Second)
		id := requests.of(view.Session)[0].ID
		if !requests.cancel(id, allowed) || (<-first).password != nil {
			t.Fatal("deny did not stop the command")
		}
		synctest.Wait()
		prompt := requests.of(view.Session)[0]
		if prompt.Display != "second" || prompt.RunAt == nil || prompt.RunAt.Sub(prompt.ServerNow) != 10*time.Second {
			t.Fatalf("next countdown = %+v", prompt)
		}
		time.Sleep(9 * time.Second)
		synctest.Wait()
		if len(second) != 0 {
			t.Fatal("ran too early")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if len(second) != 1 || string((<-second).password) != "secret" || requests.cancel(prompt.ID, allowed) || entry.until != until {
			t.Fatal("auto-run did not take exactly one answer without renewing the password")
		}
		stopping, stop := context.WithCancel(ctx)
		cancelled := ask(stopping, "stopped")
		stop()
		if <-cancelled != nil {
			t.Fatal("answered after disconnect")
		}
		stale := ask(ctx, "stale")
		requests.mu.Lock()
		entry = requests.remember(view.target(), []byte("replacement"))
		entry.confirmed = true
		requests.mu.Unlock()
		time.Sleep(10 * time.Second)
		synctest.Wait()
		prompt = requests.of(view.Session)[0]
		if len(stale) != 0 || prompt.RunAt != nil || prompt.Remembered || requests.approve(prompt.ID, allowed, nil, false) != http.StatusBadRequest {
			t.Fatal("an existing request inherited a new password")
		}
		requests.cancel(prompt.ID, allowed)
		time.Sleep(time.Until(entry.until) - 5*time.Second)
		late := ask(ctx, "late")
		if requests.of(view.Session)[0].RunAt != nil {
			t.Fatal("countdown would outlive the password")
		}
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if len(late) != 0 || requests.approve(requests.of(view.Session)[0].ID, allowed, nil, false) != http.StatusBadRequest {
			t.Fatal("used an expired password")
		}
		requests.cancel(requests.of(view.Session)[0].ID, allowed)
	})
}

// An answer to sudo's asking again that comes as the run ends neither reaches askpass nor stays remembered.
func TestSudoRunTakesNoAnswerThatComesAsItEnds(t *testing.T) {
	var requests sudoRequests
	run := &sudoRun{ctx: context.Background(), request: &sudoRequest{view: sudoRequestView{Session: "s"}}, delivered: true}
	given := make(chan []byte, 1)
	go func() { given <- requests.password(context.Background(), run) }()
	var views []sudoRequestView
	for deadline := time.Now().Add(5 * time.Second); len(views) == 0; time.Sleep(time.Millisecond) {
		if views = requests.of("s"); time.Now().After(deadline) {
			t.Fatal("sudo asking again shows no request")
		}
	}

	requests.end(run)
	if status := requests.approve(views[0].ID, func(string) bool { return true }, []byte("late"), true); status != http.StatusOK {
		t.Fatalf("answer = %d", status)
	}
	if password := <-given; password != nil {
		t.Fatalf("askpass got %q", password)
	}
	if len(requests.remembered) != 0 {
		t.Fatalf("Gripi remembers %v", requests.remembered)
	}
}
