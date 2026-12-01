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
    response.end(`<!doctype html><title>${request.url}</title><p>${request.url}</p>`);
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
