package server

import (
	"html/template"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/rendering"
)

type sidebarClient struct {
	remapClient
	agent.Responder
	pending bool
}

func (client *sidebarClient) HasPendingRequests() bool { return client.pending }
func (*sidebarClient) LiveSnapshot() agent.LiveSnapshot {
	panic("the sidebar should not snapshot the conversation")
}

func TestSidebarKeepsWaitingUntilTheLastPromptEnds(t *testing.T) {
	root := t.TempDir()
	path := writeNotificationSession(t, root, "Background session")
	app := notificationTestApplication(t, root, false, true, nil)
	client := &sidebarClient{pending: true}
	if err := app.rpcClients.Register(path, client); err != nil {
		t.Fatal(err)
	}
	pc := &pcWaiter{asking: true, approval: pcApproval{session: path, ExpiresAt: time.Now().Add(time.Minute)}}
	app.pcLinks.byID = map[string]*pcLink{"desktop": {waiting: map[string]*pcWaiter{"request": pc}}}
	check := func(want string) {
		t.Helper()
		view, err := app.preparePage(httptest.NewRequest("GET", "/sidebar?no_session=1", nil), false)
		if err != nil {
			t.Fatal(err)
		}
		var label string
		if prompt := view.SidebarActivity[path].Waiting; prompt != nil {
			label = prompt.Label
		}
		if label != want || view.SessionsWorking {
			t.Fatalf("waiting = %q, working = %t; want %q, false", label, view.SessionsWorking, want)
		}
	}
	check("pc")
	// The computer's dialog expired before it reported the dismissal.
	pc.approval.ExpiresAt = time.Now().Add(-time.Second)
	check("input")
	client.pending = false
	check("")
}

func TestCompactRelativeTime(t *testing.T) {
	for _, test := range []struct {
		name string
		age  time.Duration
		want string
	}{
		{"future", -time.Minute, "now"},
		{"recent", 30 * time.Second, "now"},
		{"minute", time.Minute, "1m"},
		{"minutes", 59*time.Minute + 30*time.Second, "59m"},
		{"hour", time.Hour, "1h"},
		{"hours", 23*time.Hour + 30*time.Minute, "23h"},
		{"day", 24 * time.Hour, "1d"},
		{"days", 10 * 24 * time.Hour, "10d"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := compactRelativeTime(time.Now().Add(-test.age)); got != test.want {
				t.Errorf("compactRelativeTime = %q, want %q", got, test.want)
			}
		})
	}
	if got := compactRelativeTime(time.Time{}); got != "—" {
		t.Errorf("unknown time = %q, want —", got)
	}
}

func TestTildePath(t *testing.T) {
	for path, want := range map[string]string{
		"/home/alice":          "~",
		"/home/alice/Work/app": "~/Work/app",
		"/home/alicex/app":     "/home/alicex/app",
		"/srv/app":             "/srv/app",
	} {
		if got := tildePath("/home/alice", path); got != want {
			t.Errorf("tildePath(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestMessageTimeLabel(t *testing.T) {
	zone := time.FixedZone("CEST", 2*60*60)
	now := time.Date(2026, time.September, 28, 20, 30, 0, 0, zone)
	for _, test := range []struct {
		name  string
		value time.Time
		want  string
	}{
		{"today", time.Date(2026, time.September, 28, 19, 4, 0, 0, zone), "19:04"},
		{"today in another zone", time.Date(2026, time.September, 27, 22, 5, 0, 0, time.UTC), "00:05"},
		{"yesterday", time.Date(2026, time.September, 27, 23, 59, 0, 0, zone), "Sep 27 23:59"},
		{"earlier this year", time.Date(2026, time.January, 7, 9, 3, 0, 0, zone), "Jan 7 09:03"},
		{"same day last year", time.Date(2025, time.September, 28, 19, 4, 0, 0, zone), "Sep 28 2025 19:04"},
		{"tomorrow", time.Date(2026, time.September, 29, 8, 0, 0, 0, zone), "Sep 29 08:00"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := messageTimeLabel(test.value, now); got != test.want {
				t.Errorf("messageTimeLabel = %q, want %q", got, test.want)
			}
		})
	}
}

func TestMessageTemplateShowsShortTimeWithFullTitle(t *testing.T) {
	timestamp := time.Now().Add(-time.Minute)
	message := &agent.Message{Role: "user", Text: "hello", Timestamp: timestamp}
	templates, err := template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}

	var rendered strings.Builder
	if err := templates.ExecuteTemplate(&rendered, "message", messageData{View: &pageView{}, Message: message}); err != nil {
		t.Fatal(err)
	}

	want := `<div class="message-meta" title="` + timestamp.Local().Format("2006-01-02 15:04") + `">` + messageTimeLabel(timestamp, time.Now()) + `</div>`
	if !strings.Contains(rendered.String(), want) {
		t.Fatalf("message time = %s, want %s", rendered.String(), want)
	}
}

func TestMessageTemplateShowsASpokenMessageAsBarsThatOpenToItsTranscript(t *testing.T) {
	timestamp := time.Now().Add(-time.Minute)
	message := &agent.Message{Role: "user", Text: voicePrefix + "What time is it?", Timestamp: timestamp}
	templates, err := template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}

	var rendered strings.Builder
	if err := templates.ExecuteTemplate(&rendered, "message", messageData{View: &pageView{}, Message: message}); err != nil {
		t.Fatal(err)
	}

	html := rendered.String()
	mark := messageTimeLabel(timestamp, time.Now()) + `</div><span class="message-voice-mark">voice</span>`
	spoken := `<details class="message-spoken"><summary class="message-spoken-bars" aria-label="Transcript">█▄ ▇▇ ▇ ▅</summary><pre class="message-body">What time is it?</pre></details>`
	if !strings.Contains(html, spoken) || strings.Contains(html, "Voice input") || !strings.Contains(html, mark) {
		t.Fatalf("spoken message = %s", html)
	}
}

// The browser draws the bars of a message spoken during a call the same way, in spokenBars in public/assets/formatting.js.
func TestSpokenBarsFollowTheWordsThatWereSaid(t *testing.T) {
	cases := map[string]string{
		"What time is it?": "█▄ ▇▇ ▇ ▅",
		"ok přesuň Pavla na čtyři, jestli může, a řekni mu že it's about the gripy release and the the charger": "▃ ▆▇▅ ▃▇▄ █ ▂▅▄ ▁▃▄ ▃▇ ▄ ▂█▄ █ ▇ ▅ ▆ ▅▄▂ ▄▇ ▄▇▆ ▃▇▃▄ ▆▆ ▄▇ ▄▇ ▃▄",
	}
	for text, want := range cases {
		if got := spokenBars(text); got != want {
			t.Errorf("spokenBars(%q) = %q, want %q", text, got, want)
		}
	}
}

func TestMessageTemplateCollapsesLongSingleLineToolOutput(t *testing.T) {
	message := &agent.Message{
		Role:     "toolResult",
		Text:     "oldest-output-" + strings.Repeat("x", 2500) + "-latest-output",
		Compact:  true,
		Summary:  "bash",
		ToolName: "bash",
	}
	templates, err := template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}

	var rendered strings.Builder
	if err := templates.ExecuteTemplate(&rendered, "message", messageData{View: &pageView{}, Message: message}); err != nil {
		t.Fatal(err)
	}

	html := rendered.String()
	fullTemplate := strings.Index(html, `<template data-tool-output-full>`)
	if fullTemplate < 0 || !strings.Contains(html, `data-tool-output-wraps="true"`) || !strings.Contains(html, `data-collapsed="true"`) || !strings.Contains(html, `>Expand</button>`) {
		t.Fatalf("long single-line output is not collapsible: %s", html)
	}
	collapsed := html[:fullTemplate]
	if strings.Contains(collapsed, "oldest-output") || !strings.Contains(collapsed, "latest-output") {
		t.Fatalf("collapsed output does not retain only the latest bounded suffix: %s", collapsed)
	}
	if !strings.Contains(html[fullTemplate:], "oldest-output") {
		t.Fatalf("expanded output does not retain the complete result: %s", html[fullTemplate:])
	}
}

func TestMessageTemplateIdentifiesPersistedPairedToolResults(t *testing.T) {
	message := &agent.Message{
		Role:                "assistant",
		Text:                "done",
		Compact:             true,
		ToolCallID:          "bash-1",
		ToolName:            "bash",
		ToolResultPersisted: true,
	}
	templates, err := template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}

	var rendered strings.Builder
	if err := templates.ExecuteTemplate(&rendered, "message", messageData{View: &pageView{}, Message: message}); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(rendered.String(), `data-tool-call-id="bash-1" data-tool-result-persisted="true"`) {
		t.Fatalf("persisted tool identity missing: %s", rendered.String())
	}
}

func TestMessageClassKeepsTheRoleOfAnOmittedMessage(t *testing.T) {
	placeholder := &agent.Message{Role: "user", Text: "Message too large to show (64.0MB)", Omitted: true}
	if got := messageClass(placeholder, false); got != "message message--user message--omitted" {
		t.Fatalf("omitted message class = %q", got)
	}
}

func TestMessageClassMarksToolCallsWithoutResultsPendingWhileTheRunGoesOn(t *testing.T) {
	call := &agent.Message{Role: "assistant", Compact: true, ToolCallID: "bash-1", ToolName: "bash", ToolPending: true}
	if got := messageClass(call, true); !strings.Contains(got, "message--tool-pending") || strings.Contains(got, "unknown") {
		t.Fatalf("pending call class = %q", got)
	}
	// The run ended without the call's result.
	if got := messageClass(call, false); !strings.Contains(got, "message--tool-unknown") || strings.Contains(got, "pending") {
		t.Fatalf("interrupted call class = %q", got)
	}
	// An earlier run ended without the call's result, and another one runs now.
	call.ToolPending, call.ToolUnknown = false, true
	if got := messageClass(call, true); !strings.Contains(got, "message--tool-unknown") || strings.Contains(got, "pending") {
		t.Fatalf("earlier interrupted call class = %q", got)
	}
	call.ToolUnknown, call.ToolResultPersisted = false, true
	for _, running := range []bool{true, false} {
		if got := messageClass(call, running); strings.Contains(got, "pending") || strings.Contains(got, "unknown") {
			t.Fatalf("completed call class = %q", got)
		}
	}
}

func TestMessageTemplatePreservesLongDiffTail(t *testing.T) {
	lines := make([]string, 18)
	for index := range lines {
		lines[index] = "context"
	}
	lines = append(lines, "+diff-start-"+strings.Repeat("x", 2500)+"-diff-end")
	message := &agent.Message{
		Role:           "toolResult",
		Text:           strings.Join(lines, "\n"),
		Compact:        true,
		Summary:        "edit",
		ToolName:       "edit",
		ToolTranscript: true,
	}
	templates, err := template.New("").Funcs(templateFunctions(rendering.NewMarkdown())).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		t.Fatal(err)
	}

	var rendered strings.Builder
	if err := templates.ExecuteTemplate(&rendered, "message", messageData{View: &pageView{}, Message: message}); err != nil {
		t.Fatal(err)
	}

	html := rendered.String()
	fullTemplate := strings.Index(html, `<template data-tool-output-full>`)

	if fullTemplate < 0 {
		t.Fatalf("long diff output is not collapsible: %s", html)
	}

	collapsed := html[:fullTemplate]
	if !strings.Contains(collapsed, `data-tool-output-wraps="false"`) || !strings.Contains(collapsed, `tool-diff-line--add`) || !strings.Contains(collapsed, "+diff-start-") || !strings.Contains(collapsed, "-diff-end") {
		t.Fatalf("collapsed diff does not retain its complete classified tail: %s", collapsed)
	}
}
