package main

import (
	"flag"
	"io"
	"net/url"
	"strconv"
)

const pinHelp = `Usage:
  gripi pin <session> [--json]

Pins a session, which keeps it at the top of the browser's sidebar, then
prints the session. Pinning a pinned session changes nothing.

Arguments:
  session  Session ID, a unique prefix of it, or the session file path

Flags:
  --json  Print the session as a JSON object instead of a table

` + sessionFields + `
Example:
  gripi pin 01a107aa

Exit codes:
` + sessionExitCodes

const unpinHelp = `Usage:
  gripi unpin <session> [--json]

Returns a pinned session to its place among the others in the browser's
sidebar, then prints the session. Unpinning a session that is not pinned
changes nothing.

Arguments:
  session  Session ID, a unique prefix of it, or the session file path

Flags:
  --json  Print the session as a JSON object instead of a table

` + sessionFields + `
Example:
  gripi unpin 01a107aa

Exit codes:
` + sessionExitCodes

func pinSession(name string, pinned bool) func([]string, io.Reader, io.Writer, io.Writer) int {
	return func(arguments []string, _ io.Reader, stdout, stderr io.Writer) int {
		flags := flag.NewFlagSet(name, flag.ContinueOnError)
		asJSON := flags.Bool("json", false, "")
		positional, err := parseArguments(flags, arguments)
		if err != nil {
			return usageError(stderr, name, err.Error())
		}
		if len(positional) != 1 || positional[0] == "" {
			return usageError(stderr, name, "takes exactly one session")
		}
		client, session, err := connect(positional[0])
		if err != nil {
			return failure(stderr, name, err)
		}
		var answer struct {
			Pinned bool `json:"pinned"`
		}
		form := url.Values{"session": {session.Path}, "pinned": {strconv.FormatBool(pinned)}}
		if err := client.post("/sessions/pin", form, &answer); err != nil {
			return failure(stderr, name, err)
		}
		session.Pinned = answer.Pinned
		return printSession(stdout, stderr, name, session, *asJSON)
	}
}

const renameHelp = `Usage:
  gripi rename <session> <name> [--json]

Names a session, as /name does in Pi CLI and in the browser's composer, then
prints the session. The name replaces the first message as the session's
title in listings and in the browser's sidebar.

A session from 'gripi new' takes a name only once Pi has replied to its first
message. A session in state external or conflict cannot be renamed.

Arguments:
  session  Session ID, a unique prefix of it, or the session file path
  name     The new name; quote a name that has spaces

Flags:
  --json  Print the session as a JSON object instead of a table

` + sessionFields + `
Example:
  gripi rename 01a107aa "Release planning"

Exit codes:
` + sessionExitCodes

func renameSession(arguments []string, _ io.Reader, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("rename", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "")
	positional, err := parseArguments(flags, arguments)
	if err != nil {
		return usageError(stderr, "rename", err.Error())
	}
	if len(positional) != 2 || positional[0] == "" {
		return usageError(stderr, "rename", "takes a session and one name; quote a name that has spaces")
	}
	client, session, err := connect(positional[0])
	if err != nil {
		return failure(stderr, "rename", err)
	}
	var answer struct {
		Name string `json:"name"`
	}
	if err := client.post("/sessions/rename", url.Values{"session": {session.Path}, "name": {positional[1]}}, &answer); err != nil {
		return failure(stderr, "rename", err)
	}
	session.Name = answer.Name
	return printSession(stdout, stderr, "rename", session, *asJSON)
}

const linkHelp = `Usage:
  gripi link <session> <parent> [--json]

Links a session under a parent, as 'gripi new --parent' does for a
sub-session, then prints the session. The browser's sidebar shows the session
below its parent, folded with the others into one line that counts those
that run, have a reply you haven't read, or are done. A linked session
notifies and shows as unread only for the turns that its parent didn't start,
such as yours in the browser. Linking a linked session again moves it under
the new parent. A quick session can't be a parent.

Arguments:
  session  Session ID, a unique prefix of it, or the session file path
  parent   The session to show it under, named the same way

Flags:
  --json  Print the session as a JSON object instead of a table

` + sessionFields + `
Example:
  gripi link 7c3e91d0 "$PI_SESSION_FILE"

Exit codes:
` + sessionExitCodes

func linkSession(arguments []string, _ io.Reader, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("link", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "")
	positional, err := parseArguments(flags, arguments)
	if err != nil {
		return usageError(stderr, "link", err.Error())
	}
	if len(positional) != 2 || positional[0] == "" || positional[1] == "" {
		return usageError(stderr, "link", "takes a session and its parent")
	}
	client, session, err := connect(positional[0])
	if err != nil {
		return failure(stderr, "link", err)
	}
	parent, err := client.session(positional[1])
	if err != nil {
		return failure(stderr, "link", err)
	}
	var answer struct {
		Parent string `json:"parent"`
	}
	if err := client.post("/sessions/parent", url.Values{"session": {session.Path}, "parent": {parent.Path}}, &answer); err != nil {
		return failure(stderr, "link", err)
	}
	session.Parent = answer.Parent
	return printSession(stdout, stderr, "link", session, *asJSON)
}

const claimHelp = `Usage:
  gripi claim <session> [--json]

Makes a session that has no owner yours, then prints it. On a gateway in
multi-user mode, a session started in Pi CLI has no owner, and no user sees it
until one claims it. Claiming your own session changes nothing, and another
user's session cannot be claimed. On a gateway without multi-user mode, every
session is already yours.

Claiming changes only the owner: Pi CLI goes on running in the session.

Arguments:
  session  Full session ID or the session file path; a prefix is not enough,
           because the session is not listed until it is claimed

Flags:
  --json  Print the session as a JSON object instead of a table

` + sessionFields + `
Example:
  gripi claim 01a107aa-cfe1-70a9-b326-0f49ff3bf0da

Exit codes:
` + sessionExitCodes

func claimSession(arguments []string, _ io.Reader, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("claim", flag.ContinueOnError)
	asJSON := flags.Bool("json", false, "")
	positional, err := parseArguments(flags, arguments)
	if err != nil {
		return usageError(stderr, "claim", err.Error())
	}
	if len(positional) != 1 || positional[0] == "" {
		return usageError(stderr, "claim", "takes exactly one session")
	}
	client, err := newGatewayClient()
	if err != nil {
		return failure(stderr, "claim", err)
	}
	var answer struct {
		Session string `json:"session"`
	}
	if err := client.post("/sessions/claim", url.Values{"session": {positional[0]}}, &answer); err != nil {
		return failure(stderr, "claim", err)
	}
	session, err := client.session(answer.Session)
	if err != nil {
		return failure(stderr, "claim", err)
	}
	return printSession(stdout, stderr, "claim", session, *asJSON)
}
