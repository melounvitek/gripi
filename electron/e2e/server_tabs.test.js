const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { _electron: electron, expect } = require("@playwright/test");

const root = path.join(__dirname, "..", "..");
let server;
let serverUrl;

test.before(async () => {
  server = http.createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    // The page keeps the keys that reach it, other than modifiers.
    response.end(`<!doctype html><title>${request.url}</title><p>${request.url}</p><script>
      window.keys = [];
      addEventListener("keydown", (event) => { if (!["Control", "Shift"].includes(event.key)) window.keys.push(event.code); });
    </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

// Starts the app with its own settings folder and a server, a page of the test's, for each name.
async function launchDesktop(t, names) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "gripi-desktop-e2e-"));
  const configPath = path.join(userData, "config.json");
  const gateways = names.map((name) => ({ id: name, name, url: `${serverUrl}/${name}` }));
  fs.writeFileSync(configPath, JSON.stringify({ gateways, activeGatewayId: gateways[0].id }));
  const env = { ...process.env };
  delete env.GRIPI_DESKTOP_URL;
  const app = await electron.launch({ args: [root, `--user-data-dir=${userData}`, "--no-sandbox"], env });
  t.after(async () => {
    await app.close();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  const window = await app.firstWindow();
  await expect(window.locator(".tab")).toHaveCount(names.length);
  return {
    app,
    window,
    tab: (name) => window.locator(".tab", { hasText: name }),
    fileMenu: (label) => app.evaluate(({ Menu }, label) => {
      const file = Menu.getApplicationMenu().items.find((item) => item.label === "File");
      file.submenu.items.find((item) => item.label === label).click();
    }, label),
    // Playwright's keys go straight to the page, past the app's handling of keys, so the app gets them as a keyboard's.
    press: (keyCode, modifiers) => app.evaluate(({ webContents }, key) => {
      const focused = webContents.getFocusedWebContents();
      for (const type of ["keyDown", "keyUp"]) focused.sendInputEvent({ type, ...key });
    }, { keyCode, modifiers }),
    savedNames: () => JSON.parse(fs.readFileSync(configPath, "utf8")).gateways.map((gateway) => gateway.name)
  };
}

test("dragging a tab moves its server and saves the order", async (t) => {
  const { window, tab, savedNames } = await launchDesktop(t, ["office", "jb-mac", "jb-devbox"]);

  await tab("jb-devbox").dragTo(tab("office"), { targetPosition: { x: 2, y: 5 } });
  await expect(window.locator(".tab")).toHaveText(["jb-devbox", "office", "jb-mac"]);

  await tab("jb-devbox").dragTo(tab("jb-mac"), { targetPosition: { x: 40, y: 5 } });
  await expect(window.locator(".tab")).toHaveText(["office", "jb-mac", "jb-devbox"]);

  await tab("office").dragTo(tab("jb-mac"), { targetPosition: { x: 40, y: 5 } });
  await expect(window.locator(".tab")).toHaveText(["jb-mac", "office", "jb-devbox"]);
  assert.deepEqual(savedNames(), ["jb-mac", "office", "jb-devbox"]);
  await expect(tab("office")).toHaveClass(/active/);
});

test("ctrl+shift and a number opens that server, and ctrl+shift+tab the one before", async (t) => {
  const { window, tab, press, fileMenu } = await launchDesktop(t, ["office", "jb-mac", "jb-devbox"]);
  await expect(tab("jb-mac")).toHaveAttribute("title", "jb-mac · ctrl+shift+2");
  await expect.poll(() => window.evaluate(() => document.activeElement.tagName)).toBe("WEBVIEW");

  await press("3", ["control", "shift"]);
  await expect(tab("jb-devbox")).toHaveClass(/active/);
  await press("Tab", ["control", "shift"]);
  await expect(tab("jb-mac")).toHaveClass(/active/);
  await press("Tab", ["control", "shift"]);
  await expect(tab("office")).toHaveClass(/active/);
  await press("Tab", ["control", "shift"]);
  await expect(tab("jb-devbox")).toHaveClass(/active/);
  // A page's own Ctrl and a number opens a session, so the server's keys must reach no page.
  const pageKeys = await window.locator("webview").evaluateAll((webviews) => Promise.all(webviews.map((webview) => webview.executeJavaScript("window.keys"))));
  assert.deepEqual(pageKeys, [[], [], []]);

  // In a server's form, the keys go to the app itself, and leave the form.
  await fileMenu("Rename Current Server…");
  await window.locator("input[name=name]").click();
  await press("1", ["control", "shift"]);
  await expect(tab("office")).toHaveClass(/active/);
  await expect(window.locator("input[name=name]")).toHaveCount(0);
  // Ctrl+Tab, which the File menu has too, moves one server.
  await tab("office").focus();
  await press("Tab", ["control"]);
  await expect(tab("jb-mac")).toHaveClass(/active/);
});

test("right-clicking a tab offers to rename, reload, copy, open in a browser or remove its server", async (t) => {
  const { app, window, tab, savedNames, fileMenu } = await launchDesktop(t, ["office", "jb-mac", "jb-devbox"]);
  // A native menu has no page to click in, so the test takes the menu that pops up and clicks its items itself.
  await app.evaluate(({ Menu, shell }) => {
    Menu.prototype.popup = function () {
      globalThis.tabMenu = this;
    };
    shell.openExternal = async (url) => {
      globalThis.openedUrl = url;
    };
  });
  await window.evaluate(() => {
    window.confirm = () => true;
  });
  const choose = async (name, label) => {
    await app.evaluate(() => delete globalThis.tabMenu);
    await tab(name).click({ button: "right" });
    await expect.poll(() => app.evaluate(() => globalThis.tabMenu?.items.map((item) => item.label))).toEqual(["Rename…", "Reload", "Copy URL", "Open in Browser", "", "Remove…"]);
    await app.evaluate((_electron, label) => globalThis.tabMenu.items.find((item) => item.label === label).click(), label);
  };

  await choose("jb-mac", "Copy URL");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), `${serverUrl}/jb-mac`);
  await choose("jb-devbox", "Open in Browser");
  assert.equal(await app.evaluate(() => globalThis.openedUrl), `${serverUrl}/jb-devbox`);
  await expect(tab("office")).toHaveClass(/active/);

  // A server reloads behind an open form, which keeps what was typed.
  await fileMenu("Add Server…");
  await window.locator("input[name=name]").fill("work");
  await window.evaluate(() => {
    const webview = document.querySelector('webview[src$="/jb-devbox"]');
    window.devboxReloaded = false;
    webview.addEventListener("did-finish-load", () => (window.devboxReloaded = true), { once: true });
  });
  await choose("jb-devbox", "Reload");
  // After the app's own handling of the load, whose listener came first.
  await expect.poll(() => window.evaluate(() => window.devboxReloaded)).toBe(true);
  await expect(window.locator("input[name=name]")).toHaveValue("work");
  await window.getByRole("button", { name: "Cancel" }).click();

  await choose("jb-mac", "Rename…");
  await expect(window.locator("input[name=name]")).toHaveValue("jb-mac");
  await window.locator("input[name=name]").fill("mac");
  await window.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(window.locator(".tab")).toHaveText(["office", "mac", "jb-devbox"]);

  await choose("office", "Remove…");
  await expect(window.locator(".tab")).toHaveText(["mac", "jb-devbox"]);
  assert.deepEqual(savedNames(), ["mac", "jb-devbox"]);

  // The File menu's items still act on the open server, which the rename opened.
  await fileMenu("Rename Current Server…");
  await expect(window.locator("input[name=name]")).toHaveValue("mac");
});
