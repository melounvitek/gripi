package sessions

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/melounvitek/gripi/internal/agent"
)

// ProjectCWDs preserves existing projects on first startup. Later discoveries
// stay out of the project list until Gripi explicitly remembers their directory.
func (state *GatewayState) ProjectCWDs(existing []*agent.Session) (map[string]bool, error) {
	state.mu.Lock()
	defer state.mu.Unlock()

	var projects map[string]bool
	err := readJSON(state.projectsPath, &projects)
	if errors.Is(err, os.ErrNotExist) {
		projects = make(map[string]bool)
		for _, session := range existing {
			if !projects[session.CWD] && !linkedWorktree(session.CWD) {
				projects[session.CWD] = true
			}
		}
		if err := writeJSON(state.projectsPath, projects); err != nil {
			return nil, fmt.Errorf("initialize projects: %w", err)
		}
	} else if err != nil {
		return nil, fmt.Errorf("read projects: %w", err)
	}
	return projects, nil
}

func (state *GatewayState) RememberProject(cwd string) (func() error, error) {
	if linkedWorktree(cwd) {
		return nil, nil
	}
	state.mu.Lock()
	defer state.mu.Unlock()

	projects := make(map[string]bool)
	if err := readJSONIfExists(state.projectsPath, &projects); err != nil {
		return nil, fmt.Errorf("read projects: %w", err)
	}
	if projects[cwd] {
		state.projectChanges[cwd]++
		return nil, nil
	}
	if projects == nil {
		projects = make(map[string]bool)
	}
	projects[cwd] = true
	if err := writeJSON(state.projectsPath, projects); err != nil {
		return nil, fmt.Errorf("remember project: %w", err)
	}
	state.projectChanges[cwd]++
	revision := state.projectChanges[cwd]
	return func() error {
		state.mu.Lock()
		defer state.mu.Unlock()
		// A later gateway action may have also adopted this directory.
		if state.projectChanges[cwd] != revision {
			return nil
		}
		var current map[string]bool
		if err := readJSON(state.projectsPath, &current); err != nil {
			return fmt.Errorf("read projects for rollback: %w", err)
		}
		delete(current, cwd)
		if err := writeJSON(state.projectsPath, current); err != nil {
			return fmt.Errorf("roll back project: %w", err)
		}
		state.projectChanges[cwd]++
		return nil
	}, nil
}

// RememberWorktreeProjects notes the project of each session's folder that is a linked worktree, and forgets it for a
// folder that no longer is one, so that its sessions can offer to continue there once the worktree is deleted. Each
// folder is checked once while the gateway runs.
func (state *GatewayState) RememberWorktreeProjects(sessions []*agent.Session) error {
	state.mu.Lock()
	var folders []string
	for _, session := range sessions {
		if !session.FolderMissing && !state.checkedWorktrees[session.CWD] {
			state.checkedWorktrees[session.CWD] = true
			folders = append(folders, session.CWD)
		}
	}
	state.mu.Unlock()
	if len(folders) == 0 {
		return nil
	}
	found := make(map[string]string, len(folders))
	for _, folder := range folders {
		project := worktreeProject(folder)
		// A worktree deleted since the listing keeps what was noted for it.
		if _, err := os.Stat(folder); project == "" && err != nil {
			continue
		}
		found[folder] = project
	}

	state.mu.Lock()
	defer state.mu.Unlock()
	projects := make(map[string]string)
	if err := readJSONIfExists(state.worktreesPath, &projects); err != nil {
		return fmt.Errorf("read worktrees: %w", err)
	}
	if projects == nil {
		projects = make(map[string]string)
	}
	changed := false
	for folder, project := range found {
		if projects[folder] == project {
			continue
		}
		changed = true
		if project == "" {
			delete(projects, folder)
		} else {
			projects[folder] = project
		}
	}
	if !changed {
		return nil
	}
	if err := writeJSON(state.worktreesPath, projects); err != nil {
		return fmt.Errorf("remember worktrees: %w", err)
	}
	return nil
}

// WorktreeProjects returns the remembered projects of the given worktrees while the projects' folders exist.
func (state *GatewayState) WorktreeProjects(cwds []string) (map[string]string, error) {
	if len(cwds) == 0 {
		return nil, nil
	}
	var projects map[string]string
	state.mu.Lock()
	err := readJSONIfExists(state.worktreesPath, &projects)
	state.mu.Unlock()
	if err != nil {
		return nil, fmt.Errorf("read worktrees: %w", err)
	}
	available := make(map[string]string)
	for _, cwd := range cwds {
		project := projects[cwd]
		if project == "" {
			continue
		}
		if info, err := os.Stat(project); err == nil && info.IsDir() {
			available[cwd] = project
		}
	}
	return available, nil
}

// linkedWorktree reports whether dir is in a Git worktree other than its
// repository's main checkout. Such folders usually go once their branch is
// done, so they stay out of the project list.
func linkedWorktree(dir string) bool {
	output, err := exec.Command("git", "-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").Output()
	if err != nil {
		return false
	}
	gitDir, commonDir, _ := strings.Cut(strings.TrimSpace(string(output)), "\n")
	return gitDir != commonDir
}

// worktreeProject is the main checkout of the repository that dir is a linked worktree of: the folder that holds its
// .git folder, unless the repository is bare.
func worktreeProject(dir string) string {
	output, err := exec.Command("git", "-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").Output()
	if err != nil {
		return ""
	}
	gitDir, commonDir, _ := strings.Cut(strings.TrimSpace(string(output)), "\n")
	if gitDir == commonDir || filepath.Base(commonDir) != ".git" {
		return ""
	}
	output, err = exec.Command("git", "--git-dir", commonDir, "rev-parse", "--is-bare-repository").Output()
	if err != nil || strings.TrimSpace(string(output)) != "false" {
		return ""
	}
	return filepath.Dir(commonDir)
}
