package main

import (
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/melounvitek/gripi/internal/update"
)

const updateHelp = `Usage:
  gripi update [--check]

Asks the running gateway on this machine to install the latest origin/master,
just like the sidebar. With --check, reports availability or the state of an
update without starting one. In multi-user mode, set GRIPI_USER_TOKEN.

If Pi is busy, the update stays queued and the command returns immediately.
Run 'gripi update --check' later to see the result. Otherwise the command
waits for installation, not for the gateway to come back. Only bin/start or
'mise run start' starts it again automatically.
`

type updateStatus struct {
	State, Reason, Message, CurrentSHA, TargetSHA string
	Failure                                       *update.StepFailure
}

func updateGateway(arguments []string, _ io.Reader, stdout, stderr io.Writer) int {
	check := len(arguments) == 1 && arguments[0] == "--check"
	if len(arguments) != 0 && !check {
		return usageError(stderr, "update", "takes only the optional --check flag")
	}
	client, err := newGatewayClient()
	if err != nil {
		return failure(stderr, "update", err)
	}
	route := "/gateway-update"
	if check {
		route += "/check"
	}
	var status updateStatus
	if err := client.post(route, nil, &status); err != nil {
		return failure(stderr, "update", err)
	}
	// Never poll a queued update: the session running this command may be the one blocking it.
	if !check && status.State == "updating" {
		fmt.Fprintln(stderr, "Updating Gripi…")
		for status.State == "updating" {
			time.Sleep(250 * time.Millisecond)
			status = updateStatus{}
			if err := client.get("/gateway-update", &status); err != nil {
				return failure(stderr, "update", fmt.Errorf("could not confirm installation: %w", err))
			}
		}
	}
	switch status.State {
	case "up_to_date":
		fmt.Fprintf(stdout, "Gripi is up to date (%s).\n", status.CurrentSHA)
	case "available":
		fmt.Fprintf(stdout, "%s (%s → %s). Run 'gripi update' to install.\n", status.Message, status.CurrentSHA, status.TargetSHA)
	case "waiting":
		if status.Reason == "restart" {
			fmt.Fprintf(stdout, "Installed %s. Restart queued. %s\n", status.TargetSHA, status.Message)
		} else {
			fmt.Fprintln(stdout, "Update queued.", status.Message)
		}
	case "updating":
		fmt.Fprintln(stdout, "Update in progress.")
	case "restarting":
		fmt.Fprintf(stdout, "Installed %s. Gateway is restarting.\n", status.TargetSHA)
	case "unknown":
		return failure(stderr, "update", errors.New("update status not available yet; try 'gripi update --check' again"))
	default:
		if status.Message == "" {
			status.Message = fmt.Sprintf("unexpected update state %q", status.State)
		}
		if status.Reason == "restart" {
			status.Message = fmt.Sprintf("Installed %s, but gateway restart failed: %s", status.TargetSHA, status.Message)
		}
		if step := status.Failure; step != nil {
			if step.TimedOut {
				status.Message += "\n" + step.Step + " timed out"
			}
			status.Message += "\n" + step.Output
		}
		return failure(stderr, "update", errors.New(status.Message))
	}
	return 0
}
