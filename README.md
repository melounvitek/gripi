<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="branding/gripi-wordmark-dark.svg">
    <img src="branding/gripi-wordmark.svg" alt="" width="350">
  </picture>
</p>

**Gripi is a desktop and web interface for [Pi](https://pi.dev/), served by a self-hosted gateway.** Run the gateway on a development machine or home server with Pi CLI installed, then use Pi from the desktop app, the Android app or a web browser, on the same machine or over an encrypted private network.

**Pi stays Pi.** Gripi works with your existing Pi setup. It doesn't patch Pi, install extensions or rewrite sessions. It changes Pi's configuration only when you explicitly save a default model or confirm a setup import. It only gives each Pi a small extension, so the browser can show the session tree, and a short [`gripi` skill](docs/configuration.md#built-in-skill), so the model knows about the [`gripi` command](#command-line). You can turn the skill off.

<p align="center">
  <strong><a href="https://gripi.w10.cz/">Try the live interactive demo →</a></strong><br>
  <sub>No installation required. Responses and backend actions are simulated.</sub>
</p>

<a href="docs/images/gripi-architecture.svg"><img alt="Desktop, browser, and mobile clients connect over a local network or VPN to the Gripi gateway, which runs Pi with access to the gateway machine's projects, sessions, and credentials" src="docs/images/gripi-architecture.svg" /></a>

> The project is a fully vibe-coded alpha version at the moment. Initially, it was supposed to be a quick proof of concept, but I ended up using it for my daily work and I actually like it. So please, feel free to try it; but expect some rough edges, missing features, and behavior that may change. Happy to look at any feedback (use GitHub issues)!

## Features

- All Pi sessions on the gateway machine in one sidebar, with search, a project filter, pinning, and unread markers. When the search finds nothing, [Pi can search the conversations](docs/configuration.md#asking-pi-to-find-sessions).
- A Pi-style composer with slash commands, `@` file completion, `!` shell commands, and image attachments.
- Steer Pi or queue follow-ups while it is running.
- A [quick session](docs/configuration.md#quick-sessions) for a question to Pi outside any project, which stays out of the sidebar, in a window over the page that lists the earlier ones, or incognito, which Gripi never saves.
- Tool calls, results, and thinking collapsed into summaries, each of which opens to show them in full.
- Find in conversation, model and thinking settings, and context usage. **Use for session** changes just the session. **Use & set Pi default** also saves the model and thinking level as global defaults for new sessions in Gripi and Pi CLI. These defaults are shared by all users of the same Pi configuration. Set them from a session on main, not a worker. The picker requires Pi 0.84.3 or later because older versions save ordinary model changes as defaults.
- Notifications when replies finish, including Web Push on phones.
- A [`gripi` command](#command-line) that lets scripts and agents list sessions, send messages, and wait for replies.
- Saved [environment variables](docs/configuration.md#environment-variables) for Pi and every command it runs, such as your own GitHub token on a shared gateway.
- [Workers](#workers): other computers that run chosen sessions over SSH, each on a copy of its repository, while the gateway keeps a copy of their changes.

## Install

Requirements:

- A Linux or macOS machine for the gateway, with `curl` and Git.
- [Pi CLI](https://pi.dev/) on `PATH`, already working, authenticated, and configured for the OS user that runs the gateway. Gripi does not install or configure Pi.

### Gateway

```sh
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- gateway'
```

<details>
<summary>What it does</summary>

1. Downloads and runs Gripi’s current installer from the `master` branch.
2. Checks that Git is available.
3. Installs [Mise](https://mise.jdx.dev/) to `~/.local/bin/mise` from its official installer if `mise` is not already available.
4. Clones Gripi into a temporary directory.
5. Uses Mise to install Gripi’s pinned Go and Node.js versions.
6. Installs Node dependencies, builds the Go gateway, and ensures an admin password exists in `~/.config/gripi/env`. A newly generated password is printed. It then asks for the gateway’s [instance name](docs/configuration.md#instance-name), which names the apps that browsers install from it.
7. Moves the completed checkout to `~/.local/share/gripi`. It refuses to overwrite an existing installation.

It does not install or configure Pi, and it does not start the gateway.

</details>

Start the gateway:

```sh
~/.local/share/gripi/bin/start
```

It runs in the foreground, and Ctrl+C stops it. The gateway listens only on `127.0.0.1:4567` by default. Open <http://localhost:4567> and approve the browser with the admin password printed by the installer. It is saved as `GRIPI_ADMIN_PASSWORD` in `~/.config/gripi/env`.

To use the gateway from other devices, or keep it running with systemd, see [local and remote setups](docs/examples.md).

### Desktop app

The desktop app is installed separately from the gateway and supports macOS and Linux. It requires `curl` and Git; on Linux, it also requires FUSE 2 (`fuse2` on Arch Linux).

```sh
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- desktop'
```

<details>
<summary>What it does</summary>

1. Downloads and runs Gripi’s current installer from the `master` branch.
2. Checks that Git is available.
3. Installs [Mise](https://mise.jdx.dev/) to `~/.local/bin/mise` from its official installer if `mise` is not already available.
4. Clones Gripi into a temporary directory.
5. Uses Mise to install the pinned Node.js version and build the Electron desktop app.
6. Installs or replaces `Gripi.app` under `~/Applications` on macOS, or installs and registers the AppImage under the user’s XDG data directories on Linux.
7. Removes the temporary checkout. It does not install the gateway.

</details>

The app connects to <http://localhost:4567> by default. Use **File → Add Server…** to add other gateways by their URLs, each in a tab named after its [instance name](docs/configuration.md#instance-name), and **File → Next Server** (Ctrl+Tab), **Previous Server** (Ctrl+Shift+Tab) or Ctrl+Shift+1–9 to switch between them, drag their tabs to reorder them, and right-click a tab to rename, reload or remove its server, or to copy or open its URL. A tab shows Pi's spinner while a session on its server works, and its name in bold while one there has a reply you haven't read. Pi always runs on the selected gateway machine. **File → Allow PC Access for This Server** lets agents on that gateway log in over SSH with [this computer’s keys](docs/configuration.md#using-your-computers-ssh-keys) and [run commands on it](docs/configuration.md#running-commands-on-your-computer), also [as root](docs/configuration.md#as-root), once you allow each login or command in the app.

Hover over a web link to see its destination in the bottom-left corner. Right-click it to open it in your browser, copy the URL or copy the link text.

<img width="1440" alt="Gripi on desktop, showing a Pi session with thinking, a failed command, an edit and a test run" src="docs/images/gripi-desktop-screenshot.png" />

### Phone

The Android app, for Android 11 or newer, keeps several gateways open at once, each in a tab of its own, and gets their [notifications](docs/configuration.md#web-push-notifications) through [ntfy](https://ntfy.sh/), also while it is closed.

1. On the phone, download [`gripi.apk`](https://github.com/melounvitek/gripi/releases/latest/download/gripi.apk) and open it. Android asks once to allow installing apps from your browser.
2. For notifications, install ntfy from [Google Play](https://play.google.com/store/apps/details?id=io.heckel.ntfy) or [F-Droid](https://f-droid.org/packages/io.heckel.ntfy/). It needs no account or setup.
3. Open Gripi and add a gateway by its URL. The app names it after the gateway’s [instance name](docs/configuration.md#instance-name), or the start of its hostname. **⋮ → Servers** adds more, and reorders, renames and removes them.
4. If a gateway asks, approve the app there once, as a new device ([access approval](docs/configuration.md#access-approval)).
5. Turn notifications on with each gateway’s bell. In the app, the bell needs an up-to-date gateway.

Chrome still installs a gateway as a home-screen app of its own, if you prefer it: open the gateway in Chrome, choose **Add to Home screen** from the menu, and tap **Install**. If you also have a gateway’s home-screen app, turn its notifications off there with its bell, so that they don’t arrive twice.

There is no iPhone app. On iPhone, open the gateway in Safari, tap **Share**, choose **Add to Home Screen**, turn on **Open as Web App**, and tap **Add** ([Apple’s guide](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios)). Each gateway’s app is named after its [instance name](docs/configuration.md#instance-name). On iOS/iPadOS 16.4 or newer, the Home Screen app can receive [Web Push notifications](docs/configuration.md#web-push-notifications) for finished replies, even while it is closed. Notifications require HTTPS, such as [Tailscale Serve](docs/examples.md#https-through-tailscale-serve).

<img width="360" alt="Gripi on a phone, showing a conversation" src="docs/images/gripi-mobile-screenshot.png" />

## Command line

Scripts and agents on the gateway machine can work with sessions through the `gripi` command:

```sh
gripi list                                # sessions with their live state
gripi list --state working --cwd .        # only those working in this directory
gripi search 1209876543 --since 30d       # sessions that mention a ticket
gripi send 01a107aa "Run the tests"       # prompt a session
gripi wait 01a107aa --timeout 900 --json  # block until it stops working
gripi show 01a107aa                       # print the reply
```

`gripi wait` also takes several sessions, and with `--any` returns once one of them stops. `gripi show --tail 5` prints what a session did last, and `--full` its whole conversation. Other commands start a session (`new`, which can also name it, send its first message, or start it as a sub-session of another, which gets a report when a turn that it started there is over), stop what one is working on (`stop`), continue one in Pi CLI (`open`), take one back from Pi CLI once nobody uses it there (`takeover`), name one (`rename`), pin sessions (`pin`, `unpin`), show one under another in the sidebar, as a sub-session (`link`), delete one (`delete`), write the images in one to files, such as its screenshots (`images`), and claim one that has no owner (`claim`). `gripi help` describes every command, and all of these but `open` can print JSON. The gateway must be running. In [multi-user mode](docs/configuration.md#multi-user-mode), the commands act for the user named by `GRIPI_USER_TOKEN`.

An agent in a Gripi session can also [run a command as root](docs/configuration.md#running-commands-as-root) with `gripi sudo -- <command>`, once you enter your password in Gripi, log in over SSH with [your computer’s keys](docs/configuration.md#using-your-computers-ssh-keys) with `gripi pc ssh -- <command>`, such as `git push`, and [run a command on your computer](docs/configuration.md#running-commands-on-your-computer) with `gripi pc run -- <command>`, or as root there with `gripi pc run --root -- <command>`, once you allow it in the desktop app. Pi in Gripi learns about these commands from the [built-in `gripi` skill](docs/configuration.md#built-in-skill).

To [take your Pi setup to another machine](docs/configuration.md#portable-pi-setup), run `gripi export pi.zip` and then `gripi import pi.zip` there. Both commands also work with folders and need no running gateway.

[`gripi worker`](#workers) adds workers and moves sessions to them.

When `bin/start` starts the gateway installed at `~/.local/share/gripi`, it links the command into `~/.local/bin`, unless something there is already named `gripi`. `~/.local/bin` must be on your `PATH`.

## Workers

A worker is another computer that runs chosen sessions over SSH, for example a faster machine or one that stays on. A session moves there alone, on a private copy of its repository, while the repository’s other sessions keep running on the gateway machine, and what it changed comes back when it returns. What the gateway machine changed too stays as it is there, and the worker’s version is kept aside in a recovery folder and under Git refs that the session’s page names. The gateway keeps the interface and an up-to-date copy of what the session changed, so losing a worker loses at most the step that was running there.

```sh
gripi worker add gripi@beelink.example.ts.net  # check the worker and add it as beelink
gripi worker move 01a107aa beelink             # run the session there
gripi worker forward 01a107aa 5173             # reach a dev server there at localhost:5173
gripi worker return 01a107aa                   # bring the session back with its changes
```

`gripi worker list` lists the workers, `remove` forgets one, and `unforward` stops forwarding a port. `add`, `list` and `remove` need no running gateway. In Gripi, **Run on worker…**, **Forward a port…** and **Continue on main** are in the Ctrl+K palette. The copy has the repository’s Git folder and the worktrees that the session uses, which must be in your home folder; folders that Git ignores, such as `node_modules/`, come from the worker’s earlier copies of the repository. A move and a return wait until the repository’s other sessions have finished what they run, and the session’s page says which one they wait for.

The gateway machine and the worker must run Linux on the same architecture, and the gateway machine Pi 0.99.0 or later. The worker also needs a systemd user manager with cgroup v2, unprivileged user namespaces, Git, and the projects’ own tools. `ssh` must log in there without a prompt, best as a dedicated user, which can have any name and home folder and needs no setup. Each moved session sees its copy at the repository’s paths, and when the worker user’s home folder is elsewhere, everything that Gripi runs there sees it at yours, in private views; Ubuntu blocks the user namespaces that they need unless you run `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`. Gripi copies Node, Pi and Pi’s configuration there itself, and sessions there load a second Gripi extension. See [workers](docs/configuration.md#workers) for the setup, what comes back and how to recover what was kept aside, what happens when the connection is lost, and the limits.

A worker holds a copy of Pi’s configuration, including API keys and short-lived login tokens, and anyone who can use Gripi can run commands there. Gripi trusts the worker with the sessions’ work: their commits and files come back from it, and the gateway machine runs what they change, such as scripts and dependencies. Secure a worker as you would the gateway machine.

## Updating

The gateway shows an update control in the sidebar when a new version is available. It builds the update and checks it against your Pi before installing it, then restarts. See [self-updates](docs/configuration.md#self-updates) for the requirements.

On the gateway machine, `gripi update --check` checks without installing. `gripi update` asks the running gateway to install the latest `origin/master`, just like the sidebar. If Pi is busy, the command reports the update as queued and returns. Run `gripi update --check` later to see the result.

To update manually, stop the gateway and run:

```sh
cd ~/.local/share/gripi && git pull --ff-only && mise run setup
```

Then start it again. `mise run setup` rebuilds the gateway; without it, `bin/start` keeps running the old build.

To update the desktop app, use the sidebar's Update button in packaged builds, then restart Gripi. Older or development builds can copy the installer's command and run it in a terminal instead.

To update the Android app, download [`gripi.apk`](https://github.com/melounvitek/gripi/releases/latest/download/gripi.apk) again and open it. It keeps your gateways, logins and notifications. The app doesn't say yet when a newer version is available.

## Uninstalling

Stop the gateway and remove any systemd unit or `tailscale serve` configuration you added. Then delete:

- `~/.local/share/gripi`: the gateway.
- `~/.local/bin/gripi`: the link to its command.
- `~/.config/gripi`: settings, including the admin password.
- `~/.pi/gripi`: Gripi’s own data, such as approvals, pins, and uploaded attachments.

Pi’s sessions and settings in `~/.pi/agent` are not affected. [Workers](docs/configuration.md#removing-a-worker) keep their copies and Gripi’s files until you delete them there. If the installer installed Mise and you no longer need it, also delete `~/.local/bin/mise`.

To remove the desktop app, delete `~/Applications/Gripi.app` on macOS. On Linux, delete `~/.local/share/gripi-desktop` and `~/.local/share/applications/gripi.desktop`.

To remove the Android app, first turn off each gateway’s bell in it, so that the gateways stop sending its notifications to ntfy, then uninstall it.

## Security

Anyone who can use Gripi can run shell commands as the gateway’s OS user, with that user’s files, credentials, environment, and network access. Therefore:

- Do not expose the gateway directly to the public internet.
- For remote access, use HTTPS or an encrypted VPN such as Tailscale. Plain HTTP over a LAN or Wi-Fi can expose passwords and access cookies, so Gripi rejects remote plain HTTP unless you [explicitly allow it](docs/configuration.md#server-address) for a VPN.
- Keep access approval enabled for any gateway reachable from another device. Only [disable it](docs/configuration.md#disabling-approval) when the network already limits access to trusted devices and users.
- Only open projects you trust. Gripi [loads project resources automatically](#differences-from-pi-cli).
- Only allow [PC access](docs/configuration.md#using-your-computers-ssh-keys) in the desktop app for a gateway you trust with your SSH logins and your computer. Anything on the gateway can ask to use your computer’s keys or to run commands on it, sees the keys’ public keys and the commands’ output, and can do whatever an approved login may do on its server, or an approved command on your computer, also as root.

In the default single-user mode, every new browser must be approved once, either with the admin password or from a browser that is already approved. See [access approval](docs/configuration.md#access-approval) to change the password or remove a browser.

Programs that already run as the gateway’s OS user need no approval. The [`gripi` command](#command-line) reaches the gateway through a socket that only that user can open.

Optional [multi-user mode](docs/configuration.md#multi-user-mode) gives each user a private token and shows them only their own sessions. It is intended for users who trust each other: all users still run commands as the same OS user, and they share model and thinking settings. Each user can save their own [environment variables](docs/configuration.md#environment-variables), for example to use their own GitHub account. These are not secret between users.

## Differences from Pi CLI

Gripi uses Pi’s own runtime, sessions, tools, models, and configuration. The composer works like Pi CLI’s editor: while Pi is running, Enter steers and Alt+Enter queues a follow-up. It differs from Pi CLI in these ways:

- **Project resources load automatically.** Gripi starts Pi with `--approve`, so project settings, extensions, skills, prompts, themes, system prompts, and packages work without first trusting the directory in Pi CLI. As a result, opening a project can run its extensions or package installation scripts. Only open projects you trust, or [turn this off](docs/configuration.md#project-resource-approval).
- **The send button steers by default.** Use its menu to queue a follow-up instead. Prompt templates and skills use the selected mode, extension commands run immediately, and built-in commands sent in Steer mode run as controls rather than messages.
- **Replies appear a block at a time.** Pi CLI shows text as it arrives, while Gripi shows replies and thinking a finished paragraph, list item or line of code at a time.
- **Stop cancels a shell command first.** `!command` adds its output to the model context, and `!!command` does not. If a shell command and Pi are both running, Stop cancels the shell command first; press it again to stop Pi.
- **Extension UI is partial.** Select, confirm, input, editor, notify, title, and editor-prefill requests work. Extension status text is not shown in the footer, which shows only the model, thinking level, and context usage.
- **There is no terminal UI.** For custom TUI components, terminal keybindings, or code that checks `ctx.mode === "tui"`, use Pi CLI.
- **Sessions in use in Pi CLI are marked in the sidebar** with a terminal icon, and Gripi pauses their notifications and unread markers. After `gripi link` puts a sub-session under another session, its state appears below the parent’s project initials. Each running sub-session shows a pulsing green dash, and the chevron and branch turn green. A yellow dot means waiting for input or approval, orange means an unread reply and grey means done. With more than eight folded sub-sessions, the total replaces the grey dots. Click the chevron or project initials to unfold the markers into a tree, with each dash or dot beside its sub-session. Click again to fold them back up. If the parent is already open, you can also click its title to toggle the tree. The sub-session you have open stays listed.
- **Saved environment variables stay in Gripi.** Pi CLI in a terminal does not get the [environment variables](docs/configuration.md#environment-variables) you save in Gripi, so a session continued there runs without them.
- **[`gripi sudo`](docs/configuration.md#running-commands-as-root) asks only in Gripi.** Pi CLI in a terminal shows no prompt for it.
- **A [quick session](docs/configuration.md#quick-sessions) offers less than a Pi session.** Gripi refuses `/name`, `/tree`, `/fork`, `/clone`, `/new` and `/export` there, and starts it on the model and thinking level last chosen in a quick session, when there are any, not on Pi's default model. Gripi names a saved one's file itself, so the UUID in its name isn't its session ID. An incognito one is a `pi --no-session` session, which Pi keeps only in memory, but Gripi also runs it in an empty temporary folder, and it can move to a project as a saved session, which Pi can't do with a `--no-session` session.

## Development

The gateway is written in Go. The browser UI and demo use plain JavaScript with no build step, and the desktop app uses Electron. Pi CLI must be on `PATH`; setup does not install it.

```sh
git clone https://github.com/melounvitek/gripi.git
cd gripi
mise install
mise run setup
mise run dev
```

`mise run dev` serves the gateway in development mode on <http://localhost:4567>. It uses the same port, settings, and Gripi data as an installed gateway, so stop that one first. Run the main checks with `mise run test`. See [testing](docs/testing.md) for the other checks and the browser suite, [frontend architecture](docs/frontend.md) for how the UI is organized, [backend architecture](docs/architecture.md) for how the gateway runs Pi behind an agent adapter, [Android app architecture](docs/android.md) for how the Android app keeps its gateways and gets their notifications, and [configuration](docs/configuration.md) for all settings.
