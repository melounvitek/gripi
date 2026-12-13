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

func TestRefreshExportOnlyReplacesItsOwnFiles(t *testing.T) {
	agent, dir := setupHome(t), t.TempDir()
	putSetup(t, agent, "AGENTS.md", "before")
	putSetup(t, agent, "skills/old/SKILL.md", "old")
	putSetup(t, dir, "README.md", "mine")
	putSetup(t, dir, ".git/config", "mine")
	for _, text := range []string{"before", "after", "after"} {
		putSetup(t, agent, "AGENTS.md", text)
		if code, _, err := runCLI("export", dir); code != 0 {
			t.Fatal(err)
		}
		checkSetup(t, dir, "agent/AGENTS.md", text)
		checkSetup(t, dir, "README.md", "mine")
		checkSetup(t, dir, ".git/config", "mine")
		if text == "before" {
			if err := os.RemoveAll(filepath.Join(agent, "skills")); err != nil {
				t.Fatal(err)
			}
		} else if _, err := os.Stat(filepath.Join(dir, "agent/skills")); !os.IsNotExist(err) {
			t.Fatal("obsolete skill remained")
		}
	}
	putSetup(t, dir, "agent/AGENTS.md", "hand edit")
	if code, _, _ := runCLI("export", dir); code == 0 {
		t.Fatal("clobbered local edits")
	}
	checkSetup(t, dir, "agent/AGENTS.md", "hand edit")
}

func TestExportRefusesExistingAndOverlappingSetups(t *testing.T) {
	agent, dir := setupHome(t), t.TempDir()
	putSetup(t, agent, "skills/s/SKILL.md", "skill")
	putSetup(t, dir, "agent/AGENTS.md", "mine")
	for _, path := range []string{dir, agent, filepath.Join(agent, "skills", "copy"), filepath.Join(agent, "pi.zip")} {
		if code, _, _ := runCLI("export", path); code == 0 {
			t.Fatalf("allowed %s", path)
		}
	}
	checkSetup(t, dir, "agent/AGENTS.md", "mine")
	linked := t.TempDir()
	if err := os.Symlink(linked, filepath.Join(agent, "prompts")); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := runCLI("export", filepath.Join(linked, "backup")); code == 0 {
		t.Fatal("wrote inside symlink target")
	}
}

func TestImportSetupPreviewsAndBacksUpReplacements(t *testing.T) {
	for _, name := range []string{"pi.zip", "dotfiles"} {
		t.Run(name, func(t *testing.T) {
			agent, target := setupHome(t), t.TempDir()
			putSetup(t, agent, "AGENTS.md", "new")
			putSetup(t, agent, "skills/demo/tool.sh", "script")
			path := filepath.Join(t.TempDir(), name)
			if code, _, err := runCLI("export", path); code != 0 {
				t.Fatal(err)
			}
			t.Setenv("PI_CODING_AGENT_DIR", target)
			putSetup(t, target, "auth.json", "secret")
			putSetup(t, target, "AGENTS.md", "old")
			putSetup(t, target, "skills/demo/extra", "local")
			code, preview, err := runCLI("import", path)
			if code == 0 || !strings.Contains(preview, "replace AGENTS.md") || !strings.Contains(preview, "add skills/demo/tool.sh") {
				t.Fatalf("preview: %d %q %s", code, preview, err)
			}
			checkSetup(t, target, "AGENTS.md", "old")
			if _, err := os.Stat(filepath.Join(target, "skills/demo/tool.sh")); !os.IsNotExist(err) {
				t.Fatal("imported without confirmation")
			}
			code, out, err := runCLIWithInput("yes\n", "import", path)
			if code != 0 {
				t.Fatal(out, err)
			}
			checkSetup(t, target, "AGENTS.md", "new")
			checkSetup(t, target, "auth.json", "secret")
			checkSetup(t, target, "skills/demo/extra", "local")
			checkSetup(t, target, "skills/demo/tool.sh", "script")
			if info, err := os.Stat(filepath.Join(target, "skills/demo/tool.sh")); err != nil || info.Mode()&0100 == 0 {
				t.Fatal("lost executable bit")
			}
			backups, _ := filepath.Glob(filepath.Join(target, ".gripi-backup-*"))
			if len(backups) != 1 || !strings.Contains(out, backups[0]) {
				t.Fatalf("missing backup: %s", out)
			}
			checkSetup(t, backups[0], "AGENTS.md", "old")
			if code, _, err := runCLI("import", path); code != 0 {
				t.Fatal(err)
			}
		})
	}
}

func TestImportRejectsUnsafeArchivesBeforeWriting(t *testing.T) {
	for _, name := range []string{"agent/skills/../../outside", "agent/auth.json", "agent/skills/.env", "agent/settings.json/child", "agent/AGENTS.md", "agent/skills/link", "agent/skills/a\u001b[2J", "agent/skills/a\x00b", "agent/skills/collision/file"} {
		t.Run(name, func(t *testing.T) {
			agent := setupHome(t)
			path := filepath.Join(t.TempDir(), "bad.zip")
			file, err := os.Create(path)
			if err != nil {
				t.Fatal(err)
			}
			z := zip.NewWriter(file)
			for _, n := range []string{"agent/AGENTS.md", "agent/skills/collision", name} {
				h := zip.FileHeader{Name: n}
				if strings.HasSuffix(n, "/link") {
					h.SetMode(os.ModeSymlink | 0777)
				}
				w, err := z.CreateHeader(&h)
				if err != nil {
					t.Fatal(err)
				}
				io.WriteString(w, "test")
			}
			if err := z.Close(); err != nil {
				t.Fatal(err)
			}
			file.Close()
			if code, _, _ := runCLIWithInput("yes\n", "import", path); code == 0 {
				t.Fatal("accepted unsafe ZIP")
			}
			if _, err := os.Stat(agent); !os.IsNotExist(err) {
				t.Fatal("wrote to Pi")
			}
		})
	}
}

func TestLinkSetupFromPersistentCheckout(t *testing.T) {
	agent, dir := setupHome(t), t.TempDir()
	putSetup(t, agent, "AGENTS.md", "original")
	putSetup(t, agent, "skills/demo/SKILL.md", "old")
	putSetup(t, agent, "auth.json", "local")
	if code, _, err := runCLI("export", dir); code != 0 {
		t.Fatal(err)
	}
	if code, _, _ := runCLI("import", "--link", dir); code == 0 {
		t.Fatal("linked without confirmation")
	}
	if code, _, err := runCLIWithInput("yes\n", "import", "--link", dir); code != 0 {
		t.Fatal(err)
	}
	putSetup(t, dir, "agent/skills/new/SKILL.md", "new")
	checkSetup(t, agent, "skills/new/SKILL.md", "new")
	putSetup(t, agent, "AGENTS.md", "updated")
	checkSetup(t, dir, "agent/AGENTS.md", "updated")
	checkSetup(t, agent, "auth.json", "local")
	if code, _, err := runCLI("import", "--link", dir); code != 0 {
		t.Fatal(err)
	}
	if code, _, _ := runCLI("export", dir); code == 0 {
		t.Fatal("refreshed active links")
	}
	backups, _ := filepath.Glob(filepath.Join(agent, ".gripi-backup-*"))
	if len(backups) != 1 {
		t.Fatal("expected backup")
	}
	checkSetup(t, backups[0], "AGENTS.md", "original")
	checkSetup(t, backups[0], "skills/demo/SKILL.md", "old")
}

func TestLinkRefusesArchivesAndLocalOnlySkills(t *testing.T) {
	agent, dir := setupHome(t), t.TempDir()
	putSetup(t, agent, "skills/local/SKILL.md", "local")
	putSetup(t, dir, "agent/skills/new/SKILL.md", "new")
	path := filepath.Join(t.TempDir(), "pi.zip")
	if code, _, err := runCLI("export", path); code != 0 {
		t.Fatal(err)
	}
	for _, source := range []string{path, dir} {
		if code, _, _ := runCLIWithInput("yes\n", "import", "--link", source); code == 0 {
			t.Fatalf("allowed %s", source)
		}
	}
	checkSetup(t, agent, "skills/local/SKILL.md", "local")
}

func TestImportDoesNotWriteThroughLinkedResources(t *testing.T) {
	agent, dir, other := setupHome(t), t.TempDir(), t.TempDir()
	putSetup(t, dir, "agent/skills/demo/SKILL.md", "new")
	putSetup(t, dir, "agent/AGENTS.md", "new")
	putSetup(t, agent, "AGENTS.md", "old")
	putSetup(t, other, "SKILL.md", "local")
	if err := os.Mkdir(filepath.Join(agent, "skills"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, filepath.Join(agent, "skills/demo")); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := runCLIWithInput("yes\n", "import", dir); code == 0 {
		t.Fatal("wrote through symlink")
	}
	checkSetup(t, other, "SKILL.md", "local")
	checkSetup(t, agent, "AGENTS.md", "old")
}

func TestExportRefusesLinksToTheAgentDirectory(t *testing.T) {
	agent := setupHome(t)
	putSetup(t, agent, "AGENTS.md", "user")
	putSetup(t, agent, "sessions/example.jsonl", "private")
	if err := os.Symlink(agent, filepath.Join(agent, "skills")); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := runCLI("export", filepath.Join(t.TempDir(), "pi.zip")); code == 0 {
		t.Fatal("exported agent directory as skills")
	}
}

func TestExportPortablePiSetup(t *testing.T) {
	agent, repo := setupHome(t), t.TempDir()
	for _, name := range []string{"auth.json", "mcp-auth.json", "trust.json", "sessions/x", "models.json", "mcp.json", "npm/a", "settings.json.bak", "extensions/.env", "extensions/node_modules/a", "extensions/.git/config"} {
		putSetup(t, agent, name, "private")
	}
	putSetup(t, agent, "AGENTS.md", "instructions")
	if err := os.Symlink("AGENTS.md", filepath.Join(agent, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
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
	code, summary, errors := runCLI("export", archive)
	if code != 0 || errors != "" || !strings.Contains(summary, "skills/loop") || !strings.Contains(summary, "models.json") {
		t.Fatalf("export = %d, %s %s", code, summary, errors)
	}
	z, err := zip.OpenReader(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	want := map[string]string{"agent/AGENTS.md": "instructions", "agent/CLAUDE.md": "instructions", "agent/settings.json": "{}", "agent/skills/demo/tool.sh": "echo test", "README.md": "gripi import", ".gitignore": "auth.json"}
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
