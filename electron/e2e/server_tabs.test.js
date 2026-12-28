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
// The attributes of a page's sidebar, by its path.
const sidebars = {};
// The web app manifest of the test's server, or a promise of it.
let manifest = {};

test.before(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/manifest.webmanifest") {
      response.setHeader("Content-Type", "application/manifest+json");
      Promise.resolve(manifest).then((body) => response.end(JSON.stringify(body)));
      return;
    }
    response.setHeader("Content-Type", "text/html");
    if (request.url === "/links") {
      response.end(`<!doctype html><div class="message-body message-body--markdown">
        <a href="https://example.test/guide?q=1#start" target="_blank">Read <strong>this guide</strong></a>
        <p><a href="/session" target="_blank">Open session</a></p>
        <a href="mailto:test@example.test">Email</a>
        <aside class="session-row" oncontextmenu="event.preventDefault()"><a href="/sidebar">Sidebar</a></aside>
      </div>`);
      return;
    }
    // The page keeps the keys that reach it, other than modifiers.
    response.end(`<!doctype html><title>${request.url}</title><p>${request.url}</p><aside class="session-sidebar" ${sidebars[request.url] || ""}></aside><script>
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

// Playwright sees the webview but not the elements inside it.
async function linkPosition(view, selector) {
  return view.evaluate((webview, selector) => webview.executeJavaScript(`(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`), selector);
}

async function openSessionWithLiveLink(app, view) {
  const opened = app.waitForEvent("window");
  await view.click({ position: await linkPosition(view, "p a") });
  const popup = await opened;
  await popup.waitForURL(`${serverUrl}/session`);
  await popup.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<a href="/live">Live link</a>'));
  return popup;
}

test("hovering a history or live link previews its destination until the pointer leaves, also in a session window", async (t) => {
  const { app, window } = await launchDesktop(t, ["links", "office"]);
  const view = window.locator('webview[src$="/links"]');
  const preview = () => view.evaluate((webview) => webview.executeJavaScript('document.querySelector(".gripi-link-preview")?.innerText'));
  await view.hover({ position: await linkPosition(view, "strong") });
  await expect.poll(preview).toBe("https://example.test/guide?q=1#start");
  await view.hover({ position: await linkPosition(view, 'a[href^="mailto:"]') });
  await expect.poll(preview).toBeFalsy();

  const popup = await openSessionWithLiveLink(app, view);
  await popup.getByText("Live link").hover();
  const status = popup.locator(".gripi-link-preview");
  await expect(status).toHaveText(`${serverUrl}/live`);
  await expect(status).toHaveCSS("pointer-events", "none");
  const box = await status.boundingBox();
  assert.equal(box.x, 0);
  assert.equal(box.y + box.height, await popup.evaluate(() => innerHeight));
  await popup.mouse.move(1, 1);
  await expect(status).toBeHidden();
});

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

test("a tab shows Pi's spinner while a session on its server works, and its name in bold while one has an unread reply", async (t) => {
  Object.assign(sidebars, {
    "/office": 'data-unread-session-count="0" data-sessions-working',
    "/jb-mac": 'data-unread-session-count="2"',
    "/jb-devbox": 'data-unread-session-count="0" data-current-session-unread',
    "/work": 'data-unread-session-count="0"'
  });
  t.after(() => Object.keys(sidebars).forEach((key) => delete sidebars[key]));
  const { window, tab } = await launchDesktop(t, ["office", "jb-mac", "jb-devbox", "work"]);
  const bold = (name) => expect(tab(name)).toHaveCSS("font-weight", "700");
  const notBold = (name) => expect(tab(name)).toHaveCSS("font-weight", "400");
  const spinner = (name) => tab(name).locator(".tab-spinner");

  await expect(spinner("office")).toBeVisible();
  await expect(tab("office")).toHaveAttribute("title", "office · Pi is working · ctrl+shift+1");
  await notBold("office");
  await bold("jb-mac");
  await bold("jb-devbox");
  await expect(tab("jb-devbox")).toHaveAttribute("title", "jb-devbox · unread · ctrl+shift+3");
  await notBold("work");
  await expect(spinner("work")).toHaveCount(0);

  // The open session's reply shows on its server's page, which then reads it, so the tab in front leaves it out.
  await tab("jb-devbox").click();
  await notBold("jb-devbox");
  // Another session's reply still shows on the tab in front.
  await tab("jb-mac").click();
  await bold("jb-mac");

  // A server's page refreshes its sidebar by itself, which its tab catches up with.
  await window.locator('webview[src$="/office"]').evaluate((webview) => webview.executeJavaScript(`
    document.querySelector(".session-sidebar").removeAttribute("data-sessions-working");
    document.querySelector(".session-sidebar").dataset.unreadSessionCount = "1";
  `));
  await expect(spinner("office")).toHaveCount(0, { timeout: 10_000 });
  await bold("office");
  await expect(tab("office")).toHaveAttribute("title", "office · unread · ctrl+shift+1");
});

test("a server's notification starts with the name of its tab, also from a tab in the background", async (t) => {
  const { app, window } = await launchDesktop(t, ["office", "jb-mac"]);
  await app.evaluate(({ Notification }) => {
    globalThis.shownTitles = [];
    Notification.isSupported = () => true;
    Notification.prototype.show = function () { globalThis.shownTitles.push(this.title); };
  });

  await window.locator('webview[src$="/jb-mac"]').evaluate((webview) => webview.executeJavaScript(
    `window.gripiElectron.showNotification({ title: "Fix tests", body: "Done" })`
  ));

  assert.deepEqual(await app.evaluate(() => globalThis.shownTitles), ["[jb-mac] Fix tests"]);
});

test("a server added by its URL alone is named after its instance name, or its address when the server doesn't tell it", async (t) => {
  let tellName;
  manifest = new Promise((resolve) => (tellName = resolve));
  t.after(() => (manifest = {}));
  const { window, tab, savedNames, fileMenu } = await launchDesktop(t, ["office", "jb-mac"]);
  const addServer = async (url) => {
    await fileMenu("Add Server…");
    await expect(window.locator("input[name=name]")).toBeHidden();
    await window.locator("input[name=url]").fill(url);
    // A click can land in a server view that is still attaching behind the form, while Enter goes to the field.
    await window.locator("input[name=url]").press("Enter");
  };

  await addServer(`${serverUrl}/devbox`);
  await expect(window.getByRole("button", { name: "Add and Open" })).toBeDisabled();
  // While it waits for the name, the form can be neither sent again, opened anew nor cancelled.
  await fileMenu("Add Server…");
  await expect(window.getByRole("button", { name: "Add and Open" })).toBeDisabled();
  await expect(window.getByRole("button", { name: "Cancel" })).toBeDisabled();
  tellName({ name: "Gripi (devbox)", gripi_instance_name: "devbox" });
  await expect(window.locator(".tab")).toHaveText(["office", "jb-mac", "devbox"]);
  await expect(tab("devbox")).toHaveClass(/active/);

  // A server older than the name in its manifest.
  manifest = { name: "Gripi (old)" };
  await addServer(`${serverUrl}/old`);
  const address = new URL(serverUrl).host;
  await expect(window.locator(".tab")).toHaveText(["office", "jb-mac", "devbox", address]);
  assert.deepEqual(savedNames(), ["office", "jb-mac", "devbox", address]);
});

// A native menu has no page to click in, so take the menu that pops up and click its items directly.
async function captureMenus(app) {
  await app.evaluate(({ Menu, shell }) => {
    globalThis.menuCount = 0;
    Menu.prototype.popup = function ({ window }) {
      globalThis.menuCount++;
      globalThis.menu = this;
      globalThis.menuWindow = window.webContents.getURL();
    };
    shell.openExternal = async (url) => {
      globalThis.openedUrl = url;
    };
  });
  return (label) => app.evaluate((_electron, label) => globalThis.menu.items.find((item) => item.label === label).click(), label);
}

test("right-clicking web links opens a native menu in tabs and session windows without intercepting left-clicks", async (t) => {
  const { app, window } = await launchDesktop(t, ["links", "office"]);
  const choose = await captureMenus(app);
  const view = window.locator('webview[src$="/links"]');
  const rightClick = async (selector) => view.click({ button: "right", position: await linkPosition(view, selector) });
  await rightClick("aside a");
  await rightClick('a[href^="mailto:"]');
  await rightClick("strong");
  await expect.poll(() => app.evaluate(() => globalThis.menu?.items.map((item) => item.label))).toEqual(["Open in Browser", "Copy URL", "Copy Link Text"]);
  assert.equal(await app.evaluate(() => globalThis.menuCount), 1);
  assert.equal(await app.evaluate(() => globalThis.menuWindow), window.url());
  await choose("Copy URL");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "https://example.test/guide?q=1#start");
  await choose("Copy Link Text");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "Read this guide");
  await choose("Open in Browser");
  assert.equal(await app.evaluate(() => globalThis.openedUrl), "https://example.test/guide?q=1#start");

  await app.evaluate(() => delete globalThis.openedUrl);
  await view.click({ position: await linkPosition(view, "strong") });
  await expect.poll(() => app.evaluate(() => globalThis.openedUrl)).toBe("https://example.test/guide?q=1#start");

  const popup = await openSessionWithLiveLink(app, view);
  await popup.getByText("Live link").click({ button: "right" });
  await expect.poll(() => app.evaluate(() => globalThis.menuWindow)).toBe(popup.url());
  await choose("Copy URL");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), `${serverUrl}/live`);
});

test("right-clicking a tab offers to rename, reload, copy, open in a browser or remove its server", async (t) => {
  const { app, window, tab, savedNames, fileMenu } = await launchDesktop(t, ["office", "jb-mac", "jb-devbox"]);
  const clickItem = await captureMenus(app);
  await window.evaluate(() => {
    window.confirm = () => true;
  });
  const choose = async (name, label) => {
    await app.evaluate(() => delete globalThis.menu);
    await tab(name).click({ button: "right" });
    await expect.poll(() => app.evaluate(() => globalThis.menu?.items.map((item) => item.label))).toEqual(["Rename…", "Reload", "Copy URL", "Open in Browser", "", "Remove…"]);
    await clickItem(label);
  };

  await choose("jb-mac", "Copy URL");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), `${serverUrl}/jb-mac`);
  await choose("jb-devbox", "Open in Browser");
  assert.equal(await app.evaluate(() => globalThis.openedUrl), `${serverUrl}/jb-devbox`);
  await expect(tab("office")).toHaveClass(/active/);

  // A server reloads behind an open form, which keeps what was typed.
  await fileMenu("Add Server…");
  await window.locator("input[name=url]").fill(`${serverUrl}/work`);
  await window.evaluate(() => {
    const webview = document.querySelector('webview[src$="/jb-devbox"]');
    window.devboxReloaded = false;
    webview.addEventListener("did-finish-load", () => (window.devboxReloaded = true), { once: true });
  });
  await choose("jb-devbox", "Reload");
  // After the app's own handling of the load, whose listener came first.
  await expect.poll(() => window.evaluate(() => window.devboxReloaded)).toBe(true);
  await expect(window.locator("input[name=url]")).toHaveValue(`${serverUrl}/work`);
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
