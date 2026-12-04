// The instance name that a Gripi server tells in its web app manifest, or "" when it doesn't tell it in time.
// It follows no redirect, which could lead to another server.
async function fetchInstanceName(gatewayUrl, timeout = 3000) {
  try {
    const response = await fetch(new URL("/manifest.webmanifest", gatewayUrl), { redirect: "error", signal: AbortSignal.timeout(timeout) });
    if (!response.ok) return "";

    const name = (await response.json()).gripi_instance_name;
    return typeof name === "string" ? name : "";
  } catch (_error) {
    return "";
  }
}

module.exports = { fetchInstanceName };
