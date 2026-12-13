package main

import (
	"archive/zip"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/melounvitek/gripi/internal/config"
)

const exportHelp = `Usage:
  gripi export <file.zip>

Save this computer's Pi settings, instructions, skills, prompts, themes and
extensions. No running gateway required. Review the files for secrets before
sharing them. Logins, models.json, mcp.json and sessions are not included.
`

const setupReadme = `# Pi setup

Review these files before sharing them or using them on another computer.
Settings and scripts can contain secrets. Extensions run code.

From this directory run ` + "`gripi import .`" + ` to preview and copy the setup.
Without Gripi, copy the files you want from agent/ to ~/.pi/agent/ after
backing up any existing files. Check paths, install local dependencies and
configure providers and logins separately. Restart Pi to load the changes.
`

const setupIgnore = `auth.json
mcp-auth.json
trust.json
models.json
mcp.json
.env*
sessions/
npm/
node_modules/
*.log
*.bak*
`

type setupFile struct {
	name string // relative to Pi's agent directory
	data []byte
	mode fs.FileMode
}

type piSetup struct {
	files []setupFile
	size  int64
}

// Only these Pi resources travel. In particular, new files in the agent
// directory don't become part of a backup by default.
func setupRoot(name string, dir bool) bool {
	switch name {
	case "settings.json", "keybindings.json", "AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "SYSTEM.md", "APPEND_SYSTEM.md":
		return !dir
	case "extensions", "skills", "prompts", "themes":
		return dir
	}
	return false
}

func skipResource(name string) bool {
	switch name {
	case ".git", "node_modules", "auth.json", "mcp-auth.json", "trust.json", "models.json", "mcp.json":
		return true
	}
	return strings.HasPrefix(name, ".env") || strings.HasSuffix(name, ".log") || strings.Contains(name, ".bak") || strings.HasSuffix(name, "~")
}

func (s *piSetup) add(name string, mode fs.FileMode, r io.Reader) error {
	// Bound the uncompressed size too, not just the size on disk.
	const limit = 64 << 20
	data, err := io.ReadAll(io.LimitReader(r, limit-s.size+1))
	if err != nil {
		return err
	}
	s.size += int64(len(data))
	if s.size > limit || len(s.files) >= 10000 {
		return fmt.Errorf("Pi setup exceeds 64 MiB or 10,000 files")
	}
	perm := fs.FileMode(0600)
	if mode&0111 != 0 {
		perm = 0700
	}
	s.files = append(s.files, setupFile{name, data, perm})
	return nil
}

// A user's dotfiles can supply entire resources via symlinks. Resolve only
// those roots, never links inside a skill or extension.
func readSetup(agent string, exporting bool, warnings io.Writer) (piSetup, error) {
	var setup piSetup
	entries, err := os.ReadDir(agent)
	if err != nil {
		return setup, err
	}
	for _, entry := range entries {
		name := entry.Name()
		if !setupRoot(name, true) && !setupRoot(name, false) {
			fmt.Fprintf(warnings, "Skipped %s\n", name)
			continue
		}
		root := filepath.Join(agent, name)
		if exporting {
			root, err = filepath.EvalSymlinks(root)
			if err != nil {
				return setup, err
			}
		}
		err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel := name + strings.TrimPrefix(path, root)
			if path == root && (!setupRoot(name, d.IsDir()) || d.Type()&os.ModeSymlink != 0) {
				return fmt.Errorf("unexpected file type for %s", root)
			}
			if skipResource(d.Name()) || (!d.IsDir() && !d.Type().IsRegular()) {
				fmt.Fprintf(warnings, "Skipped %s\n", rel)
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			file, err := os.Open(path)
			if err != nil {
				return err
			}
			defer file.Close()
			return setup.add(rel, info.Mode(), file)
		})
		if err != nil {
			return setup, err
		}
	}
	if len(setup.files) == 0 {
		return setup, fmt.Errorf("no portable Pi files in %s", agent)
	}
	return setup, nil
}

func localAgentDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Abs(config.PiAgentDir(home, os.Getenv("PI_CODING_AGENT_DIR")))
}

func exportSetup(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 1 || !strings.HasSuffix(args[0], ".zip") {
		return usageError(stderr, "export", "expected a ZIP path")
	}
	agent, err := localAgentDir()
	if err != nil {
		return failure(stderr, "export", err)
	}
	setup, err := readSetup(agent, true, stderr)
	if err == nil {
		err = setup.writeZip(args[0])
	}
	if err != nil {
		return failure(stderr, "export", err)
	}
	fmt.Fprintf(stdout, "Exported %d files to %s. Check for secrets before sharing.\n", len(setup.files), args[0])
	return 0
}

func (s piSetup) writeZip(path string) (err error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.Remove(path)
		}
	}()
	defer file.Close()
	z := zip.NewWriter(file)
	write := func(name string, mode fs.FileMode, data []byte) error {
		h := zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(mode)
		w, err := z.CreateHeader(&h)
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	}
	for _, f := range s.files {
		if err := write("agent/"+f.name, f.mode, f.data); err != nil {
			return err
		}
	}
	if err := write("README.md", 0600, []byte(setupReadme)); err != nil {
		return err
	}
	if err := write(".gitignore", 0600, []byte(setupIgnore)); err != nil {
		return err
	}
	if err := z.Close(); err != nil {
		return err
	}
	return file.Close()
}
