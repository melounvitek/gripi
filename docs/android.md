# Android app architecture

The Android app in `android/` is a Kotlin app with plain Android views and androidx.webkit as its only AndroidX library. It keeps each gateway that it has, a server, loaded in a WebView of its own, and shows one at a time under a line of tabs, like the desktop app's server tabs. Only WebViews of its own keep every server loaded with instant switching, and let the tabs read each server's sidebar as `electron/shell.js` does: a Trusted Web Activity reloads on every switch and can't read the others, and tabs inside the web app would need every server under one domain.

Each server has a WebView profile of its own (`ProfileStore`), like the desktop app's partitions, because the gateway's `gripi_browser` cookie is per host, not per port, so two servers on one host would share their logins otherwise.

WebView differs from Chrome in ways that the app and the page work around, besides those that the code tells of:

- A WebView hidden with `View.GONE` stays `visible` to its page, so the servers behind other tabs keep refreshing their sidebars, and their tabs stay up to date. All turn `hidden` when the app goes to the background.
- `navigator.clipboard.writeText` can fail, and the page's `execCommand("copy")` fallback works.

## Notifications

WebView has no `Notification` or `PushManager`, so the app subscribes through [UnifiedPush](https://unifiedpush.org/), with a distributor such as ntfy, and gives the page the subscription, which the page stores on the gateway as a browser does. The gateway then sends its standard Web Push, encrypted end to end, to the distributor, and needs no push code for the app. Firebase would need a Firebase project and credentials on every gateway.

The page's bell stays the only switch. The app shows every push of Gripi's notification types: the gateway already skips replies in sessions that are read or focused, and the app couldn't tell a push's session reliably, as a completed reply's push has no `session`.

A `gripi-sudo-auto:` notification offers **Deny**. Its immutable action reaches a private receiver, which posts the notification tag to `/sudo/cancel` on the configured server with its WebView profile’s cookies, without following redirects. The gateway still checks ownership. The tag can’t approve a command. The receiver replaces the notification with the outcome, keeping tap-to-open.

## The bridge

`public/assets/web_push.js` is the page's side of the bridge, and `Push.kt` the app's. The app adds `window.gripiAndroid` with `WebViewCompat.addWebMessageListener`, for the server's exact origin and the main frame only, whereas `addJavascriptInterface` would give it to every frame of any origin. It is a bridge of its own rather than the desktop app's `gripiElectron`, which would bring the desktop's update banner and `window.open` with it.

The page sends JSON strings with `gripiAndroid.postMessage`, and gets the app's as `message` events on `gripiAndroid`. Its requests carry an integer `id`, which the answer repeats:

- `{ "id": 1, "type": "push-enable", "vapidKey": "…" }`, with the `public_key` of `GET /web-push/config`, may show Android's permission prompt, the distributor picker or the app's ntfy help, and is answered once registered, which can take seconds. The page gives up after 60 seconds, so the app answers one still waiting after 59 with `failed`, and sends a registration that comes later as an event.
- `{ "id": 2, "type": "push-subscription" }` shows nothing and is answered at once, as the page holds back other bell actions until then. The page sends it on every load, since the app can only send events to a page that has sent it something.
- `{ "id": 3, "type": "push-disable" }` unregisters on the phone only, after the page's own `DELETE /web-push/subscription`.

The answers are `{ "id": 1, "subscription": { "endpoint": "…", "keys": { "p256dh": "…", "auth": "…" } } }`, with `null` for `push-subscription` while notifications are off, `{ "id": 3, "ok": true }` for `push-disable`, or `{ "id": 1, "error": "no-distributor" | "blocked" | "failed" }`. Only the page on screen can have the app show a prompt or its help, so the app answers `push-enable` from another one with `failed`. Clicking a blocked bell sends `push-enable` again, and the app then shows its help with a link to its notification settings, as Android stops asking after two denials.

Events have no `id`: `{ "type": "push-subscription-changed", "subscription": { … } | null, "previous": { "endpoint": "…" } | null }`. The page `PUT`s `subscription` and `DELETE`s `previous`; `null` for `subscription`, when the distributor dropped the registration, turns the bell off. So that the page needn't guard against races:

- While a `push-enable` is pending, the app sends no events for its server, and answers it with the final state, right after an event if the server's pages stored another endpoint.
- `previous` is the endpoint that the app last gave any of the server's pages. A page loaded since may not know it, as when the distributor changed it while no page was there, so the app sends that event right before its answer to `push-subscription` or `push-enable`.
- Events come in the order of the changes, and answers in the order of the requests.
- While Android blocks the app's notifications, an event with a new subscription waits until the page asks again.
