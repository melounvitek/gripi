const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { fetchInstanceName } = require("./instance_name");

// Starts a server that answers each request with the test's handler, and returns the URL of a page on it.
async function serverUrl(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/pi/`;
}

function sendManifest(manifest) {
  return (request, response) => {
    if (request.url !== "/manifest.webmanifest") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type", "application/manifest+json");
    response.end(JSON.stringify(manifest));
  };
}

test("reads the instance name from the server's web app manifest", async (t) => {
  const url = await serverUrl(t, sendManifest({ name: "Gripi (office)", gripi_instance_name: "office" }));

  assert.equal(await fetchInstanceName(url), "office");
});

test("has no name for a server that doesn't tell it", async (t) => {
  const namedServer = await serverUrl(t, sendManifest({ gripi_instance_name: "office" }));
  const redirectingServer = await serverUrl(t, (_request, response) => (
    response.writeHead(302, { Location: new URL("/manifest.webmanifest", namedServer).toString() }).end()
  ));
  const olderServer = await serverUrl(t, sendManifest({ name: "Gripi (office)" }));
  const failingServer = await serverUrl(t, (_request, response) => response.writeHead(500).end());
  const otherServer = await serverUrl(t, (_request, response) => response.end("<!doctype html>"));
  const silentServer = await serverUrl(t, () => {});

  assert.equal(await fetchInstanceName(redirectingServer), "");
  assert.equal(await fetchInstanceName(olderServer), "");
  assert.equal(await fetchInstanceName(failingServer), "");
  assert.equal(await fetchInstanceName(otherServer), "");
  assert.equal(await fetchInstanceName(silentServer, 100), "");
  assert.equal(await fetchInstanceName("not a url"), "");
});
