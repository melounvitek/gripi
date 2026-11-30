package main

import (
	"encoding/json"
	"strings"
	"testing"

	gateway "github.com/melounvitek/gripi/internal/server"
)

func listedSession(t *testing.T, id string) gateway.LocalSession {
	t.Helper()
	_, stdout, _ := runCLI("list", "--json")
	var listed []gateway.LocalSession
	if err := json.Unmarshal([]byte(stdout), &listed); err != nil {
		t.Fatal(err)
	}
	for _, session := range listed {
		if session.ID == id {
			return session
		}
	}
	t.Fatalf("%s is not listed: %+v", id, listed)
	return gateway.LocalSession{}
}

func TestPinAndUnpinChangeWhatTheListingReports(t *testing.T) {
	alpha, _ := fakePiGateway(t)

	code, stdout, stderr := runCLI("pin", "0a1-a", "--json")
	if session := decodeSession(t, stdout); code != 0 || stderr != "" || session.ID != "0a1-alpha" || !session.Pinned {
		t.Fatalf("gripi pin = %d, stderr %q, session %+v", code, stderr, session)
	}
	if !listedSession(t, "0a1-alpha").Pinned || listedSession(t, "0a1-beta").Pinned {
		t.Fatal("only 0a1-alpha should be pinned")
	}
	// Pinning what is pinned already is not an error.
	if code, _, stderr := runCLI("pin", "0a1-alpha"); code != 0 || stderr != "" {
		t.Fatalf("second gripi pin = %d, stderr %q", code, stderr)
	}

	code, stdout, stderr = runCLI("unpin", alpha)
	if code != 0 || stderr != "" || !strings.Contains(stdout, "0a1-alpha") {
		t.Fatalf("gripi unpin = %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if listedSession(t, "0a1-alpha").Pinned {
		t.Fatal("0a1-alpha is still pinned")
	}
}

func TestPinExplainsWhatItCannotPin(t *testing.T) {
	fakePiGateway(t)
	for _, name := range []string{"pin", "unpin"} {
		for _, usage := range [][]string{{name}, {name, "0a1-a", "0a1-b"}, {name, "0a1-a", "--bogus"}} {
			if code, stdout, stderr := runCLI(usage...); code != 2 || stdout != "" || !strings.Contains(stderr, "gripi help "+name) {
				t.Fatalf("gripi %q = %d, stdout %q, stderr %q", usage, code, stdout, stderr)
			}
		}
		if code, stdout, stderr := runCLI(name, "zzz"); code != 1 || stdout != "" || !strings.Contains(stderr, "gripi list") {
			t.Fatalf("gripi %s on an unknown session = %d, stdout %q, stderr %q", name, code, stdout, stderr)
		}
	}
}

func TestRenameNamesASession(t *testing.T) {
	fakePiGateway(t)

	code, stdout, stderr := runCLI("rename", "0a1-a", "Release planning", "--json")
	if session := decodeSession(t, stdout); code != 0 || stderr != "" || session.ID != "0a1-alpha" || session.Name != "Release planning" {
		t.Fatalf("gripi rename = %d, stderr %q, session %+v", code, stderr, session)
	}
	if name := listedSession(t, "0a1-alpha").Name; name != "Release planning" {
		t.Fatalf("listed name = %q", name)
	}
}

func TestRenameExplainsWhatItCannotRename(t *testing.T) {
	fakePiGateway(t)
	for _, usage := range [][]string{{"rename"}, {"rename", "0a1-a"}, {"rename", "", "name"}, {"rename", "0a1-a", "two", "words"}, {"rename", "0a1-a", "name", "--bogus"}} {
		if code, stdout, stderr := runCLI(usage...); code != 2 || stdout != "" || !strings.Contains(stderr, "gripi help rename") {
			t.Fatalf("gripi %q = %d, stdout %q, stderr %q", usage, code, stdout, stderr)
		}
	}
	if code, stdout, stderr := runCLI("rename", "zzz", "name"); code != 1 || stdout != "" || !strings.Contains(stderr, "gripi list") {
		t.Fatalf("gripi rename on an unknown session = %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if code, stdout, stderr := runCLI("rename", "0a1-a", " "); code != 1 || stdout != "" || !strings.Contains(stderr, "cannot be empty") {
		t.Fatalf("gripi rename to a blank name = %d, stdout %q, stderr %q", code, stdout, stderr)
	}

	_, stdout, _ := runCLI("new", t.TempDir(), "--json")
	started := decodeSession(t, stdout)
	if code, stdout, stderr := runCLI("rename", started.ID, "Too early"); code != 1 || stdout != "" || !strings.Contains(stderr, "once Pi has replied to its first message") {
		t.Fatalf("gripi rename on a new session = %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

func TestLinkPutsASessionUnderAnother(t *testing.T) {
	alpha, beta := fakePiGateway(t)

	code, stdout, stderr := runCLI("link", "0a1-a", "0a1-b", "--json")
	if session := decodeSession(t, stdout); code != 0 || stderr != "" || session.ID != "0a1-alpha" || session.Parent != beta {
		t.Fatalf("gripi link = %d, stderr %q, session %+v", code, stderr, session)
	}
	if parent := listedSession(t, "0a1-alpha").Parent; parent != beta {
		t.Fatalf("listed parent = %q", parent)
	}
	if parent := listedSession(t, "0a1-beta").Parent; parent != "" {
		t.Fatalf("the parent got a parent: %q", parent)
	}
	// The sidebar nests neither of a loop, but the listing keeps both links.
	if code, _, stderr := runCLI("link", "0a1-b", "0a1-a"); code != 0 || stderr != "" {
		t.Fatalf("gripi link back = %d, stderr %q", code, stderr)
	}
	if alphaParent, betaParent := listedSession(t, "0a1-alpha").Parent, listedSession(t, "0a1-beta").Parent; alphaParent != beta || betaParent != alpha {
		t.Fatalf("listed parents = %q, %q", alphaParent, betaParent)
	}
}

func TestLinkExplainsWhatItCannotLink(t *testing.T) {
	fakePiGateway(t)
	for _, usage := range [][]string{{"link"}, {"link", "0a1-a"}, {"link", "", "0a1-b"}, {"link", "0a1-a", "0a1-b", "0a1-b"}, {"link", "0a1-a", "0a1-b", "--bogus"}} {
		if code, stdout, stderr := runCLI(usage...); code != 2 || stdout != "" || !strings.Contains(stderr, "gripi help link") {
			t.Fatalf("gripi %q = %d, stdout %q, stderr %q", usage, code, stdout, stderr)
		}
	}
	for _, unknown := range [][]string{{"link", "zzz", "0a1-b"}, {"link", "0a1-a", "zzz"}} {
		if code, stdout, stderr := runCLI(unknown...); code != 1 || stdout != "" || !strings.Contains(stderr, "gripi list") {
			t.Fatalf("gripi %q = %d, stdout %q, stderr %q", unknown, code, stdout, stderr)
		}
	}
	if code, stdout, stderr := runCLI("link", "0a1-a", "0a1-alpha"); code != 1 || stdout != "" || !strings.Contains(stderr, "its own parent") {
		t.Fatalf("gripi link to itself = %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if parent := listedSession(t, "0a1-alpha").Parent; parent != "" {
		t.Fatalf("refused commands left a parent behind: %q", parent)
	}
}
