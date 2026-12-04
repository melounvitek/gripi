# Testing

Run the Go gateway, native Node frontend/demo checks, shell script tests, and native Pi extension tests with:

```sh
mise run test
```

The individual checks are available as:

```sh
mise run test-go
mise run frontend-check
mise run scripts-check
mise run pi-extension-check
mise run desktop-check
mise run fake-pi-check
```

- `frontend-check` runs native Node tests for the browser modules, controller races, and the static demo, then syntax-checks the JavaScript. It needs no `node_modules`.
- `scripts-check` tests the setup, launcher, restart, password, and desktop installer scripts.
- `pi-extension-check` runs Gripi's tree and worker extensions in the installed Pi; the worker tests use a scripted model and a fake helper. Because `mise run test` includes it, Pi CLI must be on `PATH` for tests and CI.
- `desktop-check`, `desktop-e2e` and `e2e` need npm dependencies.

`mise run desktop-e2e` starts the real desktop app with a settings folder of its own and drives its server tabs, whose servers are pages that the test serves over local HTTP. On Linux without a display, run it as `xvfb-run -a mise run desktop-e2e`.

For race detection, static analysis, and vulnerability checks, also run:

```sh
go test -race ./...
go vet ./...
govulncheck ./...
```

## Android app

The Android app in `android/` builds with the Java from `android/.mise.toml` and the Android SDK, which `android/bin/setup-sdk` installs into `$ANDROID_HOME`, or `~/Android/Sdk`. With `--emulator`, it also installs the emulator and creates its virtual device `gripi`:

```sh
mise -C android exec -- bin/setup-sdk --emulator
mise run android-check  # unit tests and lint
mise run android-build  # the debug APK, in android/app/build/outputs/apk/debug/
```

The instrumented tests run on the running emulator or a connected phone, and need no gateway, as each test serves its own pages. Start the emulator without a window, which on Linux needs access to `/dev/kvm`, such as through the `kvm` group, and run them once it has started:

```sh
"${ANDROID_HOME:-$HOME/Android/Sdk}/emulator/emulator" -avd gripi -no-window -no-audio -gpu swiftshader_indirect
mise run android-e2e  # in another terminal
```

CI runs the unit tests, lint and the debug build for pull requests that change `android/`, but not the instrumented tests.

Android's permission prompt and the app's help for blocked notifications have no instrumented tests, as revoking a permission ends the app's process, and the test with it; check them by hand. For notifications through the real ntfy, the emulator needs a DNS server that resolves public names, such as `-dns-server 192.168.1.1`. A throwaway gateway for the emulator is `tmp/gripi` from `mise run build-go`, run from the checkout with a `HOME`, `GRIPI_ENV_PATH`, `GRIPI_ADMIN_PASSWORD` and `GRIPI_PORT` of its own, which the emulator reaches at `http://localhost:<port>` after `adb reverse tcp:<port> tcp:<port>`. Chrome's DevTools lists none of the app's pages, as WebView lists only those of its default profile, so reach a page with `evaluateJavascript`, as the instrumented tests do.

Pushing a tag `android-v<N>`, such as `android-v2`, builds the release APK with version N, signed with the release key from the repository's secrets `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD`, and attaches it as `gripi.apk` to a GitHub release for the tag. Each release needs a higher N than the last, as phones refuse to go back to a lower one. Keep the key safe: an app signed with another key doesn't install over a release, so users would have to uninstall it, losing their gateways and logins. To build a signed release locally, with the keystore file and its password:

```sh
cd android
read -rsp 'Keystore password: ' ANDROID_KEYSTORE_PASSWORD && export ANDROID_KEYSTORE_PASSWORD
ANDROID_KEYSTORE_FILE=/path/to/gripi-release.p12 mise exec -- ./gradlew assembleRelease -PversionCode=N
```

The APK is `android/app/build/outputs/apk/release/app-release.apk`. Debug builds and releases are signed with different keys, so neither installs over the other: uninstall the one on the phone first, which loses its gateways and logins.

## Workers over SSH

The worker tests run the helper under `systemd-run --user` on this machine when a systemd user manager is available, and skip otherwise. Tests of the real `ssh`, with saturated channels, a link that stalls in one direction, a master connection that dies and the forward of main's `gripi` socket over a stale socket file, are opt-in:

```sh
GRIPI_TEST_SSH=localhost go test ./internal/worker/ -run RealSSH -v
```

`GRIPI_TEST_SSH` can name any worker that `ssh` reaches without a prompt and that has a systemd user manager. The tests install the helper in `GRIPI_TEST_SSH_DIR` there (`~/gripi-helper-test` by default), with a runtime folder of its own in `/tmp`, so a gateway's helper may run there too, and remove both afterwards. When the worker user's home folder differs from yours, the helper runs in the [private view](configuration.md#setting-up-a-worker) of your home folder, and the tests check that sessions and copies see the worker user's home folder at yours, and that systemd's watchdog stops a helper that hangs there. One test moves a session there on a private copy of its repository and back, which needs unprivileged user namespaces on the worker.

The tests of the private view itself, in `internal/worker/view`, skip where unprivileged user namespaces are blocked, such as on Ubuntu. So do the helper's tests of moved sessions, which run in views of their own. To run them, and the helper's tests under systemd in the view, on a worker without Go, build both with `CGO_ENABLED=0 go test -c` and Gripi with `CGO_ENABLED=0 go build`, copy them there, and run the helper's tests with `GRIPI_TEST_GRIPI` naming that Gripi and `GRIPI_TEST_VIEW_HOME` naming a home folder that the view should show, such as `/home/alice`; without it, main's home folder is the worker user's. The tests of moves keep their copies in a folder in your home folder, as workers do, and on a file system that shares copied contents, such as btrfs, check that the folders that a copy takes from an earlier one share them. Run over `ssh`, the tests that start processes of their own in the helper's cgroups skip, unless they run in a scope of the user's systemd, such as with `systemd-run --user --scope`.

The mirror's test with three parallel commit loops checks 8 barriers; for 100, run:

```sh
GRIPI_MIRROR_STRESS=1 go test ./internal/worker/mirror/ -run ParallelCommitLoops -v
```

The Docker proxy, which moves a worker session's paths to the worker user's home, has a test that runs the real `docker` CLI and `docker compose` through it against this machine's Docker: bind mounts, a local volume bound to a folder, piped stdin, a terminal, `exec`, `logs -f`, `build` and `compose up --build`, with main's home folder at a path that holds another user's files, which containers must not see, also through symbolic links, dot segments and lowercase JSON fields. It pulls `alpine` if needed and removes what it created, including `alpine` if it pulled it:

```sh
GRIPI_TEST_DOCKER=1 go test ./internal/worker/dockerproxy/ -run RealDocker -v
```

An end-to-end test moves single sessions to a real worker and back, with a scripted model, so no real model is called. The gateway's home folder is `/tmp/gripi-e2e/home/vitek`, which the worker lacks, and its Pi folder and state are in that home folder, in `gripi-e2e`, and the repository in `gripi-e2e-work`, so the worker's sessions see them in its user's own home folder through the private views. Of two sessions of the repository, one moves; on the worker, it makes a worktree with a commit on its own branch and edits a file in the main checkout, while the other session on main edits that file and another one. The test checks that the worker's `auth.json` follows changes to main's without its refresh tokens, that the moved session continues on the worker after a gateway restart, and that its return brings the worktree, the branch and the worker's files to main, keeps main's changes, and keeps the worker's version of the file that both changed in the recovery folder, with a notice. It then moves the session again, with that worktree, and freezes the ssh master connection: half a lease ends the running step with an unknown outcome, and once the worker is gone, the session continues on main with the changes that main had got. Last, it moves two sessions of the repository at once, one of them new and unsaved, which start on the worker on copies of their own, and restarts the gateway before the new one's first reply, which it still gets on the worker. The moved session also runs `gripi sudo`, which the test answers as the browser would, and the test checks that the command ran in the session's folder on the worker, which only the session's view has. A fake sudo there stands in for the worker's, which needs a password and root. With `GRIPI_TEST_WORKER_SUDO_PASSWORD` set to the password of the worker's user, which must be allowed to use sudo there, the real one runs instead. It needs another machine, because the worker must not share main's files:

```sh
GRIPI_TEST_WORKER=gripi@beelink.example.ts.net go test ./cmd/gripi -run RealWorker -v
```

It installs the helper in `~/gripi-e2e` on the worker, which also gets what the worker has of the gateway's home folder, and removes it, `~/gripi-e2e-work` and `/tmp/gripi-e2e` on both machines afterwards.

## Browser contract suite

The Playwright suite exercises Gripi only through a browser. Its fixtures use Pi's native JSONL session format, and its deterministic Pi replacement is an independent RPC subprocess. Browser specifications do not import gateway packages or call internal handlers directly.

Install Chromium once after installing npm dependencies:

```sh
npx playwright install chromium
```

Run the managed suite:

```sh
mise run e2e
```

The runner builds and starts a separate gateway with a temporary home, sessions, state, and port, then removes them. It does not touch `gripi.service` or your own Gripi and Pi data. It then does the same for the `hermes` and `hermes-touch` projects with a second gateway that also runs a fake Hermes Agent (`node e2e/support/managed_server.mjs --hermes`), so the other projects keep testing a gateway without Hermes.

A desktop Chromium project covers the main flows; a mobile Chromium project covers the session drawer and a complete prompt. Traces and screenshots are kept only for failed tests.

## External implementation

The same specifications can target another implementation:

```sh
GRIPI_E2E_BASE_URL=http://127.0.0.1:4567 \
GRIPI_E2E_ADMIN_PASSWORD=... \
npm run test:e2e:external
```

The target must be disposable and seeded with the contract fixtures. Generate them with:

```sh
node e2e/fixtures/seed.mjs /tmp/gripi-e2e-target
```

The command prints the fixture paths. Configure the target to use the printed session root and configured-directory file plus isolated gateway state paths. The fake must inherit `GRIPI_E2E_SESSIONS_ROOT` with the printed session root so it can persist newly created sessions.

Configure the Pi command as a Node/script pair: `GRIPI_NODE=$(command -v node)` and `GRIPI_PI=$(pwd)/e2e/support/fake_pi.mjs`. The target should invoke the same script with Node and pass Pi RPC arguments through unchanged. Browser approval may be enabled with the supplied admin password or disabled by the target.

Before any mutating specification runs, the setup project requires the visible `E2E Contract Ready` session and confirms that live status reports the `e2e/fixture-model` fake. This prevents accidentally running the suite against a personal gateway or a seeded target still connected to real Pi.

Use one worker and no retries while the suite shares a target. Each scenario has its own seeded session, but retries could still encounter state left by the failed attempt.

## Optional real-Pi smoke

To make one real model request through the installed and authenticated Pi CLI:

```sh
npm run test:e2e:real
```

This is opt-in because it needs network access, credentials, and an available model, and it may cost money. It uses the user's configured Pi agent directory for authentication and model settings, but stores the smoke-test session and all Gripi state under a temporary home. It is not run in CI.

## Memory benchmark

On Linux, measure the gateway’s memory and request times with:

```sh
mise run benchmark-go
```

It builds the gateway, starts it on a free loopback port with a temporary session fixture, sends 100 requests, and samples the memory of the whole gateway process tree. It does not use `gripi.service` or start real Pi.
