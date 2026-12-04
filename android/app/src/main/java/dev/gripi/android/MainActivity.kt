package dev.gripi.android

import android.app.Activity
import android.content.pm.ApplicationInfo
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.LayerDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

// What a server's sidebar tells of its sessions: whether Pi works in one, and whether one has an unread reply.
private data class Sidebar(val working: Boolean, val unread: Boolean, val currentUnread: Boolean)

class MainActivity : Activity() {
    private lateinit var store: ServerStore
    private var list = ServerList()
    private val webViews = mutableMapOf<String, WebView>()
    private val tabs = mutableMapOf<String, TextView>()
    private val sidebars = mutableMapOf<String, Sidebar>()
    private val handler = Handler(Looper.getMainLooper())
    private var spinnerFrame = 0
    private lateinit var tabLine: LinearLayout
    private lateinit var pages: FrameLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        window.setDecorFitsSystemWindows(false)
        store = ServerStore(this)
        list = store.list
        setContentView(layout())
        list.servers.forEach(::addWebView)
        rebuildTabs()
        select(list.activeId)
    }

    override fun onStart() {
        super.onStart()
        poll.run()
        spin.run()
    }

    override fun onStop() {
        handler.removeCallbacks(poll)
        handler.removeCallbacks(spin)
        super.onStop()
    }

    override fun onDestroy() {
        webViews.values.forEach { it.destroy() }
        super.onDestroy()
    }

    private fun layout(): View {
        tabLine = LinearLayout(this)
        val tabScroller = HorizontalScrollView(this).apply {
            // Tabs share the width, and scroll once they don't fit.
            isFillViewport = true
            isHorizontalScrollBarEnabled = false
            addView(tabLine, FrameLayout.LayoutParams(WRAP_CONTENT, MATCH_PARENT))
        }
        pages = FrameLayout(this)
        val main = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(tabScroller, LinearLayout.LayoutParams(MATCH_PARENT, dp(40)))
            addView(View(context).apply { setBackgroundColor(getColor(R.color.rule)) }, LinearLayout.LayoutParams(MATCH_PARENT, dp(1)))
            addView(pages, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        return FrameLayout(this).apply {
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
    }

    private fun addWebView(server: Server) {
        val webView = WebView(this)
        // Before anything else, as WebView requires. Two servers on one host would share their cookies otherwise.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) WebViewCompat.setProfile(webView, "gripi-${server.id}")
        webView.tag = server.id
        webView.visibility = View.GONE
        webView.setBackgroundColor(getColor(R.color.background))
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) = readSidebar(server.id)
        }
        pages.addView(webView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        webViews[server.id] = webView
        // Only the server in front is looked at, so the others' open sessions stay unread.
        val url = if (server.id == list.activeId) server.url else Uri.parse(server.url).buildUpon().appendQueryParameter("mark_read", "0").toString()
        webView.loadUrl(url)
    }

    private fun select(id: String?) {
        list = list.activate(id ?: return)
        store.list = list
        for ((serverId, webView) in webViews) webView.visibility = if (serverId == list.activeId) View.VISIBLE else View.GONE
        // Otherwise the page has no focus until it's touched, and tells the server that nobody looks at it.
        webViews[list.activeId]?.requestFocus()
        renderTabs()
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
                setOnClickListener { select(server.id) }
            }
            tabs[server.id] = tab
            tabLine.addView(tab, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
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
                text = SpannableStringBuilder().apply {
                    if (working) append("${SPINNER[spinnerFrame % SPINNER.length]} ", ForegroundColorSpan(getColor(R.color.working)), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    append(server.name)
                }
                contentDescription = listOfNotNull(server.name, "Pi is working".takeIf { working }, "unread".takeIf { unread }).joinToString(" · ")
                setTextColor(getColor(if (active || unread) R.color.text else R.color.muted))
                setTypeface(Typeface.MONOSPACE, if (unread) Typeface.BOLD else Typeface.NORMAL)
                background = if (active) underline() else null
            }
        }
    }

    private fun readSidebar(id: String) {
        webViews[id]?.evaluateJavascript(SIDEBAR_SCRIPT) { result ->
            val data = runCatching { JSONObject(result) }.getOrNull() ?: return@evaluateJavascript
            val sidebar = Sidebar(data.optBoolean("working"), data.optBoolean("unread"), data.optBoolean("currentUnread"))
            if (id in webViews && sidebars.put(id, sidebar) != sidebar) {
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

    // Draws the tabs, and keeps drawing Pi's spinner while it works on a server.
    private val spin = object : Runnable {
        override fun run() {
            spinnerFrame++
            renderTabs()
            if (sidebars.values.any { it.working }) handler.postDelayed(this, 80)
        }
    }

    private fun underline() = LayerDrawable(arrayOf(ColorDrawable(getColor(R.color.accent)))).apply {
        setLayerGravity(0, Gravity.BOTTOM or Gravity.FILL_HORIZONTAL)
        setLayerHeight(0, dp(2))
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    companion object {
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
