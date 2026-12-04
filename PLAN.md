# Android app

A Gripi app for Android that keeps several Gripi servers loaded in one place, like the desktop app's server tabs, with notifications that keep working when the app is closed.

iPhone is out of scope. PC access (`gripi pc`) stays desktop-only.

## Status

- [x] Proof of concept, on Vít's phone since 2026-12-04 (throwaway, `~/Work/gripi-android-poc/`, not in this repo)
- [x] Plan reviewed with sol (session `android-plan-consult-1`)
- [x] Open decisions answered (below)
- [x] Round 1: tabs and servers
- [x] Round 2: notifications
- [x] Round 3: release and docs
- [ ] Cleanup done, this file deleted

## What the proof of concept showed

- Several servers stay loaded in one app, each in its own WebView, and switching is instant.
- Working/unread on the tabs works by reading the sidebar's `data-sessions-working`, `data-unread-session-count` and `data-current-session-unread`, as `electron/shell.js` does.
- Login approval, the page and the composer work inside WebView.
- Notifications work through UnifiedPush with the ntfy app, without changes on the servers. The app registers with ntfy, then `PUT /web-push/subscription` sends the ntfy endpoint and the app's Web Push keys from inside the logged-in page. The gateway's standard Web Push, encrypted end to end, arrives decrypted in the app (`org.unifiedpush.android:connector`).
- Tapping a notification opens the right server and session.

Found on the way, checked in the emulator:

- WebView has no `Notification` or `PushManager`, so the page's bell sends users to `/notification-test`, which can't work.
- `window.open` returns a window object but shows nothing, so session windows and the Hermes pop-out fail silently.
- `navigator.clipboard.writeText` can fail; Gripi's `execCommand("copy")` fallback works.
- Session exports download through a `blob:` URL, which WebView's `DownloadListener` can't fetch.
- WebViews hidden with `View.GONE` stay `visible` to the page, so their sidebars keep refreshing and the tabs' status stays fresh. All turn `hidden` when the app goes to the background.
- The WebView in front has no focus until it's touched (`document.hasFocus()` is false). Then the page asks with `mark_read=0` and reports no focus, so the gateway would notify about the session on screen.
- A `View` with `MATCH_PARENT` width inside a `WRAP_CONTENT` parent takes the whole width (the PoC's first tab bar bug).

## Decisions

### Made

- **Native Kotlin app with one WebView per server.** It is the only way to keep all servers loaded with instant switching. A Chrome-based app (Trusted Web Activity) reloads on every switch and can't read other servers' state. Server tabs inside the web app (iframes) need every server under one domain.
- **Notifications through UnifiedPush.** Android WebView has no Web Push, and Firebase would need a Firebase project and credentials on every server. Users install a UnifiedPush distributor once, and we point them to ntfy. The gateway needs no new push code, since it already sends standard Web Push to any HTTPS endpoint (`internal/push/subscription.go`).
- **The page's bell stays the only notification switch.** In the app it works through a small bridge, `window.gripiAndroid`, which only does push. There are no separate switches in the app, so there aren't two places to turn notifications on.
- **The bridge is added with `WebViewCompat.addWebMessageListener`** (androidx.webkit), for the server's exact origin and the main frame only, not with `addJavascriptInterface`, which every frame of any origin could call. A bridge of its own rather than `gripiElectron`, which would bring the desktop update banner and the desktop `window.open` assumptions with it.
- **One WebView profile per server** (androidx.webkit `ProfileStore`), like the desktop app's `persist:gripi-<id>` partitions. Two of Vít's servers share a host with different ports (`gripi-office…:443` and `:8443`), and `gripi_browser` cookies are per host, not per port (`internal/server/browser_access.go:300`). Removing a server also removes its login with its profile. Check `MULTI_PROFILE` and `WEB_MESSAGE_LISTENER` support separately; set the profile right after creating the WebView, then add the listener, then load.
- **One Servers list for managing servers**: ↑ ↓ to reorder, tap to edit, rename or remove, + Add server. No drag and no long-press menu. `⋮` has Reload and Servers.
- **Add server asks only for the URL**, as Vít asked after round 3. The app names the server after the `gripi_instance_name` in its `/manifest.webmanifest`, which needs no login (added on `feat/server_name_from_instance`), and else after the start of the hostname (`gripi-office` for `gripi-office.tail8fd8b2.ts.net`), as for older servers. It doesn't parse `short_name`. Edit changes the URL and the name, and an empty name there becomes the start of the hostname.
- **Editing a server's URL to another origin counts as remove and add**: its notifications are turned off on the old server first, and it gets a new profile.
- **http servers are allowed**, as in the desktop app. Tailscale already encrypts them, and the instrumented tests need a plain local stub server. The microphone needs HTTPS, which the form says.
- **Notification bodies go through a Kotlin port of `public/assets/notification_preview.js`.** sol suggested plain text to save work; declined, because reply bodies are raw Markdown (`internal/agent/session.go:134`) and notifications are read many times a day. The port is about 130 lines, with the same test cases as the JavaScript tests.
- **No notification filtering in the app.** The gateway already skips replies for read or focused sessions. Completion payloads have no `session`, and Hermes falls back to `/hermes`, so the app can't tell reliably anyway.
- **The tab line is at the top** (mockup A in `tmp/android-mockups/tabbar.png`), like the desktop app and the PoC: it stays visible with the keyboard open, and switching is one tap. Tabs share the width; `⋮` sits at its right end.
- **Plain Android views, no Jetpack Compose or AppCompat.** androidx.webkit is the only AndroidX library.
- **`targetSdk 36`, edge to edge**, with system bar, cutout and keyboard insets applied once as padding around the content, so the WebView shrinks above the keyboard.
- **`minSdk 30`** (Android 11).
- **App ID `dev.gripi.android`, name "Gripi"**, next to the desktop app's `dev.gripi.desktop`.
- **Code in `android/`**, next to `electron/`. Java comes from `android/.mise.toml`, so `mise install` on a gateway doesn't download a JDK. The Android SDK comes from a setup script, since mise doesn't provide it.
- **Releases are signed APKs on GitHub releases**, built by a workflow when a tag `android-v<N>` is pushed, with `versionCode` N. The gateway's update check and an out-of-date notice come later.
- **Instrumented tests run locally** (`mise run android-e2e` against the emulator) before merging, not in CI yet; CI runs unit tests, lint and the build. Emulator CI is slow and flaky to keep up; adding it later is easy.

### Answered

- [x] **Tab line:** A, at the top. Server management: `tmp/android-mockups/servers.png`.
- [x] **Signing key:** in round 3, the agent creates it on gripi-office, adds it to the repo's GitHub Actions secrets with `gh`, and leaves the key file and password for Vít to save in Bitwarden, then deletes them from the machine. Losing it means everyone must uninstall, losing their logins, to update.

## How it works

### Servers and tabs

- Saved in the app's private storage as `{ servers: [{ id, name, url }], activeId }`, normalized like `electron/gateway_config.js`: http(s) only, a trailing `/`, a missing name filled in.
- With no servers, the app opens Add server.
- Every server has a WebView that loads at start and stays loaded. Switching only changes which one is visible, and gives it focus, so the page reports the session on screen as focused.
- Servers not in front load with `mark_read=0`, so starting the app doesn't mark their open sessions read (`internal/server/views.go:349`).
- The tab line shows every server; tabs share the width, and it scrolls when more don't fit.
- Activity polls every 5 s and after each load, like `electron/shell.js`. Unread on the tab in front counts only the other sessions.
- A main-frame load error shows "<name> is not reachable" with Retry and Edit, as the desktop app's offline panel does.
- Back goes back in the WebView's history, else moves the app to the background, keeping the servers loaded.
- If Android kills a WebView's renderer (`onRenderProcessGone`), the app recreates that WebView instead of crashing.
- After Android ends the app, it opens on the server that was in front.
- Removing a server asks first, turns its notifications off (best effort), unregisters its UnifiedPush instance, destroys its WebView and deletes its profile. If deleting fails, it retries on the next start.

### Navigation

- Links within a server's origin stay in its WebView. Links to another configured server switch to its tab. Everything else, including `target=_blank` links, opens in the browser.
- Cloudflare Access logins (`https://*.cloudflareaccess.com`) stay in the WebView, as in `electron/navigation.js`.
- `window.open` for the server's origin loads in the server's own WebView instead of failing silently.
- A `blob:` download, such as a session export, says that exports work in a browser for now.
- Image uploads use Android's file picker; the microphone asks for Android's permission and is granted for the server's origin only.

### Notifications

The bridge contract, which the app and the page both follow:

- **Transport:** the app adds `window.gripiAndroid` with `WebViewCompat.addWebMessageListener`, for the server's exact origin and the main frame only. The page sends with `gripiAndroid.postMessage(string)`; the app's messages arrive as `message` events on `gripiAndroid` (`gripiAndroid.addEventListener("message", (event) => event.data)`). Every message is a JSON string.
- **Requests** from the page carry an integer `id`:
  - `{ "id": 1, "type": "push-enable", "vapidKey": "<public_key from GET /web-push/config>" }` may show Android's permission prompt, its distributor picker or the app's ntfy help, and answers once registered, which can take seconds. The page gives up after 60 s.
  - `{ "id": 2, "type": "push-subscription" }` never shows anything.
  - `{ "id": 3, "type": "push-disable" }` unregisters on the device only. The page sends `DELETE /web-push/subscription` itself first.
- **Answers** from the app carry the request's `id`:
  - `{ "id": 1, "subscription": { "endpoint": "https://…", "keys": { "p256dh": "…", "auth": "…" } } }` for `push-enable` and `push-subscription`; for `push-subscription`, `subscription` is `null` when notifications are off.
  - `{ "id": 3, "ok": true }` for `push-disable`.
  - `{ "id": 1, "error": "no-distributor" | "blocked" | "failed" }` for any of them.
- **Events** from the app have no `id`: `{ "type": "push-subscription-changed", "subscription": { endpoint, keys } | null, "previous": { "endpoint": "…" } | null }`. On a new endpoint, the page `PUT`s `subscription` and `DELETE`s `previous`. On a dropped registration, `subscription` is `null`: the page `DELETE`s `previous` and shows the bell off.
- The app can only send events to a page that has sent it a message, so the page sends `push-subscription` on every load. The app answers `push-subscription` at once, since the page holds back other bell actions until then.
- **Ordering guarantees from the app**, so the page needn't defend against more races:
  - While a `push-enable` is pending, the app sends no `push-subscription-changed` events for that server; it answers the request with the final state instead, right after an event if the server's pages stored another endpoint.
  - An event's `previous` is always the endpoint the app last gave the server's pages, in an answer or an event, or `null`. A page loaded since may not have it, as when the distributor dropped the registration, or gave a new endpoint, while no page was there; the app then sends the event right before its answer to `push-subscription` or `push-enable`, and the page deletes `previous` all the same.
  - The app sends events in the order the changes happened, and answers requests in the order received.
  - While Android blocks the app's notifications, the app holds back events with a new subscription until the page asks again.
- **Late registration:** the app answers a `push-enable` still waiting after 59 s with `failed`, before the page gives up. If the registration finishes later, the app sends `push-subscription-changed`, and the page stores it.
- Only the page on screen can have the app ask for Android's permission or show its help; the app answers `push-enable` from another one with `failed`.
- **Blocked:** clicking a blocked bell sends `push-enable` again, so the app then shows its help with a link to the app's notification settings, since Android stops prompting after two denials. With `no-distributor`, the app's ntfy help is the only explanation the user sees.

- **The bell:** with the bridge, `public/assets/web_push.js` uses these instead of `PushManager`, and keeps its flow. Turning on sends `push-enable`, then `PUT /web-push/subscription`, and shows the bell on only after a `204`. Every page load sends `push-subscription` and, if there is one, `PUT`s it. Turning off sends `DELETE`, then `push-disable`. `app.js` and `notification_test.js` stop assuming the browser's permission when the bridge is there.
- **Turning on in the app:** the app asks for Android's notification permission if needed, uses the default UnifiedPush distributor (Android's own picker if there are several), and registers one instance per server with the server's VAPID key, since some distributors require it. It answers once the endpoint arrives.
- **No distributor:** the app explains that notifications need ntfy, with links to the Play Store and F-Droid, and the bell stays off.
- **State:** each server's wish (on or off), endpoint and keys are saved outside the activity, since UnifiedPush answers asynchronously, also while the app's pages are closed.
- **Registering again:** the app registers on every start, as UnifiedPush recommends, for servers that are on. A new endpoint goes to that server's page at once: it `PUT`s the new one and `DELETE`s the old one.
- **The distributor drops a registration**, for example when ntfy is uninstalled: the server's wish turns off and its page shows the bell off.
- **Showing a push**, like `web_push_worker.js`:
  - only the types `gripi-notification` and `gripi-notification-test`;
  - the body through the Markdown preview, unless `plain` is set;
  - keyed by server and tag, replacing an earlier one without alerting again;
  - the server's name as subtext.
- **Tapping** switches to the server and loads the push's `url`, if it is a path on that server.
- **Limits:**
  - The gateway keeps at most 10 subscriptions per owner (`internal/push/subscription.go:20`). The owner is the approved browser, or everyone in single-user mode without approval (`internal/server/push_routes.go:178`).
  - `DELETE` must come from the same owner.
  - ntfy accepts pushes for a topic nobody listens to, so a subscription that wasn't deleted stays until its browser is unapproved.
  - The gateway never takes a notification back once its session is read elsewhere.

## Rounds

Each round is test first and ends in one or more commits. Native touch controls must work on the first tap (AGENTS.md) and get instrumented tests.

### Round 1: tabs and servers

- [x] `android/` Gradle project: wrapper, AGP 8.13, Kotlin 2.2, `compileSdk`/`targetSdk 36`, `minSdk 30`, `android/.mise.toml` with Java 17, `android/bin/setup-sdk`
- [x] mise tasks: `android-check` (unit tests and lint), `android-build`, `android-e2e`
- [x] CI job `android` on pull requests that change `android/`: unit tests, lint, debug build (checked with actionlint; runs on GitHub with the first pull request)
- [x] Server storage with normalization (unit tests)
- [x] Tab line, one WebView and profile per server, focus on switch, `mark_read=0` for servers not in front, insets
- [x] Activity on the tabs (instrumented test against a stub page)
- [x] First run opens Add server; Servers list with ↑ ↓, edit, remove; `⋮` with Reload and Servers
- [x] Not-reachable panel with Retry and Edit; renderer crash recovery; reopening on the last server
- [x] Links, Cloudflare Access, `window.open` in place, the export notice, Back
- [x] File picker and microphone

Deviations in round 1:

- The instrumented tests' stub servers run inside the test's process on the emulator's `localhost` (OkHttp's `MockWebServer`), not on the host at `10.0.2.2`. `connectedAndroidTest` then needs nothing running on the host, each test serves its own pages, and servers on several ports give the several origins that profiles and links need.
- Only http and https links open outside the app, as in the desktop app (`electron/main.js` `safeExternalUrl`); other schemes, such as `mailto:`, go nowhere. A page out of sight, behind another tab or a Servers screen, neither switches tabs nor opens the browser.
- On a WebView without `MULTI_PROFILE`, servers share the default profile, and the form refuses a second server on a host that another one has, whose cookies, and so logins, it would share. Decided to keep it at that: WebViews updated since 2024 all have profiles, so neither checking saved servers at start nor refusing to run without profiles is worth the code.
- A removed server's profile is always deleted on the next start, not right away: WebView keeps a profile that it loaded in use until the app's process ends (`Cannot delete in-use profile`, even after `destroy()`). The plan's retry on the next start covers it.

Found in round 1:

- WebView's DevTools list no pages of profiles other than the default one (WebView 133 on the emulator), so `adb forward … webview_devtools_remote_<pid>` shows nothing for the app's pages. Instrumented tests reach a page with `evaluateJavascript` instead.

### Round 2: notifications

- [x] Bridge, for the exact origin and main frame
- [x] `web_push.js`, the bell and `notification_test.js` with the bridge (Playwright with a fake `window.gripiAndroid`, as specs fake `gripiElectron` in `e2e/specs/notifications.spec.js`; frontend unit tests)
- [x] Turning on: permission, distributor, no-distributor help, one instance per server with the VAPID key
- [x] Saved state, registering on start, new endpoint `PUT` and old `DELETE`, dropped registrations
- [x] Showing pushes: types, Markdown preview port with the JavaScript test cases, key, subtext
- [x] Tapping opens server and session
- [x] Turning off, removing a server, and changing its origin clean up

Deviations in round 2:

- The first time, the app chooses the distributor through its link activity (`unifiedpush://link`), also when there's only one. Android keeps broadcasts from an app that nobody opened since it was installed, so ntfy installed from the app's help never got the registration otherwise. ntfy's link activity has no screen.
- An event's `previous` is the endpoint that the app last gave the server's pages, not only this page (the contract above says so now). Registering on start can drop a registration or get a new endpoint before the page loads, which then deletes the endpoint that the earlier page stored. The page needed no change.
- Android's permission prompt and the app's blocked help have no instrumented tests: revoking a runtime permission ends the app's process, and the tests with it. They were checked by hand in the emulator.
- A removed server's `DELETE` is sent with `keepalive`, and the app turns its notifications off on the phone at once rather than waiting for the answer.

Found in round 2:

- The gateway notifies of a completed reply a minute after it (`completionNotificationGracePeriod`), so a reply's notification takes a minute, as in a browser.
- Android groups an app's notifications once there are several. Tapping the group's summary opens the app where it was and clears the group, which is Android's doing.
- Started with `-dns-server 100.100.100.100`, the emulator resolves no public names (Tailscale's resolver has no upstream on gripi-office), so ntfy can't reach ntfy.sh. Start it with `-dns-server 192.168.1.1` to test notifications through ntfy. A shell that predates joining the `kvm` group starts it with `sg kvm -c "emulator …"`.

### Round 3: release and docs

- [x] Release signing key, as decided above; workflow on `android-v<N>` tags builds the signed APK and attaches it to a GitHub release
- [x] Upgrade test: install release N, then N+1 over it, and check that logins and notifications stay
- [x] README: Phone section (install the APK, allow installing from the browser, install ntfy, add servers, turn off notifications in old home-screen apps to avoid duplicates), Updating, Uninstalling
- [x] `docs/configuration.md`: Web Push notifications, Access approval (the app is a new device for each server)
- [x] `docs/testing.md`: Android tasks and the emulator
- [x] `TODO.md`: the follow-ups below

Deviations in round 3:

- The key is a PKCS12 keystore with RSA 4096 under the alias `gripi`, valid until 2054, in `~/gripi-android-signing/` with its `password.txt`. The repository's secrets `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD` hold it. Gradle reads the keystore's path from `ANDROID_KEYSTORE_FILE` and its password from `ANDROID_KEYSTORE_PASSWORD`, and refuses to package a release without them.
- `versionCode` and `versionName` come from `-PversionCode=N`, 1 without it, and `BuildConfig.COMMIT` from `-Pcommit`, which the workflow passes, `null` without it, as the desktop app's unpackaged builds have none. Gradle doesn't run `git` itself, so a source archive builds too.
- The workflow has not run yet, as it needs a pushed tag; actionlint and shellcheck pass. The README links to `releases/latest/download/gripi.apk`, which works as long as the Android releases are the repository's only ones.
- The README presents the app as the way to use Gripi on Android, with one line on installing a gateway from Chrome to the home screen for those who prefer it. `docs/configuration.md` says that Web Push needs HTTPS in a browser; the app's notifications over plain http were not tried.
- After the round, Add server became URL-only (see Decisions). Like the desktop app on `feat/server_name_from_instance`, the app gives the server 3 seconds in all to tell its name and follows no redirect, which could lead to another server. Save stays dimmed and the URL locked while it waits, and a form left meanwhile adds nothing.

Found in round 3:

- The upgrade test ran release 1, then 2, on the emulator against a gateway of this branch with notifications through real ntfy: the update kept the server, its login, the bell on and its notifications. A release refuses to install over a debug build (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`), as they're signed with different keys.
- A throwaway gateway for such tests: `tmp/gripi` from `mise run build-go`, started with `HOME`, `GRIPI_ENV_PATH`, `GRIPI_ADMIN_PASSWORD` and `GRIPI_PORT` of its own, and reached from the emulator at `http://localhost:<port>` after `adb reverse tcp:<port> tcp:<port>`. It must run from the checkout's `tmp/gripi`.

## Testing

- **JVM unit tests** (`./gradlew test`): server normalization, link decisions, push payload handling, Markdown preview, tab state.
- **Instrumented tests** (`./gradlew connectedAndroidTest`, through `mise run android-e2e`) on the emulator against a stub HTTP server at `10.0.2.2`, as `electron/e2e/server_tabs.test.js` uses one: tabs, Servers list, not-reachable panel, activity, focus, notification taps, bridge messages.
- **Page changes:** Playwright with a fake bridge, and frontend unit tests.
- **By hand on the phone** before release:
  - notifications through real ntfy, with the phone locked for hours and with the app swiped away;
  - after Android ended the app, after turning notification permission off, after uninstalling ntfy;
  - removing a server while it's offline;
  - microphone, image upload, keyboard and composer, unfolding the foldable.

Local emulator on gripi-office: SDK in `~/Android/Sdk`, AVD `gripi` (Android 16, Pixel 7).

- Start it headless with `emulator -avd gripi -no-window -no-audio -gpu swiftshader_indirect -dns-server 100.100.100.100`.
- `adb` installs, taps, takes screenshots and reads `logcat`.
- Chrome DevTools reaches each WebView through `adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>`.

## Risks

- **ntfy is a second app.** Without a distributor there are no notifications, so the no-distributor help has to make this easy.
- **Delays.** Android may delay ntfy's messages while the phone sleeps; ntfy's Play Store version wakes through Google's push for `ntfy.sh`. Test with the phone locked for hours.
- **Duplicates** while old home-screen apps still have notifications on.
- **Stale subscriptions** on servers when the app is uninstalled without turning notifications off.
- **Memory** with many servers: Android may kill renderers; the app recreates them.
- **WebView differences** from Chrome, as found in the PoC; more may turn up.

## Later, for TODO.md

- iPhone app
- PC access from the phone
- Session exports, in-page notifications (`notify`) and pop-out windows through the bridge
- The gateway's check whether the app is out of date, and updating from inside the app
- Copy URL and Open in browser for a server
- Instrumented tests in CI
- Play Store or F-Droid listing
- Voice conversations that keep going with the screen off
- Notifications taken back when read elsewhere

## Cleanup when done

- [ ] Uninstall Gripi PoC from the phone and delete `~/Work/gripi-android-poc/`
- [ ] Turn off the APK download: `tailscale serve --https=8445 off`
- [ ] Remove the PoC's and the emulator's approvals from each server's `~/.pi/gripi/browser-access.json`; their push subscriptions go with them
- [ ] Decide on the old vit1 route on gripi-office (`:8444`, `vit1-gripi-proxy.service`, `vit1-gripi-link.socket`) and run `systemctl --user reset-failed`
- [x] Save `~/gripi-android-signing/` in Bitwarden (as a secure note with the keystore in base64), then delete it from gripi-office
- [ ] Delete this file
