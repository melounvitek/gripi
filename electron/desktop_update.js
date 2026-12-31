const childProcess = require("node:child_process");
const path = require("node:path");

const MAX_OUTPUT_LENGTH = 16 * 1024;
const PROGRESS_CHANNEL = "gateway-desktop:update-progress";
const SUPPORTED_PLATFORMS = new Set(["darwin", "linux"]);

function resolveDesktopInstallerPath({ packaged, resourcesPath, directory }) {
  // The fresh clone made by bin/install supplies bin/install-desktop; only its entrypoint is packaged.
  return packaged ? path.join(resourcesPath, "bin", "install") : path.join(directory, "..", "bin", "install");
}

async function updateDesktop(event, context) {
  const {
    app,
    appCommit,
    dialog,
    gatewayWebContents,
    config,
    mainWindow,
    sameOrigin,
    installerPath,
    desktopUpdateState,
    platform = process.platform,
    spawn = childProcess.spawn
  } = context;
  const sender = event.sender;
  const gateway = gatewayWebContents.get(sender.id);
  if (!gateway || !sameOrigin(sender.getURL(), gateway.allowedOrigin)) {
    return { ok: false, message: "Desktop app update is not allowed for this gateway." };
  }
  if (!sameOrigin(event.senderFrame?.url, gateway.allowedOrigin)) {
    return { ok: false, message: "Desktop app update is not allowed for this gateway." };
  }
  if (!app.isPackaged || !appCommit) {
    return { ok: false, message: "Desktop app updates require a packaged Gripi app." };
  }
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return { ok: false, message: `Desktop app updates are not supported on ${platform}.` };
  }
  if (desktopUpdateState.running) {
    return { ok: false, message: "Desktop app update is already running." };
  }
  desktopUpdateState.running = true;

  try {
    const gatewayName = config?.gateways?.find(({ id }) => id === gateway.gatewayId)?.name || gateway.allowedOrigin;
    let confirmation;
    try {
      confirmation = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        message: `Update the Gripi desktop app for ${gatewayName}?`,
        detail: `Gateway: ${gateway.allowedOrigin}\n\nThis runs the local Gripi desktop installer, which downloads and builds the latest app on this computer as your current user, without root. Gripi will not restart automatically.`,
        buttons: ["Cancel", "Update"],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      });
    } catch (error) {
      return { ok: false, message: `Could not ask for desktop app update confirmation: ${error.message}` };
    }
    if (confirmation.response !== 1) {
      return { ok: false, message: "Desktop app update cancelled." };
    }

    const report = (payload) => {
      if (!sender.isDestroyed()) sender.send(PROGRESS_CHANNEL, payload);
    };
    report({ message: "Updating desktop app…" });

    return await new Promise((resolve) => {
      let output = "";
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        report(result);
        resolve(result);
      };
      const appendOutput = (chunk) => {
        output = `${output}${chunk.toString()}`.slice(-MAX_OUTPUT_LENGTH);
        report({ message: "Installing desktop app…", output });
      };

      let installer;
      try {
        installer = spawn("bash", [installerPath, "desktop"], { stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        finish({ ok: false, message: `Could not start the desktop installer: ${error.message}`, output });
        return;
      }
      installer.stdout?.on("data", appendOutput);
      installer.stderr?.on("data", appendOutput);
      installer.once("error", (error) => {
        finish({ ok: false, message: `Could not start the desktop installer: ${error.message}`, output });
      });
      installer.once("close", (code, signal) => {
        if (code === 0) {
          finish({ ok: true, message: "Restart Gripi to finish" });
          return;
        }
        const reason = code === null ? `signal ${signal || "unknown"}` : `exit ${code}`;
        finish({ ok: false, message: `Desktop app update failed (${reason}).`, output });
      });
    });
  } finally {
    desktopUpdateState.running = false;
  }
}

module.exports = { resolveDesktopInstallerPath, updateDesktop };
