package dev.gripi.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.LayerDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.Settings
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextUtils
import android.text.style.ForegroundColorSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebResourceError
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.Space
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ProfileStore
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.UUID
import kotlin.concurrent.thread

// What a server's sidebar tells of its sessions: whether Pi works in one, and whether one has an unread reply.
private data class Sidebar(val working: Boolean, val unread: Boolean, val currentUnread: Boolean)

class MainActivity : Activity() {
    private lateinit var store: ServerStore
    private var list = ServerList()
    private val webViews = mutableMapOf<String, WebView>()
    private val tabs = mutableMapOf<String, TextView>()
    private val sidebars = mutableMapOf<String, Sidebar>()
    // Why a server's page didn't load, and the servers whose page is loading.
    private val offline = mutableMapOf<String, String>()
    private val loading = mutableSetOf<String>()
    private lateinit var panel: View
    private lateinit var panelTitle: TextView
    private lateinit var panelDetails: TextView
    private lateinit var retryButton: TextView
    // A page's wait for the file picker, or, with its server, for Android's permission to use the microphone, which
    // Android asks for once at a time.
    private var pickedFiles: ValueCallback<Array<Uri>>? = null
    private var microphoneRequest: Pair<String, PermissionRequest>? = null
    private var askingForMicrophone = false
    // A page's wait for Android's permission to notify, with its server, on its way to turning its notifications on.
    private var notificationPermission: Pair<String, (String?) -> Unit>? = null
    private val handler = Handler(Looper.getMainLooper())
    private var started = false
    private var spinnerFrame = 0
    private lateinit var root: FrameLayout
    private lateinit var main: LinearLayout
    private lateinit var tabLine: LinearLayout
    private lateinit var tabScroller: HorizontalScrollView
    private lateinit var pages: FrameLayout
    // The Servers list and the server form, over the tabs, the last one in front.
    private val screens = ArrayDeque<View>()
    private var serverRows: LinearLayout? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        // Android 15 and later draw edge to edge anyway.
        @Suppress("DEPRECATION")
        window.setDecorFitsSystemWindows(false)
        store = ServerStore(this)
        deleteProfiles()
        list = store.list
        // Not again when Android recreates the activity, which then has the intent that started it once more.
        val tapped = if (savedInstanceState == null) tappedNotification(intent) else null
        // The others then load out of sight, which keeps their open sessions unread.
        if (tapped != null) list = list.activate(tapped.first.id)
        setContentView(layout())
        for (server in list.servers) {
            val page = tapped?.second.takeIf { tapped?.first == server }
            addWebView(server, page ?: startUrl(server))
        }
        rebuildTabs()
        if (list.servers.isEmpty()) showForm(null) else select(list.activeId)
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::goBack)
        push.registerAll()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val (server, page) = tappedNotification(intent) ?: return
        closeAllScreens()
        select(server.id)
        page?.let { webViews[server.id]?.loadUrl(it) }
    }

    // A tapped notification's server, and the page that it names there, if it names one there.
    private fun tappedNotification(intent: Intent): Pair<Server, String?>? {
        val server = list.byId(intent.getStringExtra(EXTRA_SERVER)) ?: return null
        return server to intent.getStringExtra(EXTRA_URL)?.let(server::page)
    }

    override fun onStart() {
        super.onStart()
        started = true
        poll.run()
        spin.run()
    }

    override fun onStop() {
        started = false
        handler.removeCallbacks(poll)
        handler.removeCallbacks(spin)
        super.onStop()
    }

    override fun onDestroy() {
        webViews.keys.forEach(push::left)
        pages.removeAllViews()
        webViews.values.forEach { it.destroy() }
        super.onDestroy()
    }

    // Only before Android 13, which goes back through onBackInvokedDispatcher.
    @SuppressLint("GestureBackNavigation")
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() = goBack()

    private fun goBack() {
        val webView = webViews[list.activeId]
        when {
            screens.isNotEmpty() && list.servers.isNotEmpty() -> closeScreen()
            screens.isEmpty() && webView?.canGoBack() == true -> webView.goBack()
            // Like leaving for another app, which keeps the servers loaded.
            else -> moveTaskToBack(true)
        }
    }

    private fun layout(): View {
        tabLine = LinearLayout(this)
        tabScroller = HorizontalScrollView(this).apply {
            isFillViewport = true
            isHorizontalScrollBarEnabled = false
            addView(tabLine, FrameLayout.LayoutParams(WRAP_CONTENT, MATCH_PARENT))
        }
        val more = text("⋮", 18f, R.color.muted).apply {
            gravity = Gravity.CENTER
            contentDescription = "More"
            pressable()
            setOnClickListener { showMenu(it) }
        }
        val bar = LinearLayout(this).apply {
            addView(tabScroller, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
            addView(more, LinearLayout.LayoutParams(dp(44), MATCH_PARENT))
        }
        pages = FrameLayout(this)
        pages.addView(notReachablePanel())
        main = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(bar, LinearLayout.LayoutParams(MATCH_PARENT, dp(40)))
            addView(rule(), LinearLayout.LayoutParams(MATCH_PARENT, dp(1)))
            addView(pages, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        root = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.background))
            addView(main)
            // Edge to edge, the app keeps clear of the system bars, the cutout and the keyboard, so the page shrinks above the
            // keyboard.
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                WindowInsets.CONSUMED
            }
        }
        return root
    }

    private fun addWebView(server: Server, url: String = startUrl(server)) {
        val webView = WebView(this)
        // Before anything else, as WebView requires. Two servers on one host would share their cookies otherwise.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) WebViewCompat.setProfile(webView, profileName(server.id))
        // Before the page loads, which asks at once. Only the server's own page, in the main frame, has the bridge.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "gripiAndroid", setOf(origin(server.url)!!)) { _, message, _, isMainFrame, reply ->
                if (!isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
                push.receive(server.id, ReplyPage(reply), message.data!!) { done -> prepareNotifications(server.id, done) }
            }
        }
        webView.tag = server.id
        webView.visibility = View.GONE
        webView.setBackgroundColor(getColor(R.color.background))
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        // So that window.open reaches onCreateWindow, rather than giving the page a window that shows nothing.
        webView.settings.setSupportMultipleWindows(true)
        webView.settings.javaScriptCanOpenWindowsAutomatically = true
        // A voice conversation starts its audio once the microphone is allowed, past the tap that started it.
        webView.settings.mediaPlaybackRequiresUserGesture = false
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                request.isForMainFrame && follow(request.url.toString(), server.id)

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                push.left(server.id)
                loading += server.id
                renderPanel()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                offline[server.id] = error.description.toString()
                loading -= server.id
                renderPanel()
            }

            // Also after an error, which comes between the two. A server is reachable again once a page loads by any way.
            override fun onPageFinished(view: WebView, url: String) {
                if (loading.remove(server.id)) offline -= server.id
                renderPanel()
                readSidebar(server.id)
            }

            // Android ends renderers to free memory, and they can crash. Either way, the page loads again in a new WebView.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                val current = list.byId(server.id)
                if (current != null && webViews[current.id] === view) {
                    push.left(current.id)
                    pages.removeView(view)
                    view.destroy()
                    addWebView(current)
                    if (current.id == list.activeId && screens.isEmpty()) select(current.id)
                }
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            // A window's page opens like a link, on the server's own page for one of the server's.
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val window = WebView(this@MainActivity)
                window.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        val url = request.url.toString()
                        if (!follow(url, server.id)) webViews[server.id]?.loadUrl(url)
                        handler.post(view::destroy)
                        return true
                    }

                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        view.destroy()
                        return true
                    }
                }
                (resultMsg.obj as WebView.WebViewTransport).webView = window
                resultMsg.sendToTarget()
                return true
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                pickedFiles?.onReceiveValue(null)
                pickedFiles = callback
                val intent = params.createIntent()
                if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                return try {
                    startActivityForResult(intent, PICK_FILES)
                    true
                } catch (_: ActivityNotFoundException) {
                    pickedFiles = null
                    false
                }
            }

            // Only the server's own page in front may listen, not a frame from elsewhere.
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!inFront(server.id) || PermissionRequest.RESOURCE_AUDIO_CAPTURE !in request.resources || origin(request.origin.toString()) != origin(server.url)) {
                    request.deny()
                } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else if (askingForMicrophone) {
                    request.deny()
                } else {
                    microphoneRequest = server.id to request
                    askingForMicrophone = true
                    requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), ALLOW_MICROPHONE)
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (request == microphoneRequest?.second) microphoneRequest = null
            }
        }
        webView.setDownloadListener { url, _, _, _, _ ->
            if (!inFront(server.id)) return@setDownloadListener
            if (url.startsWith("blob:")) Toast.makeText(this, "Session exports work in a browser for now.", Toast.LENGTH_LONG).show() else openInBrowser(url)
        }
        // Under the not-reachable panel.
        pages.addView(webView, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        webViews[server.id] = webView
        webView.loadUrl(url)
    }

    // Only the server in front is looked at, so the others' open sessions stay unread.
    private fun startUrl(server: Server) =
        if (server.id == list.activeId) server.url else Uri.parse(server.url).buildUpon().appendQueryParameter("mark_read", "0").toString()

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != PICK_FILES) return push.distributor.chosen(requestCode, resultCode, data)
        val picked = if (resultCode != RESULT_OK || data == null) emptyList() else data.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } } ?: listOfNotNull(data.data)
        // Not file:// paths, through which the picking app could hand the page the app's own files.
        pickedFiles?.onReceiveValue(picked.filter { it.scheme == ContentResolver.SCHEME_CONTENT }.toTypedArray().takeIf { it.isNotEmpty() })
        pickedFiles = null
    }

    // What turning a server's notifications on needs first: Android's permission, which Android stops asking for after two
    // denials, and a distributor. The app helps with either one missing, for the page on screen only. Gives a way to stop
    // waiting for Android's prompt, whose answer then sets nothing up.
    private fun prepareNotifications(id: String, done: (error: String?) -> Unit): () -> Unit {
        val asked = getPreferences(MODE_PRIVATE).getBoolean(ASKED_TO_NOTIFY, false)
        when {
            !inFront(id) -> done("failed")
            Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
                (!asked || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) -> {
                val waiting = id to done
                notificationPermission = waiting
                getPreferences(MODE_PRIVATE).edit().putBoolean(ASKED_TO_NOTIFY, true).apply()
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), ALLOW_NOTIFICATIONS)
                return { if (notificationPermission === waiting) notificationPermission = null }
            }
            !notificationsAllowed() -> {
                dialog(
                    AlertDialog.Builder(this)
                        .setTitle("Notifications are blocked")
                        .setMessage("Allow Gripi's notifications in Android's settings, then tap the bell again.")
                        .setPositiveButton("Open settings") { _, _ ->
                            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                        }
                        .setNegativeButton("Cancel", null)
                )
                done("blocked")
            }
            !push.distributor.installed() -> {
                dialog(
                    AlertDialog.Builder(this)
                        .setTitle("Notifications need ntfy")
                        .setMessage("Gripi gets notifications through ntfy, a free app. Install it, then tap the bell again.")
                        .setPositiveButton("Play Store") { _, _ -> openInBrowser("https://play.google.com/store/apps/details?id=io.heckel.ntfy") }
                        .setNeutralButton("F-Droid") { _, _ -> openInBrowser("https://f-droid.org/packages/io.heckel.ntfy/") }
                        .setNegativeButton("Cancel", null)
                )
                done("no-distributor")
            }
            else -> push.distributor.choose(this) { chosen -> done(if (chosen) null else "no-distributor") }
        }
        return {}
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == ALLOW_NOTIFICATIONS) {
            val (id, done) = notificationPermission ?: return
            notificationPermission = null
            if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) prepareNotifications(id, done) else done("blocked")
            return
        }
        if (requestCode != ALLOW_MICROPHONE) return
        askingForMicrophone = false
        val (id, request) = microphoneRequest ?: return
        microphoneRequest = null
        // Nothing comes back when the prompt was cut short, which leaves the microphone off, as does a page out of sight by now.
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED && inFront(id)) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
    }

    // Whether the server's page is on screen, rather than behind another tab, a Servers screen or another app.
    private fun inFront(id: String) = started && id == list.activeId && screens.isEmpty()

    // Follows a page's link elsewhere than to its own server, and tells whether it did. A page out of sight goes nowhere
    // else, rather than switch tabs or open the browser by itself.
    private fun follow(url: String, fromId: String): Boolean {
        val route = list.route(url, fromId)
        if (route == Route.InPlace) return false
        if (!inFront(fromId)) return true
        if (route is Route.ToServer) {
            select(route.id)
            webViews[route.id]?.loadUrl(url)
        } else {
            openInBrowser(url)
        }
        return true
    }

    // Like the desktop app, only web pages, rather than whatever app a scheme names.
    private fun openInBrowser(url: String) {
        if (Uri.parse(url).scheme !in listOf("http", "https")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "No app opens $url", Toast.LENGTH_LONG).show()
        }
    }

    // Of a server that was removed or moved to another origin, whose notifications go off: on the server, through its page
    // while it's there, with a request that outlives the page, and on the phone.
    private fun removeWebView(server: Server) {
        val webView = webViews.remove(server.id) ?: return
        pages.removeView(webView)
        sidebars.remove(server.id)
        offline.remove(server.id)
        loading.remove(server.id)
        val endpoint = push.remove(server.id) ?: return webView.destroy()
        webView.evaluateJavascript(
            """fetch(${JSONObject.quote("${origin(server.url)}/web-push/subscription")}, {
              method: "DELETE",
              mode: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ endpoint: ${JSONObject.quote(endpoint)} }),
              keepalive: true
            })"""
        ) { webView.destroy() }
    }

    // Before any WebView loads a profile, since WebView keeps one that it loaded in use until the app's process ends. One
    // that fails stays for the next start.
    private fun deleteProfiles() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
        store.profilesToDelete = store.profilesToDelete.filterNot { runCatching { ProfileStore.getInstance().deleteProfile(it) }.isSuccess }.toSet()
    }

    // Saves a changed list, and brings the WebViews, the tabs and the Servers list in line with it.
    private fun update(newList: ServerList) {
        val old = list
        list = newList
        store.save(list)
        for (server in old.servers) if (list.byId(server.id) == null) removeWebView(server)
        for (server in list.servers) {
            val before = old.byId(server.id)
            if (before == null) addWebView(server) else if (before.url != server.url) webViews[server.id]?.loadUrl(startUrl(server))
        }
        rebuildTabs()
        renderServerRows()
        if (list.servers.isEmpty()) {
            closeAllScreens()
            showForm(null)
        } else if (screens.isEmpty()) {
            select(list.activeId)
        }
    }

    private fun select(id: String?) {
        list = list.activate(id ?: return)
        store.save(list)
        for ((serverId, webView) in webViews) webView.visibility = if (serverId == list.activeId) View.VISIBLE else View.GONE
        // The keyboard was for the page that was in front.
        window.insetsController?.hide(WindowInsets.Type.ime())
        // Otherwise the page has no focus until it's touched, and tells the server that nobody looks at it.
        webViews[list.activeId]?.requestFocus()
        renderTabs()
        renderPanel()
        // Centred, as far as the line scrolls. Not smoothly, which would take the next tap as one that stops the scroll.
        tabs[list.activeId]?.let { tab -> tab.post { tabScroller.scrollTo(tab.left - (tabScroller.width - tab.width) / 2, 0) } }
    }

    // Says that the server in front is not reachable, like the desktop app's offline panel.
    private fun notReachablePanel(): View {
        panelTitle = text("", 15f)
        panelDetails = text("", 12f, R.color.muted)
        retryButton = button("Retry", ButtonKind.PRIMARY) { webViews[list.activeId]?.reload() }
        val buttons = LinearLayout(this).apply {
            addView(retryButton)
            addView(button("Edit", ButtonKind.PLAIN) { list.active?.let(::showForm) }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(10) })
        }
        panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(20))
            setBackgroundColor(getColor(R.color.background))
            isClickable = true
            visibility = View.GONE
            addView(panelTitle)
            addView(text("Check that Gripi runs there and that this phone can reach it.", 12f, R.color.muted).apply { setLineSpacing(0f, 1.4f) }, spaced(14))
            addView(panelDetails, spaced(8))
            addView(buttons, spaced(22))
        }
        return panel
    }

    // In place, since a button drawn anew under a finger would lose the tap.
    private fun renderPanel() {
        val server = list.active
        val reason = server?.let { offline[it.id] }
        panel.visibility = if (reason == null) View.GONE else View.VISIBLE
        if (server == null || reason == null) return
        panelTitle.text = "${server.name} is not reachable"
        panelDetails.text = "${server.url} — $reason"
        retryButton.text = if (server.id in loading) "Retrying…" else "Retry"
    }

    private fun rebuildTabs() {
        tabLine.removeAllViews()
        tabs.clear()
        for (server in list.servers) {
            val tab = TextView(this).apply {
                gravity = Gravity.CENTER
                isSingleLine = true
                ellipsize = TextUtils.TruncateAt.END
                maxWidth = dp(160)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setPadding(dp(10), 0, dp(10), 0)
                pressable()
                setOnClickListener { select(server.id) }
            }
            tabs[server.id] = tab
            // Each name fits, with an equal share of the rest of the line, until they scroll.
            tabLine.addView(tab, LinearLayout.LayoutParams(WRAP_CONTENT, MATCH_PARENT, 1f))
        }
        renderTabs()
    }

    private fun renderTabs() {
        for (server in list.servers) {
            val active = server.id == list.activeId
            val sidebar = sidebars[server.id]
            val working = sidebar?.working == true
            // A reply in the session open on the server in front shows on its page, so only the other tabs tell of it.
            val unread = sidebar != null && (sidebar.unread || (sidebar.currentUnread && !active))
            tabs[server.id]?.apply {
                paint.isFakeBoldText = unread
                text = SpannableStringBuilder().apply {
                    if (working) append("${SPINNER[spinnerFrame % SPINNER.length]} ", ForegroundColorSpan(getColor(R.color.working)), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    append(server.name)
                }
                contentDescription = listOfNotNull(server.name, "Pi is working".takeIf { working }, "unread".takeIf { unread }).joinToString(" · ")
                setTextColor(getColor(if (active || unread) R.color.text else R.color.muted))
                if ((background != null) != active) background = if (active) underline() else null
            }
        }
    }

    private fun underline() = LayerDrawable(arrayOf(ColorDrawable(getColor(R.color.accent)))).apply {
        setLayerGravity(0, Gravity.BOTTOM or Gravity.FILL_HORIZONTAL)
        setLayerHeight(0, dp(2))
    }

    private fun readSidebar(id: String) {
        val webView = webViews[id] ?: return
        webView.evaluateJavascript(SIDEBAR_SCRIPT) { result ->
            val data = runCatching { JSONObject(result) }.getOrNull() ?: return@evaluateJavascript
            val sidebar = Sidebar(data.optBoolean("working"), data.optBoolean("unread"), data.optBoolean("currentUnread"))
            if (webViews[id] === webView && sidebars.put(id, sidebar) != sidebar) {
                handler.removeCallbacks(spin)
                spin.run()
            }
        }
    }

    private val poll = object : Runnable {
        override fun run() {
            webViews.keys.forEach(::readSidebar)
            handler.postDelayed(this, 5000)
        }
    }

    // Draws the tabs, and keeps drawing Pi's spinner while it works on a server and the app is on screen.
    private val spin = object : Runnable {
        override fun run() {
            spinnerFrame++
            renderTabs()
            if (started && sidebars.values.any { it.working }) handler.postDelayed(this, 80)
        }
    }

    private fun showMenu(anchor: View) = PopupMenu(this, anchor).apply {
        menu.add("Reload").setOnMenuItemClickListener {
            webViews[list.activeId]?.reload()
            true
        }
        menu.add("Servers").setOnMenuItemClickListener {
            showServers()
            true
        }
        show()
    }

    // The tabs and pages under a screen are out of sight, so the page in front loses focus and its keyboard.
    private fun openScreen(screen: View) {
        main.visibility = View.INVISIBLE
        screens.lastOrNull()?.visibility = View.GONE
        screens.addLast(screen)
        root.addView(screen)
        window.insetsController?.hide(WindowInsets.Type.ime())
    }

    private fun closeScreen() {
        root.removeView(screens.removeLast())
        screens.lastOrNull()?.visibility = View.VISIBLE
        window.insetsController?.hide(WindowInsets.Type.ime())
        if (screens.isEmpty()) {
            main.visibility = View.VISIBLE
            select(list.activeId)
        }
    }

    private fun closeAllScreens() {
        while (screens.isNotEmpty()) closeScreen()
    }

    private fun showServers() {
        serverRows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        renderServerRows()
        openScreen(screen("Servers", ::closeScreen, serverRows!!))
    }

    private fun renderServerRows() {
        val rows = serverRows ?: return
        rows.removeAllViews()
        for ((index, server) in list.servers.withIndex()) {
            val details = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                addView(text(server.name))
                addView(text(server.url.removePrefix("https://").removeSuffix("/"), 12f, R.color.muted))
            }
            rows.addView(LinearLayout(this).apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(20), dp(12), dp(16), dp(12))
                pressable()
                setOnClickListener { showForm(server) }
                addView(details, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                addView(arrow("↑", "Move ${server.name} up", index > 0) { update(list.move(server.id, -1)) })
                addView(arrow("↓", "Move ${server.name} down", index < list.servers.lastIndex) { update(list.move(server.id, 1)) })
            })
            rows.addView(rule(), LinearLayout.LayoutParams(MATCH_PARENT, dp(1)))
        }
        rows.addView(text("+ Add server", 14f, R.color.accent).apply {
            setPadding(dp(20), dp(16), dp(20), dp(16))
            pressable()
            setOnClickListener { showForm(null) }
        })
    }

    // Adds a server by its URL, named after the server, or edits one's URL and name. On the first run, there's nowhere to go
    // back to.
    private fun showForm(server: Server?) {
        val firstRun = list.servers.isEmpty()
        val url = field(R.id.server_url, server?.url ?: "https://", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        url.hint = "https://"
        val name = server?.let { field(R.id.server_name, it.name, InputType.TYPE_CLASS_TEXT) }
        val error = text("", 12f, R.color.danger).apply { visibility = View.GONE }
        lateinit var save: View
        save = button("Save", ButtonKind.PRIMARY) {
            // The keyboard's Done clicks it too.
            if (!save.isEnabled) return@button
            val id = UUID.randomUUID().toString()
            val normalized = normalizeUrl(url.text.toString())
            val problem = when {
                normalized == null -> "Enter an http or https URL."
                // Without profiles, two servers on one host would share their cookies, and with them their logins.
                !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) && list.sharesHost(normalized, server?.id) -> "Update Android System WebView to keep two servers on one host apart."
                else -> null
            }
            if (normalized == null || problem != null) {
                error.text = problem
                error.visibility = View.VISIBLE
                return@button
            }
            if (server != null && name != null) {
                closeScreen()
                update(list.edit(server.id, normalized, name.text.toString(), id)!!)
                return@button
            }
            // Waiting for the server's name, a second click would add it twice, and a changed URL isn't the one asked.
            save.isEnabled = false
            save.alpha = 0.3f
            url.isEnabled = false
            error.visibility = View.GONE
            // The added server opens in front, where it may ask to log in, named after the server if it tells its name within
            // 3 seconds. A form left meanwhile adds nothing.
            val add = { instanceName: String? ->
                if (url.isAttachedToWindow) {
                    closeAllScreens()
                    update(list.add(normalized, instanceName.orEmpty(), id)!!)
                }
            }
            handler.postDelayed({ add(null) }, 3000)
            thread { fetchInstanceName(normalized).let { runOnUiThread { add(it) } } }
        }
        (name ?: url).imeOptions = EditorInfo.IME_ACTION_DONE
        (name ?: url).setOnEditorActionListener { _, _, _ -> save.performClick() }
        val buttons = LinearLayout(this).apply {
            addView(save)
            if (!firstRun) addView(button("Cancel", ButtonKind.PLAIN, ::closeScreen), LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(10) })
            if (server != null) {
                addView(Space(context), LinearLayout.LayoutParams(0, 0, 1f))
                addView(button("Remove…", ButtonKind.DANGER) { confirmRemove(server) })
            }
        }
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(20))
            addView(text("URL", 12f, R.color.muted).apply { labelFor = R.id.server_url })
            addView(url, spaced(4))
            if (name != null) {
                addView(text("Name", 12f, R.color.muted).apply { labelFor = R.id.server_name }, spaced(14))
                addView(name, spaced(4))
            }
            val naming = if (name == null) "It's named after the server's instance name, or the start of its hostname." else "Leave the name empty to use the start of the hostname."
            addView(text("$naming The microphone needs https.", 12f, R.color.muted).apply { setLineSpacing(0f, 1.4f) }, spaced(14))
            addView(error, spaced(14))
            addView(buttons, spaced(22))
        }
        openScreen(screen(if (server == null) "Add server" else "Edit server", if (firstRun) null else ::closeScreen, form))
        if (server == null) {
            url.requestFocus()
            url.setSelection(url.length())
            window.insetsController?.show(WindowInsets.Type.ime())
        }
    }

    private fun spaced(top: Int) = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) }

    private fun confirmRemove(server: Server) {
        AlertDialog.Builder(this)
            .setTitle("Remove ${server.name}?")
            .setMessage("Its login on this phone goes with it.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Remove") { _, _ ->
                closeScreen()
                update(list.remove(server.id))
            }
            .let(::dialog)
    }

    // Android's dialog, in the app's font.
    private fun dialog(builder: AlertDialog.Builder) = builder.show().apply {
        findViewById<TextView>(android.R.id.message).typeface = Typeface.MONOSPACE
        listOf(AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE, AlertDialog.BUTTON_NEUTRAL).forEach { getButton(it).isAllCaps = false }
    }

    // A page's end of the bridge, which is the same for each of its messages.
    private data class ReplyPage(val proxy: JavaScriptReplyProxy) : Page {
        // Only the bridge, which needs WEB_MESSAGE_LISTENER, gives proxies.
        @SuppressLint("RequiresFeature")
        override fun post(message: String) = proxy.postMessage(message)
    }

    companion object {
        // A tapped notification's server and the page it opens there.
        const val EXTRA_SERVER = "server"
        const val EXTRA_URL = "url"

        private const val PICK_FILES = 1
        private const val ALLOW_MICROPHONE = 2
        private const val ALLOW_NOTIFICATIONS = 3
        private const val ASKED_TO_NOTIFY = "askedToNotify"

        // Pi CLI's working spinner.
        private const val SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

        // The same reading of the server's sidebar as the desktop app's tabs (electron/shell.js).
        private const val SIDEBAR_SCRIPT = """(() => {
          const sidebar = document.querySelector(".session-sidebar");
          return {
            working: Boolean(sidebar?.hasAttribute("data-sessions-working")),
            unread: Number(sidebar?.dataset.unreadSessionCount) > 0,
            currentUnread: Boolean(sidebar?.hasAttribute("data-current-session-unread"))
          };
        })()"""
    }
}
