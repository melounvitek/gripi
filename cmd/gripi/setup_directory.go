package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Resolve the existing part too when the destination hasn't been created yet.
func resolvedPath(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	var suffix string
	for {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			root, err := filepath.EvalSymlinks(path)
			return filepath.Join(root, suffix), err
		}
		suffix = filepath.Join(filepath.Base(path), suffix)
		path = filepath.Dir(path)
	}
}

func overlaps(a, b string) bool {
	return strings.HasPrefix(a+"/", b+"/") || strings.HasPrefix(b+"/", a+"/") || a == "/" || b == "/"
}

// Keep the marker inside the directory it describes, so a refresh replaces
// both together. A checkout without the marker is never a refresh target.
func (s piSetup) digest() string {
	h := sha256.New()
	for _, f := range s.files {
		fmt.Fprintf(h, "%q %o %x\n", f.name, f.mode, sha256.Sum256(f.data))
	}
	return fmt.Sprintf("%x\n", h.Sum(nil))
}

func (s piSetup) writeDirectory(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	agent := filepath.Join(dir, "agent")
	info, err := os.Lstat(agent)
	refresh := err == nil
	if refresh {
		marker := filepath.Join(agent, ".gripi-export")
		if !info.IsDir() {
			return fmt.Errorf("%s is not an export directory", agent)
		}
		if m, err := os.Lstat(marker); err != nil || !m.Mode().IsRegular() || m.Size() != 65 {
			return fmt.Errorf("%s is not a Gripi export; choose a fresh directory", agent)
		}
		previous, err := os.ReadFile(marker)
		if err != nil {
			return err
		}
		var skipped strings.Builder
		old, err := readSetup(agent, false, &skipped)
		if err != nil || skipped.Len() != 0 || old.digest() != string(previous) {
			return fmt.Errorf("%s changed outside Gripi; move agent/ aside to export a fresh copy", agent)
		}
		if s.digest() == string(previous) {
			return nil
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	stage, err := os.MkdirTemp(dir, ".gripi-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	for _, f := range s.files {
		path := filepath.Join(stage, f.name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		if err := os.WriteFile(path, f.data, f.mode); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(stage, ".gripi-export"), []byte(s.digest()), 0600); err != nil {
		return err
	}
	for name, text := range map[string]string{"README.md": setupReadme, ".gitignore": setupIgnore} {
		path := filepath.Join(dir, name)
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			if err := os.WriteFile(path, []byte(text), 0600); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
	}
	if !refresh {
		return os.Rename(stage, agent)
	}
	previous := stage + "-previous"
	if err := os.Rename(agent, previous); err != nil {
		return err
	}
	if err := os.Rename(stage, agent); err != nil {
		if restore := os.Rename(previous, agent); restore != nil {
			return fmt.Errorf("%w; previous export kept at %s", err, previous)
		}
		return err
	}
	return os.RemoveAll(previous)
}
