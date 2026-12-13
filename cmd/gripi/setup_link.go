package main

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// A link exposes the whole directory, including future files. Don't pretend
// that the filters and size limit for copying files can apply inside it.
func linkRoots(source string, warnings io.Writer) (piSetup, error) {
	var setup piSetup
	entries, err := os.ReadDir(source)
	if err != nil {
		return setup, err
	}
	for _, entry := range entries {
		if !setupRoot(entry.Name(), entry.IsDir()) || entry.Type()&os.ModeSymlink != 0 {
			if entry.Name() != ".gripi-export" {
				fmt.Fprintf(warnings, "Skipped %s\n", entry.Name())
			}
			continue
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return setup, fmt.Errorf("not a regular file: %s", entry.Name())
		}
		setup.files = append(setup.files, setupFile{name: entry.Name(), mode: entry.Type()})
	}
	if len(setup.files) == 0 {
		return setup, fmt.Errorf("no portable Pi files in %s", source)
	}
	return setup, nil
}

func planLink(agent, source string, f setupFile) (setupChange, error) {
	path, target := filepath.Join(agent, f.name), filepath.Join(source, f.name)
	change := setupChange{setupFile: f, action: "link", link: target}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return change, nil
	}
	if err != nil {
		return setupChange{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		if current, err := filepath.EvalSymlinks(path); err == nil && current == target {
			return setupChange{}, nil
		}
		return setupChange{}, fmt.Errorf("%s is already linked elsewhere", path)
	}
	// Don't hide local-only skills or replace an unrelated file type.
	err = filepath.WalkDir(path, func(local string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		other, err := os.Lstat(target + strings.TrimPrefix(local, path))
		if err != nil || d.Type() != other.Mode().Type() || (!d.IsDir() && !d.Type().IsRegular()) {
			return fmt.Errorf("linking %s would hide %s; reconcile the two folders first", path, local)
		}
		return nil
	})
	change.action = "back up and link"
	change.before = info
	return change, err
}
