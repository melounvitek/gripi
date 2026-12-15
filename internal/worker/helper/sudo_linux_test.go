package helper_test

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/worker/helper"
)

// fakeSudo stands in for sudo, which needs a password and root. Named sudo, it is a parent that gripi's askpass
// program accepts. It asks askpass for the password as often as ASKS says, such as again, as sudo does after a wrong
// one, and records a hash of each answer in askpass next to itself. Then it runs the command as this user, who can
// enter the namespaces of its own views only through their user namespace, which root doesn't need. Like classic sudo
// 1.9.5p2 to 1.9.12, it passes SIGTERM on to the command, but drops one from its own process group, such as from its
// parent, gripi.
const fakeSudo = `#!/bin/sh
if [ "$*" = "-A -k -p gripi -v" ]; then
	"$SUDO_ASKPASS" "[sudo: gripi] Password: " | sha256sum | cut -d ' ' -f 1
	exit 0
fi
[ "$1 $2 $3 $4 $5" = "-A -k -p gripi --" ] || { echo "fake sudo: unexpected arguments $*" >&2; exit 99; }
shift 5
for call in ASKS; do
	"$SUDO_ASKPASS" "[sudo: gripi] Password: " | sha256sum | cut -d ' ' -f 1 >> "${0%/*}/askpass"
done
[ "$1" = nsenter ] && shift && set -- nsenter --user --preserve-credentials "$@"
trap '[ $(ps -o pgid= -p $PPID) = $(ps -o pgid= -p $$) ] || kill -TERM $command' TERM
"$@" &
command=$!
# wait returns early when the trap runs.
wait $command
status=$?
while kill -0 $command 2>/dev/null; do
	wait $command
	status=$?
done
exit $status
`

// sudoRun is `gripi worker sudo` as main runs it, under the user's systemd, for a command that the helper prepared.
func (rig *moveHelper) sudoRun(sudo string, offer helper.Message, token string) (command *exec.Cmd, input *os.File, stdout *bufio.Reader, stderr *bytes.Buffer) {
	rig.t.Helper()
	command = exec.Command("systemd-run", "--user", "--pipe", "--quiet", "--collect", buildGripi(rig.t), "worker", "sudo", "--runtime-dir", rig.runtimeDir)
	reader, input, err := os.Pipe()
	if err != nil {
		rig.t.Fatal(err)
	}
	defer reader.Close()
	command.Stdin, stderr = reader, &bytes.Buffer{}
	command.Stderr = stderr
	output, err := command.StdoutPipe()
	if err != nil {
		rig.t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		rig.t.Fatal(err)
	}
	rig.t.Cleanup(func() { input.Close(); command.Wait() })
	if err := json.NewEncoder(input).Encode(helper.SudoRun{Sudo: sudo, Token: token, Cgroup: offer.Path, Args: offer.Args}); err != nil {
		rig.t.Fatal(err)
	}
	return command, input, bufio.NewReader(output), stderr
}

// offerSudo has the helper prepare a command of a session to run with sudo.
func (rig *moveHelper) offerSudo(session, cwd string, argv ...string) helper.Message {
	rig.t.Helper()
	return rig.request(map[string]any{"type": "sudo.offer", "session": session, "cwd": cwd, "args": argv})
}

func TestSudoRunsTheCommandInTheSessionsViewAndCgroupWithThePasswordFromMain(t *testing.T) {
	rig := startMoveHelper(t, helper.DefaultLease)
	private := rig.privateRoot()
	shadow, repository := rig.shadow(private, "main's\n")
	rig.move("m1", private, shadow, repository)
	pi := rig.session("s1", "m1", repository)
	pi("mkdir sub")
	sudo, quiet := filepath.Join(t.TempDir(), "sudo"), filepath.Join(t.TempDir(), "sudo")
	if err := os.WriteFile(sudo, []byte(strings.Replace(fakeSudo, "ASKS", "1 2", 1)), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(quiet, []byte(strings.Replace(fakeSudo, "ASKS", "", 1)), 0700); err != nil {
		t.Fatal(err)
	}

	if refused := rig.offerSudo("s9", repository, "true"); refused.OK || !strings.Contains(refused.Error, "Pi") {
		t.Fatalf("sudo.offer for a session that doesn't run = %+v", refused)
	}
	offer := rig.offerSudo("s1", filepath.Join(repository, "sub"), "sh", "-c", "pwd; cat ../README; cat /proc/self/cgroup; echo err >&2; exit 3")
	if !offer.OK {
		t.Fatalf("sudo.offer = %+v", offer)
	}
	command, _, output, stderr := rig.sudoRun(sudo, offer, "t1")
	// Each time that sudo asks, the helper asks main for the password, which may ask the user again.
	for _, password := range []string{"secret", ""} {
		for asked := rig.next(); asked.Type != "sudo.askpass" || asked.Token != "t1"; asked = rig.next() {
		}
		if given := rig.request(map[string]any{"type": "sudo.password", "token": "t1", "password": password}); !given.OK {
			t.Fatalf("sudo.password = %+v", given)
		}
	}
	var stdout strings.Builder
	output.WriteTo(&stdout)
	command.Wait()
	lines := strings.Split(stdout.String(), "\n")
	if len(lines) != 4 || lines[0] != filepath.Join(repository, "sub") || lines[1] != "main's" || !strings.HasSuffix(lines[2], ".service/session-s1.m1") || !strings.HasSuffix(stderr.String(), "err\n") || command.ProcessState.ExitCode() != 3 {
		t.Fatalf("the command printed %q and %q, and exited with %d", stdout.String(), stderr, command.ProcessState.ExitCode())
	}
	// Main refused the second time, as when the user cancels.
	hash := func(text string) string {
		sum := sha256.Sum256([]byte(text))
		return hex.EncodeToString(sum[:])
	}
	if answers, _ := os.ReadFile(filepath.Join(filepath.Dir(sudo), "askpass")); !slices.Equal(strings.Fields(string(answers)), []string{hash("secret\n"), hash("")}) {
		t.Fatalf("askpass answered %q", answers)
	}

	validation := rig.offerSudo("s1", repository)
	if !validation.OK || validation.Path != offer.Path || len(validation.Args) != 0 {
		t.Fatalf("sudo.offer for validation = %+v", validation)
	}
	command, _, output, stderr = rig.sudoRun(sudo, validation, "validation")
	for asked := rig.next(); asked.Type != "sudo.askpass" || asked.Token != "validation"; asked = rig.next() {
	}
	if given := rig.request(map[string]any{"type": "sudo.password", "token": "validation", "password": "secret"}); !given.OK {
		t.Fatalf("sudo.password = %+v", given)
	}
	validated, _ := output.ReadString('\n')
	if err := command.Wait(); err != nil || validated != hash("secret\n")+"\n" {
		t.Fatalf("sudo -v = %q, %q, %v", validated, stderr, err)
	}

	// What the command leaves running keeps main waiting at most a few seconds, as on main.
	command, _, output, _ = rig.sudoRun(quiet, rig.offerSudo("s1", repository, "sh", "-c", "sleep 1000 & echo started"), "t4")
	ended := make(chan string, 1)
	go func() {
		var printed strings.Builder
		output.WriteTo(&printed)
		command.Wait()
		ended <- printed.String()
	}()
	select {
	case printed := <-ended:
		if printed != "started\n" || command.ProcessState.ExitCode() != 0 {
			t.Fatalf("the command printed %q and exited with %d", printed, command.ProcessState.ExitCode())
		}
	case <-time.After(20 * time.Second):
		t.Fatal("gripi worker sudo waits for what the command left running")
	}

	// The command stops when main stops waiting for it, and with the session.
	stopped := func(token string, stop func(input *os.File)) {
		t.Helper()
		_, input, output, _ := rig.sudoRun(quiet, rig.offerSudo("s1", repository, "sh", "-c", "echo $$; exec sleep 1000"), token)
		line, _ := output.ReadString('\n')
		pid, err := strconv.Atoi(strings.TrimSpace(line))
		if err != nil {
			t.Fatalf("the command printed %q", line)
		}
		stop(input)
		assertGone(t, 15*time.Second, pid)
	}
	stopped("t2", func(input *os.File) { input.Close() })
	stopped("t3", func(*os.File) {
		if response := rig.request(map[string]any{"type": "session.release", "session": "s1"}); !response.OK {
			t.Fatalf("session.release = %+v", response)
		}
	})
}
