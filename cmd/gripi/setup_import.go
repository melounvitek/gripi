package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const importHelp = `Usage:
  gripi import <file.zip|directory>
  gripi import --link <directory>

Preview changes to this computer's Pi configuration and type yes to apply.
Only import trusted setups: extensions run code. Copies merge individual
files, back up replacements and leave unrelated files alone. No running
gateway required. Restart Pi to load the changes.

With --link, use the directory's files and whole resource folders in place.
Future changes go both ways. Keep that directory available and don't refresh
it with gripi export. Move local-only files (e.g. .env or node_modules) aside
before linking. Keep secrets out of shared folders.
`

func importSetup(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	link := len(args) == 2 && args[0] == "--link"
	if link {
		args = args[1:]
		if strings.HasSuffix(args[0], ".zip") {
			return usageError(stderr, "import", "--link needs a persistent directory, not a ZIP")
		}
	}
	if len(args) != 1 || args[0] == "" || strings.HasPrefix(args[0], "-") {
		return usageError(stderr, "import", "expected a ZIP or directory path")
	}
	if err := restoreSetup(args[0], link, stdin, stdout, stderr); err != nil {
		return failure(stderr, "import", err)
	}
	return 0
}

func restoreSetup(path string, link bool, stdin io.Reader, stdout, stderr io.Writer) error {
	agent, err := localAgentDir()
	if err != nil {
		return err
	}
	var setup piSetup
	var source string
	if strings.HasSuffix(path, ".zip") {
		setup, err = readSetupZip(path)
	} else {
		source, err = resolvedPath(filepath.Join(path, "agent"))
		if err != nil {
			return err
		}
		if overlaps(source, agent) {
			return fmt.Errorf("%s overlaps Pi's files at %s", source, agent)
		}
		if link {
			setup, err = linkRoots(source, stderr)
		} else {
			setup, err = readSetup(source, false, stderr)
		}
	}
	if err != nil {
		return err
	}
	var changes []setupChange
	fmt.Fprintf(stdout, "Pi setup at %s:\n", agent)
	if link {
		fmt.Fprintf(stdout, "Link whole resources to %s. Future changes there will affect Pi.\n", source)
	}
	for _, f := range setup.files {
		var change setupChange
		if link {
			change, err = planLink(agent, source, f)
		} else {
			change, err = planCopy(agent, f)
		}
		if err != nil {
			return err
		}
		if change.action != "" {
			changes = append(changes, change)
			fmt.Fprintf(stdout, "  %s %s\n", change.action, f.name)
		}
	}
	if len(changes) == 0 {
		fmt.Fprintln(stdout, "Already up to date.")
		return nil
	}
	fmt.Fprint(stdout, "Only import a trusted setup. Extensions run code. Type yes to apply: ")
	answer, _ := bufio.NewReader(stdin).ReadString('\n')
	if strings.TrimSpace(answer) != "yes" {
		return fmt.Errorf("cancelled; no files changed")
	}
	return applySetup(agent, changes, stdout)
}

func readSetupZip(path string) (piSetup, error) {
	var setup piSetup
	z, err := zip.OpenReader(path)
	if err != nil {
		return setup, err
	}
	defer z.Close()
	seen := make(map[string]bool)
	for _, f := range z.File {
		if f.FileInfo().IsDir() || f.Name == "README.md" || f.Name == ".gitignore" || f.Name == "agent/.gripi-export" {
			continue
		}
		name, ok := strings.CutPrefix(f.Name, "agent/")
		root, _, nested := strings.Cut(name, "/")
		if !ok || !setupRoot(root, nested) || !f.Mode().IsRegular() || seen[name] {
			return setup, fmt.Errorf("unexpected ZIP entry %q", f.Name)
		}
		for part := range strings.SplitSeq(name, "/") {
			if skipResource(part) {
				return setup, fmt.Errorf("unexpected ZIP entry %q", f.Name)
			}
		}
		seen[name] = true
		r, err := f.Open()
		if err != nil {
			return setup, err
		}
		err = setup.add(name, f.Mode(), r)
		r.Close()
		if err != nil {
			return setup, err
		}
	}
	for name := range seen {
		for i, c := range name {
			if c == '/' && seen[name[:i]] {
				return setup, fmt.Errorf("ZIP uses %q as both a file and directory", name[:i])
			}
		}
	}
	if len(setup.files) == 0 {
		return setup, fmt.Errorf("no portable Pi files in %s", path)
	}
	return setup, nil
}

type setupChange struct {
	setupFile
	action string
	before fs.FileInfo
	link   string
}

// Check each component, not just the leaf: a linked skill may belong to a
// separate checkout. Copy mode never writes through it.
func setupDestination(agent, name string) (fs.FileInfo, error) {
	path := agent
	var info fs.FileInfo
	for part := range strings.SplitSeq(name, "/") {
		path = filepath.Join(path, part)
		var err error
		info, err = os.Lstat(path)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("refusing to write through link %s", path)
		}
	}
	return info, nil
}

func planCopy(agent string, f setupFile) (setupChange, error) {
	info, err := setupDestination(agent, f.name)
	if err != nil {
		return setupChange{}, err
	}
	if info == nil {
		return setupChange{setupFile: f, action: "add"}, nil
	}
	if !info.Mode().IsRegular() {
		return setupChange{}, fmt.Errorf("%s is not a regular file", f.name)
	}
	if info.Size() == int64(len(f.data)) && (info.Mode()&0111 != 0) == (f.mode&0111 != 0) {
		data, err := os.ReadFile(filepath.Join(agent, f.name))
		if err != nil {
			return setupChange{}, err
		}
		if bytes.Equal(data, f.data) {
			return setupChange{}, nil
		}
	}
	return setupChange{setupFile: f, action: "replace", before: info}, nil
}

func applySetup(agent string, changes []setupChange, stdout io.Writer) error {
	var backup string
	for _, change := range changes {
		path := filepath.Join(agent, change.name)
		info, err := setupDestination(agent, change.name)
		if err != nil {
			return err
		}
		if (info == nil) != (change.before == nil) || info != nil && !os.SameFile(info, change.before) {
			return fmt.Errorf("%s changed since preview", path)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		if info != nil {
			if backup == "" {
				backup, err = os.MkdirTemp(agent, ".gripi-backup-")
				if err != nil {
					return err
				}
				fmt.Fprintf(stdout, "Backups: %s\n", backup)
			}
			old := filepath.Join(backup, change.name)
			if err := os.MkdirAll(filepath.Dir(old), 0700); err != nil {
				return err
			}
			if err := os.Rename(path, old); err != nil {
				return err
			}
		}
		if change.link != "" {
			if err := os.Symlink(change.link, path); err != nil {
				return err
			}
			continue
		}
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, change.mode)
		if err != nil {
			return err
		}
		_, err = file.Write(change.data)
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	fmt.Fprintln(stdout, "Imported. Restart Pi to load the changes.")
	return nil
}
