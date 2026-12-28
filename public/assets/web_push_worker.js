(function installWebPushWorker(scope) {
  const SHOWN_SESSION_TIMEOUT_MS = 1000;

  function notificationSession(url, origin) {
    try {
      return new URL(url || "/", origin).searchParams.get("session") || "";
    } catch (_error) {
      return "";
    }
  }

  // Asks a page which session it shows, which its URL may not name, such as at /, where the installed app starts, or
  // not anymore, such as once a new session got its own key.
  function shownSession(client) {
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const answer = (shown) => {
        clearTimeout(timer);
        port1.close();
        resolve(typeof shown === "string" ? shown : "");
      };
      // A page from before Gripi asked never answers.
      const timer = setTimeout(answer, SHOWN_SESSION_TIMEOUT_MS);
      port1.onmessage = (event) => answer(event.data);
      client.postMessage({ type: "gripi-shown-session" }, [port2]);
    });
  }

  async function targetSessionFocused(data, worker) {
    if (data.type !== "gripi-notification") return false;
    // The URL of a Hermes conversation, or a long one, doesn't name the session, which the notification may.
    const targetSession = data.session || notificationSession(data.url, worker.location.origin);
    if (!targetSession) return false;

    const clientList = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
    const shown = await Promise.all(clientList.filter((client) => client.focused).map(shownSession));
    return shown.includes(targetSession);
  }

  const sudoCountdown = /^gripi-sudo-auto:[a-f0-9]{32}$/;

  scope.gripiDenySudo = async function denySudo(notification, worker) {
    if (!sudoCountdown.test(notification.tag)) return;
    let result = "Denial not confirmed — may have run";
    try {
      const response = await worker.fetch("/sudo/cancel", {
        method: "POST", redirect: "error", body: new URLSearchParams({ id: notification.tag }),
        headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000)
      });
      if (response.status === 409) result = "No longer pending — may have run";
      else if (response.ok && (await response.json()).ok === true) result = "Denied";
    } catch (_error) {}
    await worker.registration.showNotification(notification.title, {
      body: `${result}: ${notification.body}`, tag: notification.tag, data: notification.data,
      icon: notification.icon, badge: notification.badge
    });
  };

  scope.gripiDisplayPushNotification = async function displayPushNotification(data, worker) {
    if (await targetSessionFocused(data, worker)) return false;

    const test = data.type === "gripi-notification-test";
    const title = data.title || "Gripi";
    // Tells apart the notifications of several gateways, which /service-worker.js names.
    await worker.registration.showNotification(worker.gripiInstanceName ? `[${worker.gripiInstanceName}] ${title}` : title, {
      ...(sudoCountdown.test(data.tag) && worker.Notification?.maxActions > 0 ? { actions: [{ action: "deny", title: "Deny" }] } : {}),
      body: data.plain ? data.body : scope.gripiNotificationReplyPreview(data.body || "Notifications are working."),
      tag: data.tag || (test ? "gripi-notification-test" : "gripi-notification"),
      renotify: false,
      icon: "/app-icon.svg",
      badge: "/assets/notification-badge.png",
      data: { url: data.url || (test ? "/notification-test" : "/") }
    });
    return true;
  };
})(globalThis);
