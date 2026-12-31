const childProcess = require("node:child_process");
const path = require("node:path");

const MAX_OUTPUT_LENGTH = 16 * 1024;
const PROGRESS_CHANNEL = "gateway-desktop:update-progress";
const SUPPORTED_PLATFORMS = new Set(["darwin", "linux"]);

function authorizedWebContents(sender, context) {
  const { gatewayWebContents, sameOrigin } = context;
  const gateway = gatewayWebContents.get(sender.id);
  if (!gateway || sender.isDestroyed()) return null;
  if (!sameOrigin(sender.getURL(), gateway.allowedOrigin)) return null;
  return gateway;
}

function authorizedGateway(event, context) {
  const gateway = authorizedWebContents(event.sender, context);
  if (!gateway || !context.sameOrigin(event.senderFrame?.url, gateway.allowedOrigin)) return null;
  return gateway;
}

function gatewayKey(gateway) {
  return JSON.stringify([gateway.gatewayId || null, gateway.allowedOrigin]);
}

function getDesktopUpdateState(event, context) {
  const gateway = authorizedGateway(event, context);
  if (!gateway || context.desktopUpdateState.latestGateway !== gatewayKey(gateway)) return null;
  return context.desktopUpdateState.latest ?? null;
}

function resolveDesktopInstallerPath({ packaged, resourcesPath }) {
  // The fresh clone made by bin/install supplies bin/install-desktop; only its entrypoint is packaged.
  return packaged ? path.join(resourcesPath, "bin", "install") : null;
}

async function updateDesktop(event, context) {
  const {
    app,
    appCommit,
    dialog,
    config,
    mainWindow,
    installerPath,
    desktopUpdateState,
    platform = process.platform,
    spawn = childProcess.spawn
  } = context;
  const sender = event.sender;
  const gateway = authorizedGateway(event, context);
  if (!gateway) {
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

  const report = (payload) => {
    desktopUpdateState.latest = payload;
    desktopUpdateState.latestGateway = gatewayKey(gateway);
    const currentGateway = authorizedWebContents(sender, context);
    if (currentGateway && gatewayKey(currentGateway) === gatewayKey(gateway)) sender.send(PROGRESS_CHANNEL, payload);
  };
  const complete = (result) => {
    report(result);
    return result;
  };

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
      return complete({ ok: false, message: `Could not ask for desktop app update confirmation: ${error.message}` });
    }
    if (confirmation.response !== 1) {
      return complete({ ok: false, message: "Desktop app update cancelled." });
    }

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

module.exports = { getDesktopUpdateState, resolveDesktopInstallerPath, updateDesktop };
