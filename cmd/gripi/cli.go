package main

import (
	"fmt"
	"io"
)

const (
	exitFailure = 1
	exitUsage   = 2
	exitTimeout = 3
)

const overview = `Gripi serves Pi coding-agent sessions in the browser. This command starts the
gateway and lets scripts and agents work with its sessions.

Usage:
  gripi <command> [arguments]

Session commands (need a running gateway on this machine):
  list      List sessions with their state
  search    Find sessions whose conversation holds a text
  new       Start a session in a directory
  send      Send a message to a session
  wait      Wait until a session stops working
  show      Print the latest reply or the conversation of a session
  images    Write the images in a session to files
  stop      Stop what a session is working on
  open      Continue a session in Pi CLI
  takeover  Take back a session that Pi CLI used
  rename    Name a session
  pin       Pin a session in the browser's sidebar
  unpin     Unpin a session
  link      Show a session under another in the sidebar
  delete    Delete a session
  claim     Make a session that has no owner yours
  sudo      Run a command as root once the user agrees in Gripi
  pc        Use the SSH keys of, or run commands on, the desktop app's computer

Pi setup on this computer (no gateway needed):
  export    Save a portable copy of Pi's setup
  import    Preview and restore a Pi setup

Gateway commands:
  serve     Start the gateway
  update    Update the running gateway or check for a new version
  password  Create the admin password if it is missing
  name      Ask for this gateway's name if it is missing
  check     Check that this build works with this machine's Pi
  worker    Manage computers that run sessions over SSH, and move sessions there and back

Run 'gripi help <command>' or 'gripi <command> --help' for details.
`

type command struct {
	name    string
	summary string
	// help follows the summary and starts with the usage section.
	help string
	run  func(arguments []string, stdin io.Reader, stdout, stderr io.Writer) int
}

var commands = []command{
	{name: "list", summary: "List sessions with their state", run: listSessions, help: listHelp},
	{name: "search", summary: "Find sessions whose conversation holds a text", run: searchSessions, help: searchHelp},
	{name: "new", summary: "Start a session in a directory", run: newSession, help: newHelp},
	{name: "send", summary: "Send a message to a session", run: sendMessage, help: sendHelp},
	{name: "wait", summary: "Wait until a session stops working", run: waitForSession, help: waitHelp},
	{name: "show", summary: "Print the latest reply or the conversation of a session", run: showConversation, help: showHelp},
	{name: "images", summary: "Write the images in a session to files", run: saveImages, help: imagesHelp},
	{name: "stop", summary: "Stop what a session is working on", run: stopSession, help: stopHelp},
	{name: "open", summary: "Continue a session in Pi CLI", run: openSession, help: openHelp},
	{name: "takeover", summary: "Take back a session that Pi CLI used", run: takeOverSession, help: takeoverHelp},
	{name: "rename", summary: "Name a session", run: renameSession, help: renameHelp},
	{name: "pin", summary: "Pin a session in the browser's sidebar", run: pinSession("pin", true), help: pinHelp},
	{name: "unpin", summary: "Unpin a session", run: pinSession("unpin", false), help: unpinHelp},
	{name: "link", summary: "Show a session under another in the sidebar", run: linkSession, help: linkHelp},
	{name: "delete", summary: "Delete a session", run: deleteSession, help: deleteHelp},
	{name: "claim", summary: "Make a session that has no owner yours", run: claimSession, help: claimHelp},
	{name: "sudo", summary: "Run a command as root once the user agrees in Gripi", run: runAsRoot, help: sudoHelp},
	{name: "pc", summary: "Use the SSH keys of, or run commands on, the desktop app's computer", run: runOnPC, help: pcHelp},
	{name: "export", summary: "Save a portable copy of Pi's setup", run: exportSetup, help: exportHelp},
	{name: "import", summary: "Preview and restore a Pi setup", run: importSetup, help: importHelp},
	{name: "serve", summary: "Start the gateway", run: withoutArguments("serve", serve), help: `Usage:
  gripi serve

Runs the web gateway until it is interrupted. Settings come from environment
variables and ~/.config/gripi/env; docs/configuration.md lists them. The
gateway listens on 127.0.0.1:4567 unless GRIPI_BIND_HOST or GRIPI_PORT say
otherwise.

An installed gateway is started with ~/.local/share/gripi/bin/start instead,
which also restarts it after an update.

Example:
  GRIPI_PORT=8080 gripi serve
`},
	{name: "update", summary: "Update the running gateway or check for a new version", run: updateGateway, help: updateHelp},
	{name: "password", summary: "Create the admin password if it is missing", run: withoutArguments("password", ensurePassword), help: `Usage:
  gripi password

Adds a random GRIPI_ADMIN_PASSWORD to ~/.config/gripi/env (or the file named
by GRIPI_ENV_PATH) and prints it. Does nothing when a password is already set.
`},
	{name: "name", summary: "Ask for this gateway's name if it is missing", run: withoutArguments("name", askInstanceName), help: `Usage:
  gripi name

Asks for a name that tells this gateway apart, such as on the apps that
browsers install from it, and adds it to ~/.config/gripi/env (or the file
named by GRIPI_ENV_PATH) as GRIPI_INSTANCE_NAME. Saves the machine's hostname
without an answer or a terminal. Does nothing when a name is already set.
`},
	// The update of every installed version runs the next version's "gripi check",
	// so the command must keep its name and keep working without arguments.
	{name: "check", summary: "Check that this build works with this machine's Pi", run: withoutArguments("check", checkPi), help: `Usage:
  gripi check

Starts the Pi that the gateway is configured to run, with this build's Pi
extension and an empty Pi configuration. Prints nothing when Pi offers the
extension's commands; otherwise fails with the reason. Reads the gateway's
settings but needs no running gateway.

The gateway runs this on a new version before it updates to it.
`},
	{name: "worker", summary: "Manage computers that run sessions over SSH, and move sessions there and back", run: manageWorkers, help: workerHelp},
}

func run(arguments []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(arguments) > 0 && arguments[0] == "help" {
		arguments = arguments[1:]
		if len(arguments) > 0 && !helpFlag(arguments[0]) {
			arguments = []string{arguments[0], "--help"}
		}
	}
	if len(arguments) == 0 || helpFlag(arguments[0]) {
		fmt.Fprint(stdout, overview)
		return 0
	}
	name, rest := arguments[0], arguments[1:]
	for _, candidate := range commands {
		if candidate.name != name {
			continue
		}
		for _, argument := range rest {
			if argument == "--" {
				break
			}
			if helpFlag(argument) {
				fmt.Fprintf(stdout, "%s.\n\n%s", candidate.summary, candidate.help)
				return 0
			}
		}
		return candidate.run(rest, stdin, stdout, stderr)
	}
	fmt.Fprintf(stderr, "gripi: unknown command %q\nRun 'gripi help' for the list of commands.\n", name)
	return exitUsage
}

func helpFlag(argument string) bool {
	return argument == "-h" || argument == "-help" || argument == "--help"
}

func usageError(stderr io.Writer, name, message string) int {
	fmt.Fprintf(stderr, "gripi %s: %s\nRun 'gripi help %s' for usage.\n", name, message, name)
	return exitUsage
}

func withoutArguments(name string, action func() error) func([]string, io.Reader, io.Writer, io.Writer) int {
	return func(arguments []string, _ io.Reader, _, stderr io.Writer) int {
		if len(arguments) > 0 {
			return usageError(stderr, name, "takes no arguments")
		}
		if err := action(); err != nil {
			fmt.Fprintf(stderr, "gripi %s: %v\n", name, err)
			return exitFailure
		}
		return 0
	}
}
