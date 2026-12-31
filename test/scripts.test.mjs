import assert from "node:assert/strict";
import { chmod, copyFile, cp, mkdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const repoRoot = path.resolve(import.meta.dirname, "..");
const temporaryDirectories = [];
afterEach(async () => Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "gripi-scripts-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function executable(file, contents) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
  await chmod(file, 0o755);
}

function run(command, args = [], options = {}) {
  return spawnSync(command, args, { encoding: "utf8", ...options });
}

// The installer puts the gateway here, relative to the user's home.
const installedLocation = path.join(".local", "share", "gripi");

async function launcherFixture(location = "project") {
  const root = temporaryDirectory();
  const project = path.join(root, location);
  const fakeBin = path.join(root, "fake-bin");
  const launcher = path.join(project, "bin", "start");
  const gateway = path.join(project, "tmp", "gripi");
  const calls = path.join(root, "calls");
  const restart = path.join(root, "state", "restart-request");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(path.dirname(launcher), { recursive: true });
  await cp(path.join(repoRoot, "bin/start"), launcher);
  await chmod(launcher, 0o755);
  return {
    root, project, fakeBin, launcher, gateway, calls, restart,
    env: { ...process.env, HOME: root, PATH: `${fakeBin}:${process.env.PATH}`, CALLS_PATH: calls, RESTART_PATH: restart, GRIPI_RESTART_PATH: restart, GRIPI_HOST: "", GRIPI_PORT: "" },
  };
}

async function bootstrapFixture() {
  const root = temporaryDirectory();
  const home = path.join(root, "home");
  const fakeBin = path.join(root, "fake-bin");
  const calls = path.join(root, "calls");
  const temp = path.join(root, "tmp");
  const envPath = path.join(home, ".config", "gripi", "env");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(temp, { recursive: true });
  await executable(path.join(fakeBin, "git"), `#!/bin/sh
printf 'git|%s|%s\n' "$PWD" "$*" >> "$CALLS_PATH"
for argument in "$@"; do destination="$argument"; done
mkdir -p "$destination"
cp -R "$REPO_ROOT/bin" "$destination/bin"
`);
  await executable(path.join(fakeBin, "curl"), `#!/bin/sh
printf 'curl|%s\n' "$*" >> "$CALLS_PATH"
cat <<'INSTALL_MISE'
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/mise" <<'MISE'
#!/bin/sh
printf 'mise|%s|%s\\n' "$PWD" "$*" >> "$CALLS_PATH"
case "$*" in
  install|"install node") ;;
  "run setup") exec "$PWD/bin/setup" ;;
  "exec -- npm ci") ;;
  "exec -- go build -o tmp/gripi ./cmd/gripi")
    mkdir -p tmp
    cat > tmp/gripi <<'GATEWAY'
#!/bin/sh
mkdir -p "$(dirname "$GRIPI_ENV_PATH")"
printf 'GRIPI_ADMIN_PASSWORD=0123456789abcdef01234567\\n' > "$GRIPI_ENV_PATH"
GATEWAY
    chmod +x tmp/gripi
    ;;
  "run desktop-install")
    [ "\${MISE_TASK_RUN_AUTO_INSTALL:-}" = false ] || exit 3
    exec "$PWD/bin/install-desktop"
    ;;
  "run desktop-dist-mac")
    [ "\${MISE_TASK_RUN_AUTO_INSTALL:-}" = false ] || exit 3
    mkdir -p dist/Gripi.app
    ;;
  *) exit 2 ;;
esac
MISE
chmod +x "$HOME/.local/bin/mise"
INSTALL_MISE
`);
  await executable(path.join(fakeBin, "npm"), "#!/bin/sh\nprintf 'npm|%s|%s\\n' \"$PWD\" \"$*\" >> \"$CALLS_PATH\"\n");
  await executable(path.join(fakeBin, "uname"), "#!/bin/sh\nprintf 'Darwin\\n'\n");
  await executable(path.join(fakeBin, "ditto"), "#!/bin/sh\nmkdir -p \"$2\"\ntouch \"$2/installed\"\n");
  return {
    root, home, fakeBin, calls, temp, envPath,
    env: { ...process.env, HOME: home, TMPDIR: temp, PATH: `${fakeBin}:/usr/bin:/bin`, CALLS_PATH: calls, GRIPI_ENV_PATH: envPath, REPO_ROOT: repoRoot },
  };
}

test("bootstrap installer sets up the gateway at its fixed user location", async () => {
  const fixture = await bootstrapFixture();
  const installer = path.join(repoRoot, "bin", "install");
  const result = run(installer, ["gateway"], { env: fixture.env });

  assert.equal(result.status, 0, result.stderr);
  const installation = path.join(fixture.home, ".local", "share", "gripi");
  assert.equal((await stat(path.join(installation, "tmp", "gripi"))).isFile(), true);
  assert.equal(await readFile(fixture.envPath, "utf8"), "GRIPI_ADMIN_PASSWORD=0123456789abcdef01234567\n");
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n");
  assert.ok(calls.includes("curl|-fsSL https://mise.run"));
  assert.ok(calls.some((call) => call.endsWith("|run setup")));
  assert.ok(calls.some((call) => call.endsWith("|exec -- go build -o tmp/gripi ./cmd/gripi")));
  assert.match(result.stdout, new RegExp(`${installation}/bin/start`));
});

test("bootstrap installer builds the desktop app without retaining a gateway checkout", async () => {
  const fixture = await bootstrapFixture();
  const installer = path.join(repoRoot, "bin", "install");
  const result = run(installer, ["desktop"], { env: fixture.env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal((await stat(path.join(fixture.home, "Applications", "Gripi.app", "installed"))).isFile(), true);
  await assert.rejects(stat(path.join(fixture.home, ".local", "share", "gripi")));
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n");
  assert.ok(calls.some((call) => call.endsWith("|install node")));
  const desktopCall = calls.find((call) => call.endsWith("|run desktop-install"));
  assert.ok(desktopCall);
  const checkout = desktopCall.split("|")[1];
  await assert.rejects(stat(checkout));
});

test("bootstrap installer exposes Mise installed in the default user location", async () => {
  const fixture = await bootstrapFixture();
  const mise = path.join(fixture.home, ".local", "bin", "mise");
  await executable(mise, "#!/bin/sh\nprintf 'mise|%s|%s\\n' \"$PWD\" \"$*\" >> \"$CALLS_PATH\"\n");
  const result = run(path.join(repoRoot, "bin", "install"), ["desktop"], { env: { ...fixture.env, PATH: `${fixture.fakeBin}:/usr/bin:/bin` } });

  assert.equal(result.status, 0, result.stderr);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n");
  assert.ok(!calls.some((call) => call.startsWith("curl|")));
  assert.ok(calls.some((call) => call.endsWith("|install node")));
  assert.ok(calls.some((call) => call.endsWith("|run desktop-install")));
});

test("bootstrap installer refuses to overwrite an existing gateway installation", async () => {
  const fixture = await bootstrapFixture();
  await executable(path.join(fixture.fakeBin, "mise"), "#!/bin/sh\nexit 0\n");
  const installation = path.join(fixture.home, ".local", "share", "gripi");
  await mkdir(installation, { recursive: true });
  const result = run(path.join(repoRoot, "bin", "install"), ["gateway"], { env: fixture.env });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already exists/);
  await assert.rejects(readFile(fixture.calls));
});

test("setup installs Node dependencies, builds Go, and delegates password and instance name creation", async () => {
  const root = temporaryDirectory();
  const project = path.join(root, "project");
  const fakeBin = path.join(root, "fake-bin");
  const calls = path.join(root, "mise-calls");
  const envPath = path.join(root, "gripi-env");
  await mkdir(path.join(project, "bin"), { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await cp(path.join(repoRoot, "bin/setup"), path.join(project, "bin/setup"));
  await cp(path.join(repoRoot, "bin/gripi-password"), path.join(project, "bin/gripi-password"));
  await executable(path.join(fakeBin, "mise"), `#!/bin/sh
printf '%s%s\n' "\${CGO_ENABLED:+CGO_ENABLED=$CGO_ENABLED }" "$*" >> "$MISE_CALLS"
if [ "$*" = "exec -- go build -o tmp/gripi ./cmd/gripi" ]; then
  mkdir -p tmp
  cat > tmp/gripi <<'EOF'
#!/bin/sh
case "$1" in
  password) printf 'GRIPI_ADMIN_PASSWORD=0123456789abcdef01234567\n' > "$GRIPI_ENV_PATH" ;;
  name) printf 'GRIPI_INSTANCE_NAME=office\n' >> "$GRIPI_ENV_PATH" ;;
  *) exit 2 ;;
esac
EOF
  chmod +x tmp/gripi
fi
`);
  const result = run(path.join(project, "bin/setup"), [], { cwd: project, env: { ...process.env, CGO_ENABLED: "", PATH: `${fakeBin}:${process.env.PATH}`, MISE_CALLS: calls, GRIPI_ENV_PATH: envPath } });
  assert.equal(result.status, 0, result.stderr);
  // Workers run the uploaded gateway binary, so it must be static.
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), ["exec -- npm ci", "CGO_ENABLED=0 exec -- go build -o tmp/gripi ./cmd/gripi"]);
  assert.equal(await readFile(envPath, "utf8"), "GRIPI_ADMIN_PASSWORD=0123456789abcdef01234567\nGRIPI_INSTANCE_NAME=office\n");
});

test("password wrapper requires and delegates to the built Go gateway", async () => {
  const root = temporaryDirectory();
  const bin = path.join(root, "bin");
  const wrapper = path.join(bin, "gripi-password");
  await mkdir(bin, { recursive: true });
  await cp(path.join(repoRoot, "bin/gripi-password"), wrapper);
  await chmod(wrapper, 0o755);

  let result = run(wrapper);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Built Go gateway not found/);

  await executable(path.join(root, "tmp/gripi"), "#!/bin/sh\nprintf '%s' \"$1\"\n");
  result = run(wrapper);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "password");
});

test("launcher clears stale restart state, passes production defaults, and preserves exit status", async () => {
  const fixture = await launcherFixture();
  await executable(fixture.gateway, "#!/bin/sh\nprintf '%s|%s|%s\n' \"$*\" \"$APP_ENV\" \"$GRIPI_BIND_HOST\" >> \"$CALLS_PATH\"\nexit 23\n");
  await mkdir(path.dirname(fixture.restart), { recursive: true });
  await writeFile(fixture.restart, "stale");
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });
  assert.equal(result.status, 23);
  assert.equal(await readFile(fixture.calls, "utf8"), "serve|production|127.0.0.1\n");
  await assert.rejects(readFile(fixture.restart));

  const hostCalls = path.join(fixture.root, "host-calls");
  const hostResult = run(fixture.launcher, ["100.64.0.1"], { cwd: fixture.project, env: { ...fixture.env, CALLS_PATH: hostCalls } });
  assert.equal(hostResult.status, 23);
  assert.equal(await readFile(hostCalls, "utf8"), "serve|production|100.64.0.1\n");
});

test("launcher links the gripi command of an installed gateway into ~/.local/bin", async () => {
  const fixture = await launcherFixture(installedLocation);
  await executable(fixture.gateway, "#!/bin/sh\nexit 23\n");
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });

  assert.equal(result.status, 23, result.stderr);
  assert.equal(await readlink(path.join(fixture.root, ".local", "bin", "gripi")), fixture.gateway);
});

test("launcher leaves an unrelated gripi command alone", async () => {
  const fixture = await launcherFixture(installedLocation);
  const command = path.join(fixture.root, ".local", "bin", "gripi");
  await executable(fixture.gateway, "#!/bin/sh\nexit 23\n");
  await executable(command, "#!/bin/sh\n");
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });

  assert.equal(result.status, 23, result.stderr);
  assert.equal(await readFile(command, "utf8"), "#!/bin/sh\n");
});

test("launcher starts the gateway even when it cannot link the gripi command", async () => {
  const fixture = await launcherFixture(installedLocation);
  await executable(fixture.gateway, "#!/bin/sh\nexit 23\n");
  await mkdir(path.join(fixture.root, ".local", "bin"), { mode: 0o555 });
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });

  assert.equal(result.status, 23, result.stderr);
});

test("launcher leaves the gripi command to the installed gateway when started from another checkout", async () => {
  const fixture = await launcherFixture();
  await executable(fixture.gateway, "#!/bin/sh\n");
  await mkdir(path.join(fixture.root, installedLocation), { recursive: true });
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });

  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(readlink(path.join(fixture.root, ".local", "bin", "gripi")));
});

test("launcher exposes Mise installed in the default user location", async () => {
  const fixture = await launcherFixture();
  const home = path.join(fixture.root, "home");
  const mise = path.join(home, ".local", "bin", "mise");
  await executable(mise, "#!/bin/sh\nexit 0\n");
  await executable(fixture.gateway, "#!/bin/sh\ncommand -v mise > \"$CALLS_PATH\"\n");
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: { ...fixture.env, HOME: home, PATH: `${fixture.fakeBin}:/usr/bin:/bin` } });

  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(fixture.calls, "utf8")).trim(), mise);
});

test("launcher consumes restart requests and reloads exactly once", async () => {
  const fixture = await launcherFixture();
  await executable(fixture.gateway, `#!/bin/sh
count=$(wc -l < "$CALLS_PATH" 2>/dev/null || printf 0)
printf 'run\n' >> "$CALLS_PATH"
if [ "$count" -eq 0 ]; then mkdir -p "$(dirname "$RESTART_PATH")"; touch "$RESTART_PATH"; exit 17; fi
exit 29
`);
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });
  assert.equal(result.status, 29, result.stderr);
  assert.deepEqual((await readFile(fixture.calls, "utf8")).trim().split("\n"), ["run", "run"]);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  test(`launcher stops the gateway on ${signal}, waits for it, and does not restart it`, async () => {
    const fixture = await launcherFixture();
    // The loop ends by itself, so a launcher that keeps the signal to itself leaves nothing running.
    await executable(fixture.gateway, `#!/bin/sh
if [ -e "$CALLS_PATH" ]; then printf 'restarted\n' >> "$CALLS_PATH"; exit 29; fi
trap 'mkdir -p "$(dirname "$RESTART_PATH")"; touch "$RESTART_PATH"; printf "stopped\n" >> "$CALLS_PATH"; exit 37' TERM
printf 'started\n' >> "$CALLS_PATH"
count=0
while [ "$count" -lt 100 ]; do sleep 0.05; count=$((count + 1)); done
`);
    const launcher = spawn(fixture.launcher, [], { cwd: fixture.project, env: fixture.env, stdio: "ignore" });
    const exited = once(launcher, "exit");
    try {
      while (launcher.exitCode === null && !(await readFile(fixture.calls, "utf8").catch(() => "")).includes("\n")) await delay(10);
      launcher.kill(signal);
      const [status] = await Promise.race([exited, delay(10000, ["still running"], { ref: false })]);
      assert.equal(status, 37);
      assert.equal(await readFile(fixture.calls, "utf8"), "started\nstopped\n");
    } finally {
      launcher.kill("SIGKILL");
    }
  });
}

test("launcher atomically bootstraps a missing Go binary only once across restart", async () => {
  const fixture = await launcherFixture();
  const buildCalls = path.join(fixture.root, "build-calls");
  await executable(path.join(fixture.fakeBin, "mise"), `#!/bin/sh
printf '%s%s\n' "\${CGO_ENABLED:+CGO_ENABLED=$CGO_ENABLED }" "$*" >> "$BUILD_CALLS"
previous=''
for argument in "$@"; do
  if [ "$previous" = "-o" ]; then output="$argument"; break; fi
  previous="$argument"
done
mkdir -p "$(dirname "$output")"
cat > "$output" <<'EOF'
#!/bin/sh
count=$(wc -l < "$CALLS_PATH" 2>/dev/null || printf 0)
printf 'run\n' >> "$CALLS_PATH"
if [ "$count" -eq 0 ]; then mkdir -p "$(dirname "$RESTART_PATH")"; touch "$RESTART_PATH"; fi
EOF
chmod +x "$output"
`);
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: { ...fixture.env, BUILD_CALLS: buildCalls } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(buildCalls, "utf8")).trim().split("\n").length, 1);
  assert.match(await readFile(buildCalls, "utf8"), /^CGO_ENABLED=0 exec -- go build -o .*gripi\.new\./);
  assert.deepEqual((await readFile(fixture.calls, "utf8")).trim().split("\n"), ["run", "run"]);
});

test("launcher discards a pending cutover from a different checkout", async () => {
  const fixture = await launcherFixture();
  const pending = path.join(fixture.project, "tmp", ".gripi-update-pending");
  await executable(fixture.gateway, "#!/bin/sh\nprintf 'old\n' >> \"$CALLS_PATH\"\n");
  await mkdir(pending, { recursive: true, mode: 0o700 });
  await writeFile(path.join(pending, "revision"), `${"b".repeat(40)}\n`);
  await executable(path.join(pending, "gripi"), "#!/bin/sh\nprintf 'new\n' >> \"$CALLS_PATH\"\n");
  await executable(path.join(fixture.fakeBin, "git"), `#!/bin/sh\nprintf '${"a".repeat(40)}\n'\n`);
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(fixture.calls, "utf8"), "old\n");
  await assert.rejects(stat(pending));
});

test("launcher requires HOME when no explicit restart path is configured", async () => {
  const fixture = await launcherFixture();
  await executable(fixture.gateway, "#!/bin/sh\nprintf 'unexpected\n' >> \"$CALLS_PATH\"\n");
  const env = { ...fixture.env, HOME: "", GRIPI_RESTART_PATH: "" };
  const result = run(fixture.launcher, [], { cwd: fixture.project, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HOME or GRIPI_RESTART_PATH must be set/);
  await assert.rejects(readFile(fixture.calls));
});

test("launcher completes a matching interrupted update cutover", async () => {
  const fixture = await launcherFixture();
  const revision = "a".repeat(40);
  const pending = path.join(fixture.project, "tmp", ".gripi-update-pending");
  await executable(fixture.gateway, "#!/bin/sh\nprintf 'old\n' >> \"$CALLS_PATH\"\n");
  await mkdir(pending, { recursive: true, mode: 0o700 });
  await writeFile(path.join(pending, "revision"), `${revision}\n`);
  await executable(path.join(pending, "gripi"), "#!/bin/sh\nprintf 'new\n' >> \"$CALLS_PATH\"\n");
  await executable(path.join(fixture.fakeBin, "git"), `#!/bin/sh\nprintf '${revision}\n'\n`);
  const result = run(fixture.launcher, [], { cwd: fixture.project, env: fixture.env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(fixture.calls, "utf8"), "new\n");
});

async function linuxDesktopInstallerFixture() {
  const root = temporaryDirectory();
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const fakeBin = path.join(root, "fake-bin");
  const fuseRoots = path.join(root, "fuse-roots");
  const installer = path.join(project, "bin", "install-desktop");
  await mkdir(path.dirname(installer), { recursive: true });
  await mkdir(path.join(project, "node_modules", "electron-builder"), { recursive: true });
  await mkdir(fuseRoots, { recursive: true });
  await writeFile(path.join(fuseRoots, "libfuse.so.2"), "");
  await cp(path.join(repoRoot, "bin/install-desktop"), installer);
  await mkdir(path.join(project, "electron", "assets", "icons"), { recursive: true });
  await writeFile(path.join(project, "electron", "assets", "icons", "1024x1024.png"), "");
  await executable(path.join(fakeBin, "uname"), "#!/bin/sh\necho Linux\n");
  await executable(path.join(fakeBin, "mise"), "#!/bin/sh\n[ \"$*\" = 'run desktop-dist-linux' ] || exit 2\nmkdir -p dist\necho new > dist/Gripi-1.0.0-linux-x64.AppImage\n");
  const env = { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}`, GRIPI_FUSE_LIBRARY_ROOTS: fuseRoots };
  delete env.XDG_DATA_HOME;
  const appImage = path.join(home, ".local", "share", "gripi-desktop", "Gripi.AppImage");
  return { home, installer, env, appImage };
}

test("Linux desktop installer keeps the app out of the gateway installation directory", async () => {
  const { home, installer, env, appImage } = await linuxDesktopInstallerFixture();

  const result = run(installer, [], { env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal((await stat(appImage)).isFile(), true);
  assert.match(await readFile(path.join(home, ".local", "share", "applications", "gripi.desktop"), "utf8"), new RegExp(`Exec="${appImage}"`));
  await assert.rejects(stat(path.join(home, ".local", "share", "gripi")));

  const oldLocation = path.join(home, ".local", "share", "gripi");
  await mkdir(path.join(oldLocation, "bin"), { recursive: true });
  await writeFile(path.join(oldLocation, "Gripi.AppImage"), "");
  await writeFile(path.join(oldLocation, "icon.png"), "");
  await writeFile(path.join(oldLocation, "bin", "start"), "");
  assert.equal(run(installer, [], { env }).status, 0);
  await assert.rejects(stat(path.join(oldLocation, "Gripi.AppImage")));
  await assert.rejects(stat(path.join(oldLocation, "icon.png")));
  assert.equal((await stat(path.join(oldLocation, "bin", "start"))).isFile(), true);

  await rm(path.join(oldLocation, "bin"), { recursive: true });
  await writeFile(path.join(oldLocation, "Gripi.AppImage"), "");
  await writeFile(path.join(oldLocation, "icon.png"), "");
  assert.equal(run(installer, [], { env }).status, 0);
  await assert.rejects(stat(oldLocation));
});

test("Linux desktop installer replaces the app while it runs", async () => {
  const { installer, env, appImage } = await linuxDesktopInstallerFixture();
  // Linux refuses to write over a running program, so a copy of sh, waiting for input, stands in for the running app.
  await mkdir(path.dirname(appImage), { recursive: true });
  await copyFile("/bin/sh", appImage);
  const app = spawn(appImage, ["-c", "read line"]);
  try {
    await once(app, "spawn");

    const result = run(installer, [], { env });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(appImage, "utf8"), "new\n");
    assert.notEqual((await stat(appImage)).mode & 0o100, 0);
  } finally {
    app.kill();
  }
});

test("desktop installer requires an available FUSE 2 library only on Linux", async () => {
  const root = temporaryDirectory();
  const project = path.join(root, "project");
  const fakeBin = path.join(root, "fake-bin");
  const installer = path.join(project, "bin", "install-desktop");
  const buildStarted = path.join(root, "build-started");
  const fuseChecked = path.join(root, "fuse-checked");
  const fuseRoots = path.join(root, "fuse-roots");
  await mkdir(path.dirname(installer), { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await mkdir(fuseRoots, { recursive: true });
  await cp(path.join(repoRoot, "bin/install-desktop"), installer);
  await chmod(installer, 0o755);
  await executable(path.join(fakeBin, "uname"), "#!/bin/sh\necho Linux\n");
  await executable(path.join(fakeBin, "ldconfig"), "#!/bin/sh\nexit 1\n");
  await executable(path.join(fakeBin, "mise"), "#!/bin/sh\ntouch \"$BUILD_STARTED\"\nexit 1\n");
  await executable(path.join(fakeBin, "npm"), "#!/bin/sh\nexit 0\n");
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, BUILD_STARTED: buildStarted, FUSE_CHECKED: fuseChecked, GRIPI_FUSE_LIBRARY_ROOTS: fuseRoots };

  let result = run(installer, [], { env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires FUSE 2/);
  await assert.rejects(readFile(buildStarted));

  await executable(path.join(fakeBin, "ldconfig"), "#!/bin/sh\nprintf 'libfuse.so.2 (libc6) => /usr/lib/libfuse.so.2\n'\nindex=0\nwhile [ \"$index\" -lt 10000 ]; do printf 'unrelated library %s\\n' \"$index\"; index=$((index + 1)); done\n");
  result = run(installer, [], { env });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /requires FUSE 2/);
  assert.equal(await readFile(buildStarted, "utf8"), "");

  await executable(path.join(fakeBin, "ldconfig"), "#!/bin/sh\nexit 1\n");
  await writeFile(path.join(fuseRoots, "libfuse.so.2"), "");
  result = run(installer, [], { env });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /requires FUSE 2/);

  await executable(path.join(fakeBin, "uname"), "#!/bin/sh\necho Darwin\n");
  await executable(path.join(fakeBin, "ldconfig"), "#!/bin/sh\ntouch \"$FUSE_CHECKED\"\nexit 1\n");
  await rm(fuseChecked, { force: true });
  result = run(installer, [], { env });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /FUSE 2/);
  await assert.rejects(readFile(fuseChecked));
});
