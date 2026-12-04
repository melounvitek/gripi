package dev.gripi.android

import android.app.Activity
import android.content.pm.ApplicationInfo
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.LayerDrawable
import android.net.Uri
import android.os.Bundle
import android.text.TextUtils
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

class MainActivity : Activity() {
    private lateinit var store: ServerStore
    private var list = ServerList()
    private val webViews = mutableMapOf<String, WebView>()
    private val tabs = mutableMapOf<String, TextView>()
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
        webView.webViewClient = WebViewClient()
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
            tabs[server.id]?.apply {
                text = server.name
                contentDescription = server.name
                setTextColor(getColor(if (active) R.color.text else R.color.muted))
                background = if (active) underline() else null
            }
        }
    }

    private fun underline() = LayerDrawable(arrayOf(ColorDrawable(getColor(R.color.accent)))).apply {
        setLayerGravity(0, Gravity.BOTTOM or Gravity.FILL_HORIZONTAL)
        setLayerHeight(0, dp(2))
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
}
