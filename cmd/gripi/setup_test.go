package main

import (
	"archive/zip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setupHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	agent := filepath.Join(home, "my-agent")
	t.Setenv("PI_CODING_AGENT_DIR", agent)
	return agent
}

func putSetup(t *testing.T, dir, name, text string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0700); err != nil {
		t.Fatal(err)
	}
}

func checkSetup(t *testing.T, dir, name, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil || string(got) != want {
		t.Fatalf("%s: %q, %v; want %q", name, got, err, want)
	}
}

func TestExportPortablePiSetup(t *testing.T) {
	agent, repo := setupHome(t), t.TempDir()
	for _, name := range []string{"auth.json", "mcp-auth.json", "trust.json", "sessions/x", "models.json", "mcp.json", "npm/a", "settings.json.bak", "extensions/.env", "extensions/node_modules/a", "extensions/.git/config"} {
		putSetup(t, agent, name, "private")
	}
	putSetup(t, agent, "AGENTS.md", "instructions")
	putSetup(t, repo, "settings.json", "{}")
	putSetup(t, repo, "skills/demo/tool.sh", "echo test")
	for _, name := range []string{"skills", "settings.json"} {
		if err := os.Symlink(filepath.Join(repo, name), filepath.Join(agent, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(agent, filepath.Join(repo, "skills/loop")); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(t.TempDir(), "pi.zip")
	code, _, warnings := runCLI("export", archive)
	if code != 0 || !strings.Contains(warnings, "skills/loop") || !strings.Contains(warnings, "models.json") {
		t.Fatalf("export = %d, %s", code, warnings)
	}
	z, err := zip.OpenReader(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	want := map[string]string{"agent/AGENTS.md": "instructions", "agent/settings.json": "{}", "agent/skills/demo/tool.sh": "echo test", "README.md": "gripi import", ".gitignore": "auth.json"}
	for _, f := range z.File {
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(r)
		r.Close()
		if err != nil || want[f.Name] == "" || !strings.Contains(string(data), want[f.Name]) || !f.Mode().IsRegular() {
			t.Fatalf("unexpected %q: %q (%v)", f.Name, data, err)
		}
		delete(want, f.Name)
	}
	if len(want) != 0 {
		t.Fatalf("missing %v", want)
	}
	if code, _, _ := runCLI("export", archive); code == 0 {
		t.Fatal("overwrote a snapshot")
	}
}
