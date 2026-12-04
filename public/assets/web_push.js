const NOTIFICATIONS_DISABLED_KEY = "gripi:notifications-disabled";
// The Android app may first show Android's permission prompt, a distributor picker or its own help.
const BRIDGE_TIMEOUT = 60_000;

export class WebPushController {
  constructor(windowObject = window, navigatorObject = navigator, fetchFunction = windowObject.fetch.bind(windowObject), changed = () => {}) {
    this.window = windowObject;
    this.navigator = navigatorObject;
    this.fetch = fetchFunction;
    this.changed = changed;
    this.preparation = null;
    this.active = false;
    this.generation = 0;
    this.mutations = Promise.resolve();
    // Android's WebView has no PushManager. The Android app subscribes through UnifiedPush instead and gives the page
    // its subscription through this bridge.
    this.bridge = windowObject.gripiAndroid || null;
    this.bridgeRequests = new Map();
    this.bridgeRequestId = 0;
    this.lastAnswerId = 0;
    this.blocked = false;
    this.storedEndpoint = null;
    this.bridge?.addEventListener("message", (event) => this.bridgeMessage(JSON.parse(event.data)));
  }

  available() {
    return Boolean(this.bridge) || ("Notification" in this.window && "serviceWorker" in this.navigator && "PushManager" in this.window);
  }

  enabled() {
    return this.active;
  }

  prepare() {
    if (!this.available()) return Promise.resolve(null);
    if (this.preparation) return this.preparation;

    const attempt = Promise.all([
      this.bridge ? null : this.navigator.serviceWorker.register("/service-worker.js").then(() => this.navigator.serviceWorker.ready),
      this.fetchJSON("/web-push/config")
    ]).then(([registration, config]) => ({ registration, publicKey: config.public_key }));
    const retryable = attempt.catch((error) => {
      if (this.preparation === retryable) this.preparation = null;
      throw error;
    });
    this.preparation = retryable;
    return retryable;
  }

  reconcile() {
    const generation = ++this.generation;
    return this.mutate(() => this.reconcileGeneration(generation));
  }

  async reconcileGeneration(generation) {
    if (this.bridge) {
      // The app can only send events to a page that has sent it something, so this asks even with the bell off.
      const { subscription } = await this.bridgeRequest({ type: "push-subscription" });
      return this.storeBridgeSubscription(generation, subscription);
    }
    if (!this.available() || this.disabled() || this.window.Notification.permission !== "granted") {
      if (generation === this.generation) this.active = false;
      return false;
    }

    const prepared = await this.prepare();
    if (generation !== this.generation) return false;
    const subscription = await this.currentOrNewSubscription(prepared);
    if (generation !== this.generation) {
      if (this.disabled()) await this.remove(subscription).catch(() => {});
      return false;
    }
    await this.store(subscription);
    if (generation !== this.generation) {
      if (this.disabled()) await this.remove(subscription).catch(() => {});
      return false;
    }
    this.active = true;
    return true;
  }

  async enable() {
    if (!this.available()) return false;

    const generation = ++this.generation;
    this.window.localStorage.removeItem(NOTIFICATIONS_DISABLED_KEY);
    if (this.bridge) {
      return this.mutate(async () => {
        const { publicKey } = await this.prepare();
        const { subscription } = await this.bridgeRequest({ type: "push-enable", vapidKey: publicKey });
        // The app may answer with a new endpoint while an earlier one is active, and sends no event for that.
        const replaced = this.active && this.storedEndpoint;
        const enabled = await this.storeBridgeSubscription(generation, subscription);
        if (replaced && this.storedEndpoint !== replaced) await this.deleteSubscription(replaced).catch(() => {});
        return enabled;
      });
    }
    const permission = this.window.Notification.permission === "default"
      ? await this.window.Notification.requestPermission()
      : this.window.Notification.permission;
    if (permission !== "granted" || generation !== this.generation) {
      if (generation === this.generation) this.active = false;
      return false;
    }

    return this.mutate(() => this.reconcileGeneration(generation));
  }

  async disable() {
    ++this.generation;
    this.window.localStorage.setItem(NOTIFICATIONS_DISABLED_KEY, "true");
    this.active = false;
    if (!this.available()) return;

    return this.mutate(async () => {
      if (this.bridge) {
        try {
          if (this.storedEndpoint) await this.deleteSubscription(this.storedEndpoint);
        } finally {
          await this.bridgeRequest({ type: "push-disable" });
        }
        return;
      }
      let registration = null;
      try {
        registration = await this.navigator.serviceWorker.getRegistration("/");
      } catch (_error) {
        return;
      }
      const subscription = await registration?.pushManager?.getSubscription();
      if (!subscription) return;
      await this.remove(subscription);
    });
  }

  mutate(operation) {
    const result = this.mutations.catch(() => {}).then(operation);
    this.mutations = result.catch(() => {});
    return result;
  }

  disabled() {
    return this.window.localStorage.getItem(NOTIFICATIONS_DISABLED_KEY) === "true";
  }

  async currentOrNewSubscription({ registration, publicKey }) {
    let subscription = await registration.pushManager.getSubscription();
    const applicationServerKey = decodeApplicationServerKey(publicKey);
    if (subscription && !subscriptionUsesKey(subscription, applicationServerKey)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    return subscription;
  }

  async remove(subscription) {
    try {
      await this.deleteSubscription(subscription.endpoint);
    } finally {
      await subscription.unsubscribe();
    }
  }

  async deleteSubscription(endpoint) {
    await this.fetchOK("/web-push/subscription", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint })
    });
  }

  async store(subscription) {
    await this.fetchOK("/web-push/subscription", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(subscription)
    });
  }

  async storeBridgeSubscription(generation, subscription) {
    if (generation !== this.generation) return false;
    if (!subscription || this.disabled()) {
      this.active = false;
      return false;
    }
    await this.store(subscription);
    this.storedEndpoint = subscription.endpoint;
    if (generation !== this.generation) return false;
    this.active = true;
    return true;
  }

  bridgeRequest(request) {
    const id = ++this.bridgeRequestId;
    return new Promise((resolve, reject) => {
      const timeout = this.window.setTimeout(() => {
        this.bridgeRequests.delete(id);
        reject(new Error(`The Gripi app did not answer ${request.type}`));
      }, BRIDGE_TIMEOUT);
      this.bridgeRequests.set(id, (answer) => {
        this.window.clearTimeout(timeout);
        this.bridgeRequests.delete(id);
        this.blocked = answer.error === "blocked";
        // The bell shows blocked notifications, and the app explains a missing distributor itself.
        if (answer.error && answer.error !== "blocked" && answer.error !== "no-distributor") {
          reject(new Error(`The Gripi app's ${request.type} failed (${answer.error})`));
        } else {
          this.lastAnswerId = id;
          resolve(answer);
        }
      });
      this.bridge.postMessage(JSON.stringify({ id, ...request }));
    });
  }

  bridgeMessage(message) {
    if (message.id) {
      this.bridgeRequests.get(message.id)?.(message);
    } else if (message.type === "push-subscription-changed") {
      const generation = this.generation;
      const answerId = this.lastAnswerId;
      this.mutate(async () => {
        // The app sends in order, so an answer that arrived after this event is newer than it, and may have given its
        // previous endpoint back.
        const current = answerId === this.lastAnswerId;
        if (current) {
          if (message.subscription) this.blocked = false;
          await this.storeBridgeSubscription(generation, message.subscription).catch(() => {
            if (generation === this.generation) this.active = false;
          });
          this.changed(this.active);
        }
        if (message.previous && (current || message.previous.endpoint !== this.storedEndpoint)) {
          await this.deleteSubscription(message.previous.endpoint);
        }
      }).catch(() => {});
    }
  }

  async fetchJSON(url) {
    const response = await this.fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Web Push setup failed (${response.status})`);
    return response.json();
  }

  async fetchOK(url, options) {
    const response = await this.fetch(url, options);
    if (!response.ok) throw new Error(`Web Push request failed (${response.status})`);
    return response;
  }
}

export function decodeApplicationServerKey(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const decoded = atob(padded);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function subscriptionUsesKey(subscription, expected) {
  const configured = subscription.options?.applicationServerKey;
  if (!configured) return true;
  const actual = new Uint8Array(configured);
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}
