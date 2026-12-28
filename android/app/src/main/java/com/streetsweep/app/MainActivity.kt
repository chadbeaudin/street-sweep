package com.streetsweep.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.URI

class MainActivity : ComponentActivity() {

    private val baseUrl = BuildConfig.BASE_URL
    private val baseOrigin = URI(baseUrl).let { u -> "${u.scheme}://${u.host}${if (u.port != -1) ":${u.port}" else ""}" }
    private val policy = NavigationPolicy(baseUrl)

    private lateinit var webView: WebView
    private lateinit var progress: ProgressBar
    private lateinit var errorView: View
    private var bridgeAtDocumentStart = false

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileCallback = null
    }

    private var pendingGeolocation: Pair<String, GeolocationPermissions.Callback>? = null
    private val locationPermission = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val granted = grants.values.any { it }
        pendingGeolocation?.let { (origin, callback) -> callback.invoke(origin, granted, false) }
        pendingGeolocation = null
    }

    private val authPrefs by lazy { getSharedPreferences("auth", MODE_PRIVATE) }
    private val exportSaver by lazy { ExportSaver(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        setContentView(buildLayout())
        configureWebView()
        exportSaver.clearOld()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (!handleAuthCallback(intent)) {
            if (savedInstanceState == null || webView.restoreState(savedInstanceState) == null) {
                webView.loadUrl(baseUrl)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleAuthCallback(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }

    private fun buildLayout(): View {
        webView = WebView(this)
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
            progressTintList = android.content.res.ColorStateList.valueOf(ContextCompat.getColor(context, R.color.brand))
        }
        errorView = buildErrorView()

        val root = FrameLayout(this).apply {
            setBackgroundColor(ContextCompat.getColor(context, R.color.surface))
            addView(webView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(errorView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(progress, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))
        }
        // The web UI isn't built around Android's safe-area insets, so keep it clear of the system bars.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        return root
    }

    private fun buildErrorView(): View {
        val onSurface = ContextCompat.getColor(this, R.color.on_surface)
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(ContextCompat.getColor(context, R.color.surface))
            visibility = View.GONE
            addView(TextView(context).apply {
                setText(R.string.offline_title)
                textSize = 20f
                setTextColor(onSurface)
                gravity = Gravity.CENTER
            })
            addView(TextView(context).apply {
                setText(R.string.offline_body)
                setTextColor(onSurface)
                gravity = Gravity.CENTER
                setPadding(0, 16, 0, 32)
            })
            addView(Button(context).apply {
                setText(R.string.retry)
                setOnClickListener {
                    this@MainActivity.errorView.visibility = View.GONE
                    webView.reload()
                }
            })
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        CookieManager.getInstance().setAcceptCookie(true)
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            setGeolocationEnabled(true)
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)
            userAgentString = "$userAgentString StreetSweepAndroid/${BuildConfig.VERSION_NAME}"
        }
        installBridge()
        webView.webViewClient = ShellWebViewClient()
        webView.webChromeClient = ShellChromeClient()
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (policy.isSameSite(url)) enqueueDownload(url, userAgent, contentDisposition, mimeType) else openExternal(url)
        }
    }

    private fun installBridge() {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "StreetSweepAndroid", setOf(baseOrigin)) { _, message, _, isMainFrame, _ ->
                if (isMainFrame) message.data?.let(::onBridgeMessage)
            }
        } else {
            Log.w(TAG, "WebView too old for the export bridge; downloads of generated files are unavailable")
            return
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, bridgeScript, setOf(baseOrigin))
            bridgeAtDocumentStart = true
        }
    }

    private val bridgeScript by lazy { assets.open("bridge.js").bufferedReader().use { it.readText() } }

    private fun onBridgeMessage(raw: String) {
        val msg = runCatching { JSONObject(raw) }.getOrNull() ?: return
        if (msg.optString("type") != "download") return
        val name = ExportFiles.safeName(msg.optString("name"))
        val mime = ExportFiles.mimeFor(name, msg.optString("mime"))
        runCatching {
            val bytes = Base64.decode(msg.getString("data"), Base64.DEFAULT)
            val (uri, savedToDownloads) = exportSaver.save(name, mime, bytes)
            if (savedToDownloads) Toast.makeText(this, getString(R.string.export_saved, name), Toast.LENGTH_SHORT).show()
            startActivity(exportSaver.shareIntent(uri, mime, getString(R.string.share_export)))
        }.onFailure {
            Log.e(TAG, "Export failed", it)
            Toast.makeText(this, getString(R.string.export_failed, name), Toast.LENGTH_LONG).show()
        }
    }

    private fun enqueueDownload(url: String, userAgent: String, contentDisposition: String?, mimeType: String?) {
        val name = ExportFiles.safeName(URLUtil.guessFileName(url, contentDisposition, mimeType))
        val request = DownloadManager.Request(Uri.parse(url))
            .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
            .addRequestHeader("User-Agent", userAgent)
            .setMimeType(mimeType)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(request)
        Toast.makeText(this, getString(R.string.export_saved, name), Toast.LENGTH_SHORT).show()
    }

    private fun startStravaSignIn() {
        val verifier = MobileAuth.newVerifier()
        authPrefs.edit().putString(KEY_VERIFIER, verifier).apply()
        val colors = CustomTabColorSchemeParams.Builder()
            .setToolbarColor(ContextCompat.getColor(this, R.color.brand))
            .build()
        CustomTabsIntent.Builder()
            .setDefaultColorSchemeParams(colors)
            .setShowTitle(true)
            .build()
            .launchUrl(this, Uri.parse(MobileAuth.signInUrl(baseUrl, verifier)))
    }

    private fun handleAuthCallback(intent: Intent?): Boolean {
        val data = intent?.data?.toString() ?: return false
        val code = MobileAuth.codeFromCallback(data) ?: return false
        val verifier = authPrefs.getString(KEY_VERIFIER, null)
        val action = MobileAuth.callbackAction(code, verifier, authPrefs.getString(KEY_HANDLED_CODE, null))
        if (action == CallbackAction.ALREADY_HANDLED) return false
        authPrefs.edit().remove(KEY_VERIFIER).putString(KEY_HANDLED_CODE, code).apply()
        if (verifier == null) {
            Toast.makeText(this, R.string.sign_in_expired, Toast.LENGTH_LONG).show()
            if (webView.url == null) webView.loadUrl(baseUrl)
            return true
        }
        webView.loadUrl(MobileAuth.exchangeUrl(baseUrl, code, verifier))
        return true
    }

    private fun openExternal(url: String) {
        val target = if (url.startsWith("intent:")) {
            runCatching { Intent.parseUri(url, Intent.URI_INTENT_SCHEME) }.getOrNull()?.apply {
                // Never let a page address a specific component or grant itself URI access.
                component = null
                selector = null
                flags = 0
            }
        } else {
            Intent(Intent.ACTION_VIEW, Uri.parse(url))
        }
        if (target == null) return
        target.addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(target)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
        }
    }

    private inner class ShellWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            return when (policy.decide(request.url.toString())) {
                NavigationAction.LOAD -> false
                NavigationAction.STRAVA_SIGN_IN -> { startStravaSignIn(); true }
                NavigationAction.EXTERNAL -> { openExternal(request.url.toString()); true }
            }
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            errorView.visibility = View.GONE
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (!bridgeAtDocumentStart && policy.isSameSite(url)) view.evaluateJavascript(bridgeScript, null)
            if (policy.isSameSite(url) && Uri.parse(url).getQueryParameter("mobileAuthError") != null) {
                Toast.makeText(this@MainActivity, R.string.sign_in_failed, Toast.LENGTH_LONG).show()
            }
            CookieManager.getInstance().flush()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) errorView.visibility = View.VISIBLE
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            recreate()
            return true
        }
    }

    private inner class ShellChromeClient : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            progress.progress = newProgress
            progress.visibility = if (newProgress < 100) View.VISIBLE else View.GONE
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            return try {
                fileChooser.launch(params.createIntent())
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            if (!policy.isSameSite(origin)) {
                callback.invoke(origin, false, false)
                return
            }
            val granted = LOCATION_PERMISSIONS.any {
                ContextCompat.checkSelfPermission(this@MainActivity, it) == PackageManager.PERMISSION_GRANTED
            }
            if (granted) {
                callback.invoke(origin, true, false)
            } else {
                pendingGeolocation = origin to callback
                locationPermission.launch(LOCATION_PERMISSIONS)
            }
        }
    }

    private companion object {
        const val TAG = "StreetSweep"
        const val KEY_VERIFIER = "pending_verifier"
        const val KEY_HANDLED_CODE = "handled_code"
        val LOCATION_PERMISSIONS = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
    }
}
