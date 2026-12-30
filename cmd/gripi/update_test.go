package main

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestUpdateUsesTheRunningGateway(t *testing.T) {
	for _, test := range []struct {
		name, first, poll, want string
		check, fails            bool
	}{
		{name: "check", check: true, first: `{"state":"available","currentSha":"aaa","targetSha":"bbb","message":"2 update commits available"}`, want: "2 update commits available (aaa → bbb)"},
		{name: "check during install", check: true, first: `{"state":"updating"}`, want: "in progress"},
		{name: "blocked", check: true, first: `{"state":"blocked","message":"Updates require the master branch"}`, fails: true, want: "require the master branch"},
		{name: "busy session", first: `{"state":"waiting","message":"Waiting for 1 active Pi session"}`, want: "queued. Waiting for 1 active Pi session"},
		{name: "busy at cutover", first: `{"state":"updating"}`, poll: `{"state":"waiting"}`, want: "queued"},
		{name: "install", first: `{"state":"updating"}`, poll: `{"state":"restarting","targetSha":"bbb"}`, want: "Installed bbb"},
		{name: "current", first: `{"state":"updating"}`, poll: `{"state":"up_to_date","currentSha":"aaa"}`, want: "up to date (aaa)"},
		{name: "build failed", first: `{"state":"updating"}`, poll: `{"state":"dependency_failed","message":"Build failed","failure":{"output":"undefined: rpc.Start"}}`, fails: true, want: "Build failed\nundefined: rpc.Start"},
		{name: "build timeout", first: `{"state":"dependency_failed","message":"Build failed","failure":{"step":"Build","timedOut":true,"output":"$ go build"}}`, fails: true, want: "Build timed out\n$ go build"},
		{name: "restart failed", first: `{"state":"error","reason":"restart","targetSha":"bbb","message":"permission denied"}`, fails: true, want: "Installed bbb, but gateway restart failed: permission denied"},
		{name: "restart queued", first: `{"state":"waiting","reason":"restart","targetSha":"bbb"}`, want: "Installed bbb. Restart queued."},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := socketPath(t)
			args, route := []string{"update"}, "POST /gateway-update"
			if test.check {
				args, route = append(args, "--check"), "POST /gateway-update/check"
			}
			server, err := startLocalServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case route:
					if !test.check {
						w.WriteHeader(http.StatusAccepted)
					}
					io.WriteString(w, test.first)
				case "GET /gateway-update":
					if test.poll == "" {
						t.Error("unexpected poll")
					}
					io.WriteString(w, test.poll)
				default:
					t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
				}
			}), path)
			if err != nil {
				t.Fatal(err)
			}
			defer server.Close()
			t.Setenv("GRIPI_SOCKET_PATH", path)
			code, stdout, stderr := runCLI(args...)
			if test.fails {
				if code != 1 || stdout != "" || !strings.Contains(stderr, test.want) {
					t.Fatalf("gripi %v = %d, stdout %q, stderr %q", args, code, stdout, stderr)
				}
			} else if code != 0 || !strings.Contains(stdout, test.want) {
				t.Fatalf("gripi %v = %d, stdout %q, stderr %q", args, code, stdout, stderr)
			}
		})
	}
}

func TestUpdateRejectsStrayArgumentsBeforeContactingTheGateway(t *testing.T) {
	t.Setenv("GRIPI_SOCKET_PATH", socketPath(t))
	for _, args := range [][]string{{"update", "--chek"}, {"update", "--check", "extra"}, {"update", "--check=false"}} {
		if code, _, stderr := runCLI(args...); code != 2 || !strings.Contains(stderr, "gripi help update") {
			t.Fatalf("gripi %v = %d, stderr %q", args, code, stderr)
		}
	}
	if code, _, stderr := runCLI("update"); code != 1 || !strings.Contains(stderr, "cannot reach the gateway") {
		t.Fatalf("update without a gateway = %d, stderr %q", code, stderr)
	}
}
