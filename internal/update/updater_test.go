package update

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type gitFixture struct{ root, origin, upstream, checkout string }

func TestUpdaterSupportIsRestrictedToDocumentedPlatforms(t *testing.T) {
	for platform, expected := range map[string]bool{"linux": true, "darwin": true, "windows": false, "freebsd": false} {
		if supported := supportsPlatform(platform); supported != expected {
			t.Fatalf("supportsPlatform(%q) = %v", platform, supported)
		}
	}
}

func TestUpdaterReportsUnsupportedPlatformsWithoutTouchingGit(t *testing.T) {
	updater := NewUpdater(t.TempDir())
	updater.Supported = false
	status := updater.Status(context.Background())
	if status.State != "blocked" || status.Reason != "platform" {
		t.Fatalf("status = %+v", status)
	}
}

func TestUpdaterReportsSafeFastForwardsAndBlocksDirtyCheckouts(t *testing.T) {
	fixture := newGitFixture(t)
	upstreamCommit(t, fixture, "update.txt", "new\n", "Add update")
	updater := NewUpdater(fixture.checkout)
	status := updater.Status(context.Background())
	if status.State != "available" || status.BehindCount != 1 || !strings.Contains(status.Summary, "Add update") {
		t.Fatalf("status = %+v", status)
	}
	if err := os.WriteFile(filepath.Join(fixture.checkout, "dirty.txt"), []byte("dirty"), 0644); err != nil {
		t.Fatal(err)
	}
	status = updater.Status(context.Background())
	if status.State != "blocked" || status.Reason != "dirty" {
		t.Fatalf("dirty status = %+v", status)
	}
}

func TestDesktopAppIsOutdatedWhenOriginMasterChangedItsFiles(t *testing.T) {
	fixture := newGitFixture(t)
	initial := gitOutput(t, fixture.upstream, "rev-parse", "HEAD")
	app := upstreamCommit(t, fixture, "electron/main.js", "app\n", "Change the app")
	tests := upstreamCommit(t, fixture, "electron/main.test.js", "test\n", "Test the app")
	gateway := upstreamCommit(t, fixture, "app.txt", "gateway\n", "Change the gateway")
	gitRun(t, fixture.checkout, "fetch", "origin")
	gitRun(t, fixture.checkout, "config", "user.email", "gateway@example.test")
	gitRun(t, fixture.checkout, "config", "user.name", "Gateway Test")
	gitRun(t, fixture.checkout, "switch", "--quiet", "-c", "feature", "origin/master")
	if err := os.WriteFile(filepath.Join(fixture.checkout, "electron", "main.js"), []byte("feature\n"), 0644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, fixture.checkout, "commit", "--quiet", "-am", "Change the app on a branch")
	branch := gitOutput(t, fixture.checkout, "rev-parse", "HEAD")
	updater := NewUpdater(fixture.checkout)

	for commit, expected := range map[string]bool{
		initial: true,
		app:     false,
		tests:   false,
		gateway: false,
		branch:  false,
		// A commit that the checkout hasn't fetched may be newer than origin/master.
		strings.Repeat("a", 40): false,
		"--output=/tmp/gripi":   false,
	} {
		if outdated := updater.DesktopAppOutdated(context.Background(), commit); outdated != expected {
			t.Errorf("DesktopAppOutdated(%q) = %v", commit, outdated)
		}
	}
}

func TestDesktopAppIsOutdatedWhenInstallerChanges(t *testing.T) {
	for _, path := range []string{"bin/install", "bin/install-desktop"} {
		t.Run(path, func(t *testing.T) {
			fixture := newGitFixture(t)
			initial := gitOutput(t, fixture.upstream, "rev-parse", "HEAD")
			changed := upstreamCommit(t, fixture, path, "changed installer\n", "Change the installer")
			gitRun(t, fixture.checkout, "fetch", "origin")
			updater := NewUpdater(fixture.checkout)

			if !updater.DesktopAppOutdated(context.Background(), initial) {
				t.Errorf("DesktopAppOutdated(%q) = false after %s changed", initial, path)
			}
			if updater.DesktopAppOutdated(context.Background(), changed) {
				t.Errorf("DesktopAppOutdated(%q) = true at the installer commit", changed)
			}
		})
	}
}

func TestUpdaterValidatesIsolatedTargetBeforeFastForwardAndAtomicallyInstallsBinary(t *testing.T) {
	fixture := newGitFixture(t)
	old := installFixtureBinary(t, fixture.checkout, "old binary\n")
	target := upstreamCommit(t, fixture, "app.txt", "updated\n", "Add update")
	validated := ""
	updater := NewUpdater(fixture.checkout)
	updater.StageParent = fixture.root
	updater.Validate = func(_ context.Context, directory, binary string) *StepFailure {
		validated = directory
		live, _ := os.ReadFile(filepath.Join(fixture.checkout, "app.txt"))
		staged, _ := os.ReadFile(filepath.Join(directory, "app.txt"))
		if string(live) != "initial\n" || string(staged) != "updated\n" {
			return &StepFailure{Summary: "validation did not run before live checkout changed"}
		}
		return stageBinary(t, binary)
	}

	result := updater.Update(context.Background())

	if result.State != "updated" || validated == "" || validated == fixture.checkout {
		t.Fatalf("result = %+v, validated = %q", result, validated)
	}
	if got := gitOutput(t, fixture.checkout, "rev-parse", "HEAD"); got != target {
		t.Fatalf("HEAD = %s, target = %s", got, target)
	}
	if contents, _ := os.ReadFile(old); string(contents) != "new binary\n" {
		t.Fatalf("binary = %q", contents)
	}
	assertNoUpdateStages(t, fixture.root)
	assertNoPendingCutover(t, fixture.checkout)
}

// fakeBuildTools puts a mise on PATH whose build produces a gripi that records how it is run.
func fakeBuildTools(t *testing.T) (directory, calls string) {
	t.Helper()
	directory = t.TempDir()
	bin := filepath.Join(directory, "bin")
	if err := os.MkdirAll(bin, 0755); err != nil {
		t.Fatal(err)
	}
	calls = filepath.Join(directory, "calls")
	mise := `#!/bin/sh
printf '%smise %s\n' "${CGO_ENABLED:+CGO_ENABLED=$CGO_ENABLED }" "$*" >> "$VALIDATION_CALLS"
previous=''
for argument in "$@"; do
  if [ "$previous" = "-o" ]; then mkdir -p "$(dirname "$argument")"; cp "$FAKE_GRIPI" "$argument"; fi
  previous="$argument"
done
`
	gripi := `#!/bin/sh
printf 'gripi %s\n' "$*" >> "$VALIDATION_CALLS"
printf '%s' "$CHECK_OUTPUT" >&2
exit "${CHECK_STATUS:-0}"
`
	for path, script := range map[string]string{filepath.Join(bin, "mise"): mise, filepath.Join(directory, "fake-gripi"): gripi} {
		if err := os.WriteFile(path, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("CGO_ENABLED", "")
	t.Setenv("FAKE_GRIPI", filepath.Join(directory, "fake-gripi"))
	t.Setenv("VALIDATION_CALLS", calls)
	return directory, calls
}

func TestDefaultValidationBuildsTheTargetAndRunsItsCheck(t *testing.T) {
	directory, record := fakeBuildTools(t)
	target := filepath.Join(directory, "private", "gripi")

	if failure := validateCheckout(context.Background(), directory, target); failure != nil {
		t.Fatalf("failure = %+v", failure)
	}

	calls, _ := os.ReadFile(record)
	// Workers run the uploaded gateway binary, so it must be static.
	if expected := "mise install\nCGO_ENABLED=0 mise exec -- go build -o " + target + " ./cmd/gripi\ngripi check\n"; string(calls) != expected {
		t.Fatalf("calls = %q, want %q", calls, expected)
	}
}

func TestDefaultValidationReportsTheFailedCheck(t *testing.T) {
	directory, _ := fakeBuildTools(t)
	t.Setenv("CHECK_STATUS", "1")
	t.Setenv("CHECK_OUTPUT", "gripi check: Pi exited with status 1")
	target := filepath.Join(directory, "private", "gripi")

	failure := validateCheckout(context.Background(), directory, target)

	if failure == nil || failure.Step != "Check with Pi" || failure.ExitStatus != 1 || failure.Output != "$ "+target+" check\ngripi check: Pi exited with status 1" {
		t.Fatalf("failure = %+v", failure)
	}
}

func TestUpdaterWaitsWithoutChangingCheckoutWhenPiBecomesActiveDuringValidation(t *testing.T) {
	fixture := newGitFixture(t)
	installFixtureBinary(t, fixture.checkout, "old binary\n")
	old := gitOutput(t, fixture.checkout, "rev-parse", "HEAD")
	upstreamCommit(t, fixture, "app.txt", "updated\n", "Add update")
	updater := NewUpdater(fixture.checkout)
	updater.StageParent = fixture.root
	updater.Validate = func(_ context.Context, _ string, staged string) *StepFailure {
		return stageBinary(t, staged)
	}
	resumed := false
	updater.AdmitCutover = func() bool { return false }
	updater.ResumeCutover = func() { resumed = true }

	result := updater.Update(context.Background())

	if result.State != "waiting" || resumed {
		t.Fatalf("result = %+v, resumed = %v", result, resumed)
	}
	if got := gitOutput(t, fixture.checkout, "rev-parse", "HEAD"); got != old {
		t.Fatalf("HEAD = %s, want %s", got, old)
	}
	assertNoUpdateStages(t, fixture.root)
}

func TestUpdaterRefusesCutoverWhenLiveCheckoutChangesDuringValidation(t *testing.T) {
	fixture := newGitFixture(t)
	binary := installFixtureBinary(t, fixture.checkout, "old binary\n")
	upstreamCommit(t, fixture, "app.txt", "updated\n", "Add update")
	updater := NewUpdater(fixture.checkout)
	updater.StageParent = fixture.root
	updater.Validate = func(_ context.Context, _ string, staged string) *StepFailure {
		if err := os.WriteFile(filepath.Join(fixture.checkout, "app.txt"), []byte("local work\n"), 0644); err != nil {
			t.Fatal(err)
		}
		return stageBinary(t, staged)
	}

	result := updater.Update(context.Background())

	if result.State != "error" || !strings.Contains(result.Message, "changed during validation") {
		t.Fatalf("result = %+v", result)
	}
	if contents, _ := os.ReadFile(filepath.Join(fixture.checkout, "app.txt")); string(contents) != "local work\n" {
		t.Fatalf("local work was changed: %q", contents)
	}
	if contents, _ := os.ReadFile(binary); string(contents) != "old binary\n" {
		t.Fatalf("binary = %q", contents)
	}
}

func TestUpdaterReportsValidationFailureWithoutChangingLiveCheckoutOrBinary(t *testing.T) {
	bin := t.TempDir()
	script := `#!/bin/sh
if [ "$*" = "install" ]; then exit 0; fi
printf '%s' "$VALIDATION_STDOUT"
printf '%s' "$VALIDATION_STDERR" >&2
exit 1
`
	if err := os.WriteFile(filepath.Join(bin, "mise"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	for _, test := range []struct{ name, stdout, stderr string }{
		{"both streams", "Cannot find module jiti", "[test] ERROR task failed"},
		{"stdout only", "test assertion failed", ""},
		{"stderr only", "", "dependency installation failed"},
		{"no output", "", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("VALIDATION_STDOUT", test.stdout)
			t.Setenv("VALIDATION_STDERR", test.stderr)
			fixture := newGitFixture(t)
			binary := installFixtureBinary(t, fixture.checkout, "old binary\n")
			old := gitOutput(t, fixture.checkout, "rev-parse", "HEAD")
			upstreamCommit(t, fixture, "app.txt", "updated\n", "Break build")
			updater := NewUpdater(fixture.checkout)
			updater.StageParent = fixture.root

			result := updater.Update(context.Background())

			if result.State != "dependency_failed" || result.RolledBack {
				t.Fatalf("result = %+v", result)
			}
			failure := result.Failure
			if result.Message != "The new version did not build." || failure == nil || failure.Step != "Build" || failure.ExitStatus != 1 || failure.TimedOut {
				t.Fatalf("message = %q, failure = %+v", result.Message, failure)
			}
			for _, detail := range []string{"$ env CGO_ENABLED=0 mise exec -- go build -o ", test.stdout, test.stderr} {
				if !strings.Contains(failure.Output, detail) {
					t.Fatalf("output = %q; missing %q", failure.Output, detail)
				}
			}
			if got := gitOutput(t, fixture.checkout, "rev-parse", "HEAD"); got != old {
				t.Fatalf("HEAD = %s, want %s", got, old)
			}
			if contents, _ := os.ReadFile(binary); string(contents) != "old binary\n" {
				t.Fatalf("binary = %q", contents)
			}
			assertNoUpdateStages(t, fixture.root)
			assertNoPendingCutover(t, fixture.checkout)
		})
	}
}

func TestUpdaterRollsBackTrackedCheckoutAndPreservesBinaryAfterPostCheckoutFailure(t *testing.T) {
	fixture := newGitFixture(t)
	binary := installFixtureBinary(t, fixture.checkout, "old binary\n")
	old := gitOutput(t, fixture.checkout, "rev-parse", "HEAD")
	upstreamCommit(t, fixture, "app.txt", "updated\n", "Add update")
	updater := NewUpdater(fixture.checkout)
	updater.StageParent = fixture.root
	updater.Validate = func(_ context.Context, _ string, staged string) *StepFailure {
		return stageBinary(t, staged)
	}
	updater.Install = func(string, string) error { return errors.New("install failed") }
	resumed := false
	updater.AdmitCutover = func() bool { return true }
	updater.ResumeCutover = func() { resumed = true }

	result := updater.Update(context.Background())

	if result.State != "dependency_failed" || !result.RolledBack || !strings.Contains(result.Message, "install failed") || !resumed {
		t.Fatalf("result = %+v", result)
	}
	if got := gitOutput(t, fixture.checkout, "rev-parse", "HEAD"); got != old {
		t.Fatalf("rollback HEAD = %s, want %s", got, old)
	}
	if contents, _ := os.ReadFile(binary); string(contents) != "old binary\n" {
		t.Fatalf("binary = %q", contents)
	}
	assertNoUpdateStages(t, fixture.root)
	assertNoPendingCutover(t, fixture.checkout)
}

func TestUpdaterRejectsSymlinkedTmpAndBinaryDestinations(t *testing.T) {
	for _, target := range []string{"tmp", "binary"} {
		t.Run(target, func(t *testing.T) {
			root := t.TempDir()
			realDirectory := filepath.Join(root, "real")
			if err := os.Mkdir(realDirectory, 0700); err != nil {
				t.Fatal(err)
			}
			if target == "tmp" {
				if err := os.Symlink(realDirectory, filepath.Join(root, "tmp")); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.Mkdir(filepath.Join(root, "tmp"), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(realDirectory, "gripi"), filepath.Join(root, "tmp", "gripi")); err != nil {
					t.Fatal(err)
				}
			}
			if err := validateBinaryDestination(filepath.Join(root, "tmp", "gripi")); err == nil {
				t.Fatal("symlinked destination accepted")
			}
		})
	}
}

func TestCheckoutDiscoveryAnchorsInstalledBinaryAndRequiresVerifiedGitRootForFallback(t *testing.T) {
	fixture := newGitFixture(t)
	binary := installFixtureBinary(t, fixture.checkout, "binary")
	root, err := DiscoverCheckout(binary, t.TempDir(), false)
	if err != nil || root != fixture.checkout {
		t.Fatalf("installed root = %q, %v", root, err)
	}
	developmentExecutable := filepath.Join(t.TempDir(), "go-build", "gripi-dev")
	if err := os.MkdirAll(filepath.Dir(developmentExecutable), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(developmentExecutable, []byte("dev"), 0700); err != nil {
		t.Fatal(err)
	}
	if root, err := DiscoverCheckout(developmentExecutable, fixture.checkout, true); err != nil || root != fixture.checkout {
		t.Fatalf("development root = %q, %v", root, err)
	}
	if root, err := DiscoverCheckout(developmentExecutable, filepath.Join(fixture.checkout, "tmp"), true); err != nil || root != fixture.checkout {
		t.Fatalf("development subdirectory root = %q, %v", root, err)
	}
	if _, err := DiscoverCheckout(developmentExecutable, fixture.checkout, false); err == nil {
		t.Fatal("production development fallback accepted")
	}
	if _, err := DiscoverCheckout(developmentExecutable, t.TempDir(), true); err == nil {
		t.Fatal("non-Git development fallback accepted")
	}
	linked := filepath.Join(fixture.root, "linked-gripi")
	if err := os.Symlink(binary, linked); err != nil {
		t.Fatal(err)
	}
	if _, err := DiscoverCheckout(linked, fixture.checkout, true); err == nil {
		t.Fatal("symlinked executable accepted")
	}
}

func TestCheckoutLockSerializesCutoversAndReleasesAfterOwnerFinishes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "update.lock")
	unlock, err := acquireCheckoutLock(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	if secondUnlock, err := acquireCheckoutLock(ctx, path); !errors.Is(err, context.DeadlineExceeded) {
		if secondUnlock != nil {
			secondUnlock()
		}
		t.Fatalf("second lock error = %v", err)
	}
	cancel()
	unlock()
	unlock, err = acquireCheckoutLock(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	unlock()
}

func TestRunCommandBoundsOutputToTailAndReportsDeadline(t *testing.T) {
	result := runCommand(context.Background(), t.TempDir(), time.Second, "sh", "-c", "printf prefix; head -c 100000 /dev/zero | tr '\\0' x; printf tail >&2; exit 7")
	if len(result.stdout) > maxCommandOutputBytes || len(result.stderr) > maxCommandOutputBytes || !strings.HasSuffix(result.stderr, "tail") {
		t.Fatalf("output sizes = %d/%d, stderr suffix = %q", len(result.stdout), len(result.stderr), result.stderr[max(0, len(result.stderr)-20):])
	}
	started := time.Now()
	directory := t.TempDir()
	descendantEffect := filepath.Join(directory, "descendant-finished")
	timedOut := runCommand(context.Background(), directory, 20*time.Millisecond, "sh", "-c", "(sleep .3; touch \"$1\") & wait", "sh", descendantEffect)
	if timedOut.success || !timedOut.timedOut || !strings.Contains(commandError("step failed", timedOut), "timed out") {
		t.Fatalf("timeout result = %+v", timedOut)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("timed-out command returned after %s", elapsed)
	}
	time.Sleep(400 * time.Millisecond)
	if _, err := os.Stat(descendantEffect); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("timed-out command descendant survived: %v", err)
	}
}

// stageBinary stands in for a validation that built the new binary.
func stageBinary(t *testing.T, path string) *StepFailure {
	t.Helper()
	if err := os.WriteFile(path, []byte("new binary\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return nil
}

func installFixtureBinary(t *testing.T, checkout, contents string) string {
	t.Helper()
	tmp := filepath.Join(checkout, "tmp")
	if err := os.MkdirAll(tmp, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(tmp, "gripi")
	if err := os.WriteFile(path, []byte(contents), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertNoPendingCutover(t *testing.T, checkout string) {
	t.Helper()
	if _, err := os.Lstat(filepath.Join(checkout, "tmp", ".gripi-update-pending")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pending cutover remains: %v", err)
	}
}

func assertNoUpdateStages(t *testing.T, parent string) {
	t.Helper()
	stages, err := filepath.Glob(filepath.Join(parent, ".gripi-update-*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(stages) != 0 {
		t.Fatalf("stages remain: %v", stages)
	}
}

func newGitFixture(t *testing.T) gitFixture {
	t.Helper()
	root := t.TempDir()
	fixture := gitFixture{root: root, origin: filepath.Join(root, "origin.git"), upstream: filepath.Join(root, "upstream"), checkout: filepath.Join(root, "gateway;touch injected")}
	gitRun(t, root, "init", "--bare", "--initial-branch=master", fixture.origin)
	gitRun(t, root, "init", "--initial-branch=master", fixture.upstream)
	gitRun(t, fixture.upstream, "config", "user.email", "gateway@example.test")
	gitRun(t, fixture.upstream, "config", "user.name", "Gateway Test")
	os.WriteFile(filepath.Join(fixture.upstream, "app.txt"), []byte("initial\n"), 0644)
	os.WriteFile(filepath.Join(fixture.upstream, ".gitignore"), []byte("/tmp/\n"), 0644)
	gitRun(t, fixture.upstream, "add", "app.txt", ".gitignore")
	gitRun(t, fixture.upstream, "commit", "-m", "Initial version")
	gitRun(t, fixture.upstream, "remote", "add", "origin", fixture.origin)
	gitRun(t, fixture.upstream, "push", "-u", "origin", "master")
	gitRun(t, root, "clone", fixture.origin, fixture.checkout)
	return fixture
}
func upstreamCommit(t *testing.T, fixture gitFixture, path, contents, message string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(filepath.Join(fixture.upstream, path)), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fixture.upstream, path), []byte(contents), 0644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, fixture.upstream, "add", path)
	gitRun(t, fixture.upstream, "commit", "-m", message)
	gitRun(t, fixture.upstream, "push", "origin", "master")
	return gitOutput(t, fixture.upstream, "rev-parse", "HEAD")
}
func gitRun(t *testing.T, directory string, args ...string) {
	t.Helper()
	command := exec.Command("git", args...)
	command.Dir = directory
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
}
func gitOutput(t *testing.T, directory string, args ...string) string {
	t.Helper()
	command := exec.Command("git", args...)
	command.Dir = directory
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}
