const tabs = document.getElementById("tabs");
const content = document.getElementById("content");

let config = null;
let setupDraft = null;
let renameDraft = null;
const webviews = new Map();
const offlineGateways = new Map();
const loadingGateways = new Map();
const gatewayActivity = new Map();
let isAddingGateway = false;
let isRemovingGateway = false;
let draggedGatewayId = null;

window.addEventListener("error", (event) => {
  showFatalError(event.error?.message || event.message || "Unexpected desktop shell error.");
});

window.addEventListener("unhandledrejection", (event) => {
  showFatalError(event.reason?.message || "Unexpected desktop shell error.");
});

window.gripiDesktop.onAddGatewayRequested(() => {
  // A new form would let the server that is being added be added again.
  if (isAddingGateway) return;

  renameDraft = null;
  setupDraft = { name: "", url: "http://localhost:4567/" };
  render();
});

window.gripiDesktop.onCommandPaletteRequested(() => {
  dispatchActiveGatewayEvent("gripi:command-palette-requested");
});

window.gripiDesktop.onFindInSessionRequested(() => {
  dispatchActiveGatewayEvent("gripi:current-session-find-requested");
});

window.gripiDesktop.onFindInSessionNavigationRequested((direction) => {
  dispatchActiveGatewayEvent("gripi:current-session-find-navigation-requested", direction);
});

window.gripiDesktop.onGatewayActivationRequested(async (id) => {
  if (!config?.gateways.some((gateway) => gateway.id === id)) return;
  setupDraft = null;
  renameDraft = null;
  config = await window.gripiDesktop.activateGateway(id);
  render();
});

window.gripiDesktop.onNewSessionRequested(() => {
  openActiveGatewayNewSessionModal();
});

window.gripiDesktop.onScratchSessionRequested(() => {
  dispatchActiveGatewayEvent("gripi:scratch-session-requested");
});

window.gripiDesktop.onNextGatewayRequested(async (step) => {
  await activateNextGateway(step);
});

window.gripiDesktop.onGatewayPositionRequested(async (position) => {
  await activateGatewayFromShortcut(config?.gateways[position - 1]);
});

window.gripiDesktop.onReloadGatewayRequested((id) => {
  offlineGateways.delete(id);
  reloadGateway(id);
  renderIfShown(id);
});

window.gripiDesktop.onRemoveGatewayRequested(async (id) => {
  await removeGateway(id);
});

window.gripiDesktop.onRenameGatewayRequested((id) => {
  renameGateway(id);
});

window.gripiDesktop.onSearchSessionsRequested(async (gatewayId) => {
  if (gatewayId && config?.gateways.some((gateway) => gateway.id === gatewayId)) {
    setupDraft = null;
    renameDraft = null;
    if (gatewayId !== config.activeGatewayId) {
      config = await window.gripiDesktop.activateGateway(gatewayId);
    }
    render();
  }

  dispatchActiveGatewayEvent("gripi:session-search-requested");
});

tabs.addEventListener("dragover", (event) => {
  const drop = tabDrop(event);
  markTabDrop(drop);
  if (drop) event.preventDefault();
});

tabs.addEventListener("dragleave", () => markTabDrop(null));

tabs.addEventListener("drop", async (event) => {
  const drop = tabDrop(event);
  if (!drop) return;

  event.preventDefault();
  config = await window.gripiDesktop.moveGateway(draggedGatewayId, drop.tab.dataset.gatewayId, drop.after);
  renderTabs();
});

loadConfig();
window.setInterval(() => webviews.forEach((_webview, gatewayId) => refreshGatewayActivity(gatewayId)), 5000);

async function loadConfig() {
  config = await window.gripiDesktop.getGatewayConfig();
  render();
}

function render() {
  if (!config) return;

  renderTabs();
  renderContent();
}

function renderTabs() {
  const showTabs = config.gateways.length > 1 || setupDraft || renameDraft;
  document.body.classList.toggle("has-tabs", Boolean(showTabs));
  tabs.hidden = !showTabs;
  tabs.replaceChildren();

  if (!showTabs) return;

  for (const [index, gateway] of config.gateways.entries()) {
    const active = gateway.id === config.activeGatewayId && !setupDraft && !renameDraft;
    const activity = gatewayActivity.get(gateway.id) || {};
    // A reply in the session open on the server in front shows on its page, so only the other tabs tell of it.
    const unread = activity.unread || (activity.currentUnread && !active);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `tab${active ? " active" : ""}${unread ? " unread" : ""}`;
    if (activity.working) {
      const spinner = document.createElement("span");
      spinner.className = "tab-spinner";
      spinner.setAttribute("aria-hidden", "true");
      button.append(spinner);
    }
    button.append(gateway.name);
    button.title = [gateway.name, activity.working && "Pi is working", unread && "unread", index < 9 && `ctrl+shift+${index + 1}`].filter(Boolean).join(" · ");
    button.draggable = true;
    button.dataset.gatewayId = gateway.id;
    button.addEventListener("dragstart", (event) => {
      draggedGatewayId = gateway.id;
      event.dataTransfer.effectAllowed = "move";
    });
    // On the tab itself, which gets it even once the tabs are drawn again during the drag.
    button.addEventListener("dragend", () => {
      draggedGatewayId = null;
      markTabDrop(null);
    });
    button.addEventListener("contextmenu", () => window.gripiDesktop.showGatewayMenu(gateway.id));
    button.addEventListener("click", async () => {
      setupDraft = null;
      renameDraft = null;
      config = await window.gripiDesktop.activateGateway(gateway.id);
      render();
    });
    tabs.append(button);
  }

  if (setupDraft) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab active";
    button.textContent = "New Server";
    tabs.append(button);
  }

  if (renameDraft) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab active";
    button.textContent = "Rename Server";
    tabs.append(button);
  }
}

// Where a dragged tab would land: before or after the tab under the pointer.
function tabDrop(event) {
  const tab = event.target.closest?.(".tab[data-gateway-id]");
  if (!draggedGatewayId || !tab || tab.dataset.gatewayId === draggedGatewayId) return null;

  const { left, width } = tab.getBoundingClientRect();
  return { tab, after: event.clientX > left + width / 2 };
}

function markTabDrop(drop) {
  for (const tab of tabs.querySelectorAll(".drop-before, .drop-after")) tab.classList.remove("drop-before", "drop-after");
  drop?.tab.classList.add(drop.after ? "drop-after" : "drop-before");
}

function renderContent() {
  ensureWebviews();
  hideAllWebviews();
  removePanels();

  if (setupDraft) {
    content.append(setupPanel(setupDraft));
    return;
  }

  if (renameDraft) {
    content.append(renamePanel(renameDraft));
    return;
  }

  const gateway = activeGateway();
  const offlineReason = offlineGateways.get(gateway.id);
  if (offlineReason) {
    content.append(offlinePanel(gateway, offlineReason));
    return;
  }

  const webview = webviews.get(gateway.id);
  webview.hidden = false;

  if (loadingGateways.has(gateway.id)) {
    content.append(messagePanel("Opening server", `Loading ${gateway.url}…`));
    return;
  }

  // Otherwise keys go to the shell, which has nothing to receive them, until the server view is clicked.
  if (document.activeElement !== webview) webview.focus();
}

function ensureWebviews() {
  const gatewayIds = new Set(config.gateways.map((gateway) => gateway.id));

  for (const [gatewayId, webview] of webviews) {
    if (!gatewayIds.has(gatewayId)) {
      webview.remove();
      webviews.delete(gatewayId);
      gatewayActivity.delete(gatewayId);
    }
  }

  for (const gateway of config.gateways) {
    const existingWebview = webviews.get(gateway.id);
    if (existingWebview) {
      if (existingWebview.dataset.gatewayUrl === gateway.url) continue;
      if (sameUrlOrigin(existingWebview.dataset.gatewayUrl, gateway.url)) {
        setGatewayUrl(existingWebview, gateway.url);
        continue;
      }

      existingWebview.remove();
      webviews.delete(gateway.id);
    }

    const webview = document.createElement("webview");
    loadingGateways.set(gateway.id, true);
    webview.setAttribute("allowpopups", "");
    webview.partition = `persist:gripi-${gateway.id}`;
    setGatewayUrl(webview, gateway.url);
    webview.addEventListener("did-attach", () => {
      loadingGateways.delete(gateway.id);
      renderIfShown(gateway.id);
    });
    webview.addEventListener("did-finish-load", () => {
      loadingGateways.delete(gateway.id);
      refreshGatewayActivity(gateway.id);
      renderIfShown(gateway.id);
    });
    webview.addEventListener("did-fail-load", (event) => {
      if (event.isMainFrame === false || event.errorCode === -3) return;
      loadingGateways.delete(gateway.id);
      offlineGateways.set(gateway.id, event.errorDescription || `Could not load ${gateway.url}`);
      renderIfShown(gateway.id);
    });
    webviews.set(gateway.id, webview);
    content.append(webview);

    window.setTimeout(() => {
      if (!loadingGateways.has(gateway.id)) return;
      loadingGateways.delete(gateway.id);
      offlineGateways.set(gateway.id, "The embedded server view did not attach. Try rebuilding the app or opening the server in a browser.");
      renderIfShown(gateway.id);
    }, 5000);
  }
}

// Draws a server's loading only while it is on show. Opening a server or closing an Add or Rename form draws
// everything anyway, and drawing now would empty the form that is open, with what was typed in it.
function renderIfShown(gatewayId) {
  if (gatewayId === activeGateway().id && !setupDraft && !renameDraft) render();
}

function hideAllWebviews() {
  for (const webview of webviews.values()) webview.hidden = true;
}

function removePanels() {
  for (const panel of content.querySelectorAll(".panel")) panel.remove();
}

async function removeGateway(gatewayId) {
  const gateway = config?.gateways.find((existingGateway) => existingGateway.id === gatewayId);
  if (!gateway || setupDraft || isRemovingGateway) return;

  if (config.gateways.length <= 1) {
    window.alert("Cannot remove the only server.");
    return;
  }

  if (!window.confirm(`Remove server “${gateway.name}”?`)) return;

  renameDraft = null;
  isRemovingGateway = true;
  try {
    config = await window.gripiDesktop.removeGateway(gateway.id);
    offlineGateways.delete(gateway.id);
    loadingGateways.delete(gateway.id);
    gatewayActivity.delete(gateway.id);
    render();
  } catch (error) {
    window.alert(error.message || "Could not remove this server.");
  } finally {
    isRemovingGateway = false;
  }
}

function renameGateway(gatewayId) {
  const gateway = config?.gateways.find((existingGateway) => existingGateway.id === gatewayId);
  if (!gateway || setupDraft) return;

  renameDraft = gateway;
  render();
}

function activeGateway() {
  return config.gateways.find((gateway) => gateway.id === config.activeGatewayId) || config.gateways[0];
}

function openActiveGatewayNewSessionModal() {
  dispatchActiveGatewayEvent("gripi:new-session-requested");
}

function dispatchActiveGatewayEvent(eventName, detail) {
  if (!config || setupDraft || renameDraft) return;

  const gateway = activeGateway();
  const webview = gateway ? webviews.get(gateway.id) : null;
  if (!webview || webview.hidden) return;

  const script = `window.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)}, { detail: ${JSON.stringify(detail)} }))`;
  webview.executeJavaScript(script, true).catch(() => {});
}

async function activateNextGateway(step) {
  if (!config) return;

  const count = config.gateways.length;
  const currentIndex = Math.max(0, config.gateways.findIndex((gateway) => gateway.id === config.activeGatewayId));
  await activateGatewayFromShortcut(config.gateways[(currentIndex + step + count) % count]);
}

async function activateGatewayFromShortcut(gateway) {
  // The open server's own shortcut would only draw it again, which empties its offline form.
  if (!gateway || setupDraft || (gateway.id === config.activeGatewayId && !renameDraft)) return;

  renameDraft = null;
  config = await window.gripiDesktop.activateGateway(gateway.id);
  render();
  focusActiveGatewayPrompt();
}

function focusActiveGatewayPrompt() {
  if (!config || setupDraft) return;

  const webview = webviews.get(activeGateway().id);
  if (!webview || webview.hidden) return;

  webview.focus();
  webview.executeJavaScript('window.dispatchEvent(new CustomEvent("gripi:desktop-server-activated"))', true).catch(() => {});
}

// What the server's sidebar tells of its sessions: whether Pi works in one, and whether one has an unread reply.
async function refreshGatewayActivity(gatewayId) {
  const webview = webviews.get(gatewayId);
  if (!webview) return;

  try {
    const activity = await webview.executeJavaScript(`(() => {
      const sidebar = document.querySelector(".session-sidebar");
      return {
        working: Boolean(sidebar?.hasAttribute("data-sessions-working")),
        unread: Number(sidebar?.dataset.unreadSessionCount) > 0,
        currentUnread: Boolean(sidebar?.hasAttribute("data-current-session-unread"))
      };
    })()`, true);
    if (JSON.stringify(activity) === JSON.stringify(gatewayActivity.get(gatewayId))) return;

    gatewayActivity.set(gatewayId, activity);
    renderTabs();
  } catch (_error) {
  }
}

function messagePanel(title, message) {
  const panel = document.createElement("section");
  panel.className = "panel";
  const card = document.createElement("div");
  card.className = "card";
  const heading = document.createElement("h1");
  heading.textContent = title;
  const body = document.createElement("p");
  body.textContent = message;
  card.append(heading, body);
  panel.append(card);
  return panel;
}

function showFatalError(message) {
  content.replaceChildren(messagePanel("Desktop shell error", message));
}

function setupPanel(draft) {
  return gatewayFormPanel({
    title: "Add Server",
    description: "Add a trusted Pi server URL to open it in its own isolated tab, named after the server.",
    gateway: draft,
    saveLabel: "Add and Open",
    cancelLabel: config.gateways.length > 0 ? "Cancel" : null,
    showName: false,
    onSave: async ({ url }) => {
      isAddingGateway = true;
      try {
        config = await window.gripiDesktop.addGateway({ url });
      } finally {
        isAddingGateway = false;
      }
      setupDraft = null;
      render();
    },
    onCancel: () => {
      setupDraft = null;
      render();
    }
  });
}

function renamePanel(gateway) {
  return gatewayFormPanel({
    title: "Rename Server",
    description: "Update the display name for this Pi server.",
    gateway,
    saveLabel: "Rename",
    cancelLabel: "Cancel",
    showUrl: false,
    onSave: async ({ name }) => {
      const currentGateway = config.gateways.find((existingGateway) => existingGateway.id === gateway.id);
      if (currentGateway) config = await window.gripiDesktop.saveGateway({ ...currentGateway, name });
      renameDraft = null;
      render();
    },
    onCancel: () => {
      renameDraft = null;
      render();
    }
  });
}

function offlinePanel(gateway, reason) {
  return gatewayFormPanel({
    title: `${gateway.name} is not reachable`,
    description: "Start the server in a terminal, retry the saved URL, or update this tab to another trusted server URL.",
    gateway,
    saveLabel: "Save and Retry",
    cancelLabel: "Retry",
    details: `${gateway.url} — ${reason}`,
    onSave: async ({ name, url }) => {
      const previousUrl = gateway.url;
      config = await window.gripiDesktop.saveGateway({ id: gateway.id, name, url });
      const savedGateway = config.gateways.find((existingGateway) => existingGateway.id === gateway.id) || gateway;
      offlineGateways.delete(gateway.id);
      render();
      if (sameUrlOrigin(previousUrl, savedGateway.url)) retryGatewayUrl(gateway.id, savedGateway.url);
    },
    onCancel: () => {
      offlineGateways.delete(gateway.id);
      reloadGateway(gateway.id);
      render();
    }
  });
}

function gatewayFormPanel({ title, description, gateway, saveLabel, cancelLabel, details, showName = true, showUrl = true, onSave, onCancel }) {
  const panel = document.createElement("section");
  panel.className = "panel";

  const card = document.createElement("form");
  card.className = "card";
  card.innerHTML = `
    <h1></h1>
    <p class="description"></p>
    <label>
      Name
      <input name="name" type="text" autocomplete="off" required>
    </label>
    <label>
      Server URL
      <input name="url" type="url" spellcheck="false" autocomplete="url" required>
    </label>
    <div class="actions"></div>
    <p class="muted"></p>
    <p class="error" role="alert"></p>
  `;

  card.querySelector("h1").textContent = title;
  card.querySelector(".description").textContent = description;
  card.elements.name.value = gateway.name || "";
  card.elements.name.disabled = !showName;
  card.elements.name.closest("label").hidden = !showName;
  card.elements.url.value = gateway.url || "http://localhost:4567/";
  card.elements.url.disabled = !showUrl;
  card.elements.url.closest("label").hidden = !showUrl;
  card.querySelector(".muted").textContent = details || "";

  const actions = card.querySelector(".actions");
  const saveButton = document.createElement("button");
  saveButton.type = "submit";
  saveButton.className = "primary";
  saveButton.textContent = saveLabel;
  actions.append(saveButton);

  if (cancelLabel) {
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "secondary";
    cancelButton.textContent = cancelLabel;
    cancelButton.addEventListener("click", onCancel);
    actions.append(cancelButton);
  }

  card.addEventListener("submit", async (event) => {
    event.preventDefault();
    card.querySelector(".error").textContent = "";
    // Adding a server waits for its name: a second click would add it twice, and Cancel wouldn't stop it.
    const buttons = [...actions.children];
    for (const button of buttons) button.disabled = true;

    try {
      await onSave({
        name: card.elements.name.value,
        url: card.elements.url.value
      });
    } catch (error) {
      card.querySelector(".error").textContent = error.message || "Could not save this server.";
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  });

  panel.append(card);
  return panel;
}

function setGatewayUrl(webview, url) {
  webview.dataset.gatewayUrl = url;
  webview.src = url;
}

function sameUrlOrigin(firstUrl, secondUrl) {
  try {
    return new URL(firstUrl).origin === new URL(secondUrl).origin;
  } catch (_error) {
    return false;
  }
}

function retryGatewayUrl(gatewayId, url) {
  const webview = webviews.get(gatewayId);
  if (!webview) return;

  webview.dataset.gatewayUrl = url;
  if (webview.src === url) {
    webview.reload();
  } else {
    webview.src = url;
  }
}

function reloadGateway(gatewayId) {
  const webview = webviews.get(gatewayId);
  if (webview) webview.reload();
}
