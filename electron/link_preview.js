const { ipcRenderer } = require("electron");

const preview = document.createElement("div");
preview.className = "gripi-link-preview";
preview.style.cssText = `
  position: fixed; bottom: 0; left: 0; z-index: 210; pointer-events: none;
  max-width: 100vw; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  padding: 2px 6px; font: 12px/1.4 var(--mono, monospace);
  background: var(--panel-soft, #282832); color: var(--copy, #d4d4d4d9);
`;

ipcRenderer.on("gateway:link-preview", (_event, url) => {
  preview.textContent = url;
  if (url) document.body.append(preview);
  else preview.remove();
});
