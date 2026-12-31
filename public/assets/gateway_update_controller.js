import { withReadState } from "./urls.js";

const PROGRESS_STATES = ["waiting", "updating", "restarting"];
// The desktop app's installer, which runs on the computer that runs the app rather than on the gateway's.
const DESKTOP_APP_UPDATE_COMMAND = "bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- desktop'";

const failedStep = (failure) => `${failure.step} · ${failure.timedOut ? "timed out" : `exit ${failure.exitStatus}`}`;

export class GatewayUpdateController {
  constructor(document, window, callbacks, BroadcastChannelClass = globalThis.BroadcastChannel) {
    this.document = document;
    this.window = window;
    this.callbacks = callbacks;
    this.instanceId = document.body.dataset.gatewayInstanceId;
    this.state = null;
    this.inProgress = false;
    this.desktopAppOutdated = false;
    this.desktopAppUpdateSupported = false;
    this.desktopAppUpdating = false;
    this.pollTimer = null;
    this.checkInterval = null;
    this.overlay = document.querySelector("[data-gateway-update-overlay]");
    this.channel = typeof BroadcastChannelClass === "function" ? new BroadcastChannelClass("gripi-update") : null;
    const desktopApp = this.window.gripiElectron;
    desktopApp?.onDesktopUpdateProgress?.((progress) => this.showDesktopUpdate(progress));

    document.addEventListener("click", (event) => {
      if (event.target.closest("[data-gateway-update-button]")) this.start();
      const updateButton = event.target.closest("[data-desktop-app-update-button]");
      if (updateButton) this.updateDesktop(updateButton);
      // Unlike the dialogs, the sidebar line has shown nothing to review: the error may be a failed check.
      if (event.target.closest("[data-gateway-update-retry]") && this.window.confirm(`Update the gateway to ${this.state?.targetSha || "the latest version"}? It will wait for active Pi work before updating and restarting.`)) this.start();
      const copy = event.target.closest("[data-gateway-update-failure-copy]");
      if (copy) this.copyFailure(copy);
      const copyCommand = event.target.closest("[data-desktop-app-update-copy]");
      if (copyCommand) this.copy(copyCommand, DESKTOP_APP_UPDATE_COMMAND, "Copy command");
    });
    // The open overlay makes the page inert, but shortcuts bound to the document would still act.
    // No preventDefault: browser shortcuts such as reload must keep working.
    window.addEventListener("keydown", (event) => {
      if (this.overlay.open) event.stopImmediatePropagation();
    }, true);
    // For browsers without closedby, where Escape would dismiss the overlay.
    this.overlay.addEventListener("cancel", (event) => event.preventDefault());
    this.channel?.addEventListener("message", (event) => {
      if (event.data?.type !== "updating") return;
      this.inProgress = true;
      this.poll();
    });
    ["pageshow", "focus", "online"].forEach((eventName) => {
      window.addEventListener(eventName, () => this.check({ refresh: true }).catch(() => {}));
    });
    window.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.check({ refresh: true }).catch(() => {});
    });
  }

  apply(payload = this.state) {
    if (payload) this.state = payload;
    this.applyAvailable();
    if (!payload) return;
    // Waiting for active sessions leaves the page usable so they can still be watched or aborted.
    const blocking = payload.state === "updating" || payload.state === "restarting";
    const progressMessage = payload.state === "restarting" ? "Restarting gateway…" : "Updating gateway…";
    this.overlay.querySelector("[data-gateway-update-overlay-message]").textContent = progressMessage;
    if (blocking && !this.overlay.open) this.overlay.showModal();
    if (!blocking && this.overlay.open) this.overlay.close();
    const control = this.document.querySelector("[data-gateway-update]");
    if (!control) return;

    const progressing = PROGRESS_STATES.includes(payload.state);
    const failed = ["error", "dependency_failed", "rollback_failed"].includes(payload.state);
    // A retry keeps the old payload's failure until the gateway answers.
    const failure = failed ? payload.failure : null;
    const details = this.document.querySelector('[data-modal="gateway-update-failure-modal"]');
    if (failure) {
      details.querySelector("[data-gateway-update-failure-summary]").textContent = payload.message;
      details.querySelector("[data-gateway-update-failure-note]").textContent = `Nothing was changed. Gripi is still running ${payload.currentSha}.`;
      details.querySelector("[data-gateway-update-failure-step]").textContent = failedStep(failure);
      details.querySelector("[data-gateway-update-failure-output]").textContent = failure.output;
    } else if (!details.hidden) {
      this.callbacks.closeModal(details);
    }
    const retryable = failed && payload.state !== "rollback_failed";
    const blocked = payload.state === "blocked";
    control.hidden = !(progressing || failed || blocked);
    control.classList.toggle("is-error", failed || blocked);
    const icon = control.querySelector("[data-gateway-update-icon]");
    icon.classList.toggle("is-progress", progressing);
    icon.textContent = progressing ? "" : "✕";
    control.querySelector("[data-gateway-update-message]").textContent = failure ? "Gateway update failed" : payload.message || progressMessage;
    control.querySelector("[data-gateway-update-details]").hidden = !failure;
    // The failure's details have their own Retry.
    control.querySelector("[data-gateway-update-retry]").hidden = !retryable || !!failure;
  }

  // One line sums up what can be updated; its dialog has a row for each.
  applyAvailable() {
    const gateway = this.state?.state === "available";
    const names = [gateway && "Gateway", this.desktopAppOutdated && "Desktop app"].filter(Boolean);
    const line = this.document.querySelector("[data-updates-available]");
    if (line) {
      line.hidden = names.length === 0;
      line.querySelector("[data-updates-available-label]").textContent = names.length > 1 ? `${names.length} updates available` : `${names[0]} update available`;
    }
    const modal = this.document.querySelector('[data-modal="updates-modal"]');
    if (!modal) return;
    modal.querySelector("[data-gateway-update-row]").hidden = !gateway;
    modal.querySelector("[data-desktop-app-update-row]").hidden = !this.desktopAppOutdated;
    const desktopUpdate = modal.querySelector("[data-desktop-app-update-button]");
    const copyCommand = modal.querySelector("[data-desktop-app-update-copy]");
    desktopUpdate.hidden = !this.desktopAppUpdateSupported;
    copyCommand.hidden = this.desktopAppUpdateSupported;
    modal.querySelector("[data-desktop-app-update-meta]").textContent = this.desktopAppUpdateSupported
      ? "Install the latest desktop app on this computer, then restart Gripi."
      : "Run the command in a terminal, then restart the app.";
    if (names.length === 0 && !modal.hidden) this.callbacks.closeModal(modal);
    if (!gateway) return;
    // The summary has a line for each commit: its short hash and subject.
    const commits = (this.state.summary || "").split("\n").filter(Boolean);
    // The summary keeps only the end of a long log, so the count comes from the gateway.
    const count = this.state.behindCount ?? commits.length;
    modal.querySelector("[data-gateway-update-commit-count]").textContent = count ? `${count} new commit${count === 1 ? "" : "s"}` : this.state.message;
    modal.querySelector("[data-gateway-update-commits]").replaceChildren(...commits.map((commit) => {
      const [sha, ...subject] = commit.split(" ");
      const item = this.document.createElement("li");
      const hash = this.document.createElement("span");
      hash.textContent = sha;
      item.append(hash, ` ${subject.join(" ")}`);
      return item;
    }));
  }

  async check({ refresh = true } = {}) {
    const url = refresh ? "/gateway-update/check" : "/gateway-update";
    const method = refresh ? "POST" : "GET";
    // The poll must not hang on a restarting gateway.
    const signal = refresh ? undefined : AbortSignal.timeout(10000);
    const response = await fetch(url, { method, headers: { "Accept": "application/json" }, cache: "no-store", signal });
    if (!response.ok) throw new Error("Could not check for Gripi updates");
    const payload = await response.json();
    if (payload.instanceId && payload.instanceId !== this.instanceId) {
      // Stop polling: navigating again would abandon a page load that takes longer than the poll.
      this.inProgress = false;
      this.navigate(payload.currentSha || payload.instanceId);
      return payload;
    }
    // An update started in another window or device needs polling here too, to reload after it.
    this.inProgress = PROGRESS_STATES.includes(payload.state);
    if (this.inProgress) this.poll();
    this.apply(payload);
    // After the check, which fetched the latest version to compare the app with.
    if (refresh) this.checkDesktopApp().catch(() => {});
    return payload;
  }

  async checkDesktopApp() {
    const desktopApp = this.window.gripiElectron;
    if (!desktopApp) return;
    // Older apps have no commit bridge, and development runs have no commit; both keep the command fallback.
    let outdated = true;
    let commit = null;
    if (desktopApp.appCommit) {
      commit = await desktopApp.appCommit();
      if (commit) {
        const response = await fetch(`/desktop-app-update?commit=${encodeURIComponent(commit)}`, { headers: { "Accept": "application/json" }, cache: "no-store" });
        if (!response.ok) return;
        ({ outdated } = await response.json());
      }
    }
    this.desktopAppOutdated = outdated;
    this.desktopAppUpdateSupported = Boolean(commit && desktopApp.updateDesktop);
    this.apply();
  }

  // The dialogs that start an update are its confirmation.
  async start() {
    const updates = this.document.querySelector('[data-modal="updates-modal"]');
    if (updates && !updates.hidden) this.callbacks.closeModal(updates);
    this.inProgress = true;
    this.channel?.postMessage({ type: "updating" });
    // Shown as waiting, which does not block: only the gateway's answer tells whether the page is blocked.
    this.apply({ ...this.state, state: "waiting", message: "Starting gateway update…" });
    try {
      const response = await fetch("/gateway-update", { method: "POST", headers: { "Accept": "application/json" } });
      if (!response.ok) throw new Error("Could not start Gripi update");
      this.apply(await response.json());
      this.poll();
    } catch (error) {
      this.inProgress = false;
      this.apply({ state: "error", message: error.message });
    }
  }

  async updateDesktop(button) {
    const desktopApp = this.window.gripiElectron;
    if (this.desktopAppUpdating || !desktopApp?.updateDesktop) return;
    this.desktopAppUpdating = true;
    button.disabled = true;
    this.showDesktopUpdate({ message: "Updating desktop app…" });
    let succeeded = false;
    try {
      const result = await desktopApp.updateDesktop();
      succeeded = result?.ok === true;
      this.showDesktopUpdate({
        message: result?.message || (result?.ok ? "Restart Gripi to finish" : "Desktop app update failed"),
        output: result?.output
      });
    } catch (error) {
      this.showDesktopUpdate({ message: error.message || "Desktop app update failed" });
    } finally {
      this.desktopAppUpdating = false;
      button.disabled = succeeded;
    }
  }

  showDesktopUpdate({ message, output } = {}) {
    const status = this.document.querySelector("[data-desktop-app-update-status]");
    status.hidden = false;
    status.textContent = message || "Desktop app update failed";
    const outputElement = this.document.querySelector("[data-desktop-app-update-output]");
    if (output) {
      outputElement.textContent = output;
      outputElement.hidden = false;
      outputElement.scrollTop = outputElement.scrollHeight;
    } else {
      outputElement.textContent = "";
      outputElement.hidden = true;
    }
  }

  copyFailure(button) {
    const { targetSha, message, failure } = this.state;
    this.copy(button, [`Update to ${targetSha} failed`, message, failedStep(failure), failure.output].join("\n"), "Copy details");
  }

  async copy(button, text, label) {
    const copied = await this.callbacks.copyText(text).catch(() => false);
    button.textContent = copied ? "Copied" : "Copy failed";
    setTimeout(() => { button.textContent = label; }, 1200);
  }

  resume() {
    if (!this.checkInterval) this.checkInterval = setInterval(() => this.check({ refresh: true }).catch(() => {}), 5 * 60 * 1000);
  }

  cleanNavigation() {
    const cleanUrl = new URL(this.window.location.href);
    if (!cleanUrl.searchParams.has("_gateway_updated") && !cleanUrl.searchParams.has("mark_read")) return;
    cleanUrl.searchParams.delete("_gateway_updated");
    cleanUrl.searchParams.delete("mark_read");
    this.window.history.replaceState(this.window.history.state, "", cleanUrl.href);
  }

  poll() {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(async () => {
      try {
        await this.check({ refresh: false });
      } catch (_error) {
      }
      if (this.inProgress) this.poll();
    }, 1000);
  }

  navigate(targetSha) {
    const cleanUrl = new URL(this.window.location.href);
    cleanUrl.searchParams.delete("_gateway_updated");
    const updateUrl = new URL(cleanUrl.href);
    updateUrl.searchParams.set("_gateway_updated", targetSha);
    this.window.location.replace(withReadState(updateUrl, this.document).href);
  }
}
