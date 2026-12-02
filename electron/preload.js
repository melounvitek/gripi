const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gripiDesktop", {
  activateGateway: (id) => ipcRenderer.invoke("gateway-config:activate", id),
  addGateway: (gateway) => ipcRenderer.invoke("gateway-config:add-gateway", gateway),
  getGatewayConfig: () => ipcRenderer.invoke("gateway-config:get"),
  moveGateway: (id, targetId, after) => ipcRenderer.invoke("gateway-config:move-gateway", id, targetId, after),
  onAddGatewayRequested: (callback) => {
    ipcRenderer.on("gateway:add-requested", callback);
  },
  onCommandPaletteRequested: (callback) => {
    ipcRenderer.on("gateway:command-palette-requested", (_event) => callback());
  },
  onFindInSessionRequested: (callback) => {
    ipcRenderer.on("gateway:find-in-session-requested", (_event) => callback());
  },
  onFindInSessionNavigationRequested: (callback) => {
    ipcRenderer.on("gateway:find-in-session-navigation-requested", (_event, direction) => callback(direction));
  },
  onGatewayActivationRequested: (callback) => {
    ipcRenderer.on("gateway:activate-requested", (_event, id) => callback(id));
  },
  onGatewayPositionRequested: (callback) => {
    ipcRenderer.on("gateway:activate-position-requested", (_event, position) => callback(position));
  },
  onNewSessionRequested: (callback) => {
    ipcRenderer.on("gateway:new-session-requested", callback);
  },
  onScratchSessionRequested: (callback) => {
    ipcRenderer.on("gateway:scratch-session-requested", callback);
  },
  onNextGatewayRequested: (callback) => {
    ipcRenderer.on("gateway:activate-next-requested", (_event, step) => callback(step));
  },
  onReloadGatewayRequested: (callback) => {
    ipcRenderer.on("gateway:reload-requested", (_event, id) => callback(id));
  },
  onRemoveGatewayRequested: (callback) => {
    ipcRenderer.on("gateway:remove-requested", (_event, id) => callback(id));
  },
  onRenameGatewayRequested: (callback) => {
    ipcRenderer.on("gateway:rename-requested", (_event, id) => callback(id));
  },
  onSearchSessionsRequested: (callback) => {
    ipcRenderer.on("gateway:search-sessions-requested", (_event, gatewayId) => callback(gatewayId));
  },
  removeGateway: (id) => ipcRenderer.invoke("gateway-config:remove-gateway", id),
  saveGateway: (gateway) => ipcRenderer.invoke("gateway-config:save-gateway", gateway),
  showGatewayMenu: (id) => ipcRenderer.send("gateway-tab:show-menu", id)
});
