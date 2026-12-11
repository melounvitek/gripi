package sessions

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/melounvitek/gripi/internal/agent"
)

func TestMain(m *testing.M) {
	// Run from a Git hook or git rebase --exec, Git's variables would point the tests' git commands at that
	// repository instead of their own.
	for _, variable := range os.Environ() {
		if name, _, _ := strings.Cut(variable, "="); strings.HasPrefix(name, "GIT_") {
			os.Unsetenv(name)
		}
	}
	os.Exit(m.Run())
}

func TestTheProjectOfADeletedWorktreeIsKnownWhileTheProjectExists(t *testing.T) {
	root := t.TempDir()
	project, worktree := filepath.Join(root, "project"), filepath.Join(root, "worktree")
	git(t, root, "init", "-q", project)
	git(t, project, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Start")
	git(t, project, "worktree", "add", "-q", worktree)
	// Neither a bare repository named .git nor a Git folder apart from its checkout tells where to continue.
	bare, bareWorktree := filepath.Join(root, "bare", ".git"), filepath.Join(root, "bare", "worktree")
	git(t, root, "clone", "-q", "--bare", project, bare)
	git(t, bare, "worktree", "add", "-q", bareWorktree)
	separate, separateWorktree := filepath.Join(root, "separate"), filepath.Join(root, "separate-worktree")
	git(t, root, "init", "-q", "--separate-git-dir", filepath.Join(root, "separate-git"), separate)
	git(t, separate, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Start")
	git(t, separate, "worktree", "add", "-q", separateWorktree)
	newState := func() *GatewayState {
		return NewGatewayState(filepath.Join(root, "state", "read.json"), filepath.Join(root, "state", "pins.json"), rootKeys(root))
	}
	if err := newState().RememberWorktreeProjects([]*agent.Session{{CWD: worktree}, {CWD: project}, {CWD: bareWorktree}, {CWD: separateWorktree}}); err != nil {
		t.Fatal(err)
	}

	git(t, project, "worktree", "remove", worktree)
	git(t, bare, "worktree", "remove", bareWorktree)
	git(t, separate, "worktree", "remove", separateWorktree)
	// A listing that saw the worktree just before it went must not forget its project.
	if err := newState().RememberWorktreeProjects([]*agent.Session{{CWD: worktree}}); err != nil {
		t.Fatal(err)
	}
	state := newState()
	for folder, want := range map[string]string{worktree: project, project: "", bareWorktree: "", separateWorktree: ""} {
		if got, err := state.WorktreeProject(folder); got != want || err != nil {
			t.Fatalf("project of %s = %q, %v; want %q", folder, got, err, want)
		}
	}

	// A folder made again at the worktree's path is no longer the project's worktree.
	if err := os.Mkdir(worktree, 0700); err != nil {
		t.Fatal(err)
	}
	if err := newState().RememberWorktreeProjects([]*agent.Session{{CWD: worktree}}); err != nil {
		t.Fatal(err)
	}
	if got, err := state.WorktreeProject(worktree); got != "" || err != nil {
		t.Fatalf("project of a plain folder at the worktree's path = %q, %v", got, err)
	}
}

func TestTheProjectOfADeletedWorktreeIsForgottenWithTheProject(t *testing.T) {
	root := t.TempDir()
	project, worktree := filepath.Join(root, "project"), filepath.Join(root, "worktree")
	git(t, root, "init", "-q", project)
	git(t, project, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Start")
	git(t, project, "worktree", "add", "-q", worktree)
	state := NewGatewayState(filepath.Join(root, "state", "read.json"), filepath.Join(root, "state", "pins.json"), rootKeys(root))
	if err := state.RememberWorktreeProjects([]*agent.Session{{CWD: worktree}}); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(project); err != nil {
		t.Fatal(err)
	}
	if got, err := state.WorktreeProject(worktree); got != "" || err != nil {
		t.Fatalf("project of the worktree once the project is gone = %q, %v", got, err)
	}
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	if output, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
}

func TestProjectsPreserveExistingDirectoriesWithoutImportingLaterCLISessions(t *testing.T) {
	for _, test := range []struct {
		name     string
		existing []*agent.Session
	}{
		{name: "empty gateway"},
		{name: "existing projects", existing: []*agent.Session{{CWD: "/existing"}, {CWD: "/existing"}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			newState := func() *GatewayState {
				return NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pins.json"), rootKeys(root))
			}
			existing := test.existing
			state := newState()
			projects, err := state.ProjectCWDs(existing)
			if err != nil || projects["/existing"] != (len(existing) > 0) {
				t.Fatalf("initial projects = %v, %v", projects, err)
			}
			all := append(append([]*agent.Session{}, existing...), &agent.Session{CWD: "/cli-only"})
			projects, err = newState().ProjectCWDs(all)
			if err != nil || projects["/cli-only"] {
				t.Fatalf("restart imported CLI project: %v, %v", projects, err)
			}
			if _, err := state.RememberProject("/gateway"); err != nil {
				t.Fatal(err)
			}
			if _, err := state.RememberProject("/cli-only"); err != nil {
				t.Fatal(err)
			}
			projects, err = newState().ProjectCWDs(all)
			want := map[string]bool{"/gateway": true, "/cli-only": true}
			if len(existing) > 0 {
				want["/existing"] = true
			}
			if err != nil || !reflect.DeepEqual(projects, want) {
				t.Fatalf("adopted projects after restart = %v, %v", projects, err)
			}
		})
	}
}

func TestProjectRollbackPreservesLaterGatewayAdoption(t *testing.T) {
	for _, laterAdoption := range []bool{false, true} {
		root := t.TempDir()
		state := NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pins.json"), rootKeys(root))
		rollback, err := state.RememberProject("/new")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := state.RememberProject("/other"); err != nil {
			t.Fatal(err)
		}
		if laterAdoption {
			if _, err := state.RememberProject("/new"); err != nil {
				t.Fatal(err)
			}
		}
		if err := rollback(); err != nil {
			t.Fatal(err)
		}
		projects, err := state.ProjectCWDs(nil)
		if err != nil || !projects["/other"] || projects["/new"] != laterAdoption {
			t.Fatalf("later adoption=%t: projects after rollback = %v, %v", laterAdoption, projects, err)
		}
	}
}

func TestProjectsDoNotReplaceMalformedStateWithDiscoveredDirectories(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "projects.json")
	malformed := []byte("{")
	if err := os.WriteFile(path, malformed, 0600); err != nil {
		t.Fatal(err)
	}
	state := NewGatewayState(filepath.Join(root, "read.json"), filepath.Join(root, "pins.json"), rootKeys(root))
	if _, err := state.ProjectCWDs([]*agent.Session{{CWD: "/cli-only"}}); err == nil {
		t.Fatal("malformed project state was ignored")
	}
	if _, err := state.RememberProject("/gateway"); err == nil {
		t.Fatal("malformed project state was overwritten")
	}
	assertFileContents(t, path, malformed)
}
