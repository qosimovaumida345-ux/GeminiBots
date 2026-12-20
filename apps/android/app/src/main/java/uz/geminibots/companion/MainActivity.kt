package uz.geminibots.companion

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

object NativeEventHelper {
    const val STATUS_POLL_INTERVAL_MS = 6_000L
    const val STATUS_HEARTBEAT_INTERVAL_MS = 30_000L

    fun buildNativeEventObject(eventType: String, payload: JSONObject): JSONObject {
        val out = JSONObject()
        val keys = payload.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            out.put(k, payload.opt(k))
        }
        out.put("type", eventType)
        return out
    }

    fun statusSignature(telemetry: JSONObject): String {
        val keys = telemetry.keys().asSequence().toList().sorted()
        return keys.joinToString("|") { k -> "$k=${telemetry.opt(k)}" }
    }
}

class StatusPushThrottle(
    private val heartbeatIntervalMs: Long = NativeEventHelper.STATUS_HEARTBEAT_INTERVAL_MS,
) {
    private var lastSignature: String? = null
    private var lastEmitMs: Long = 0L

    @Synchronized
    fun shouldEmit(telemetry: JSONObject, nowMs: Long): Boolean {
        val sig = NativeEventHelper.statusSignature(telemetry)
        val changed = lastSignature == null || sig != lastSignature
        val heartbeatDue = (nowMs - lastEmitMs) >= heartbeatIntervalMs
        return if (changed || heartbeatDue) {
            lastSignature = sig
            lastEmitMs = nowMs
            true
        } else {
            false
        }
    }

    @Synchronized
    fun recordEmitted(telemetry: JSONObject, nowMs: Long) {
        lastSignature = NativeEventHelper.statusSignature(telemetry)
        lastEmitMs = nowMs
    }

    @Synchronized
    fun reset() {
        lastSignature = null
        lastEmitMs = 0L
    }
}

class MainActivity : AppCompatActivity() {
    private lateinit var tokenStore: BridgeTokenStore
    private lateinit var localController: PhoneController
    private lateinit var store: AndroidStudioStore
    private lateinit var agentEngine: AndroidAgentEngine
    private lateinit var bridge: AndroidStudioBridge
    private var fallbackRuntimeServer: AndroidLocalRuntimeServer? = null
    private lateinit var webView: WebView

    private val bgExecutor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())

    private var speechRecognizer: SpeechRecognizer? = null
    private var voiceLoopActive = false
    private var activeSpeechLang = "en-US"
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = fileChooserCallback
        fileChooserCallback = null
        if (cb == null) return@registerForActivityResult
        val data = result.data
        val uris: Array<Uri>? = when {
            result.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> {
                val clip = data.clipData!!
                Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
            }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        cb.onReceiveValue(uris)
    }

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
        val camOk = grants[Manifest.permission.CAMERA] == true
        if (camOk && pendingOpenQrAfterPerm) {
            pendingOpenQrAfterPerm = false
            launchQrDialogNow()
        }
        val micOk = grants[Manifest.permission.RECORD_AUDIO] == true
        if (pendingStartVoiceAfterPerm) {
            pendingStartVoiceAfterPerm = false
            if (micOk) {
                startVoiceSessionWithLocale(activeSpeechLang)
            } else {
                emitToJs(
                    "voice_state",
                    JSONObject()
                        .put("active", false)
                        .put("error", "permission_denied")
                        .put("status", "Microphone permission denied"),
                )
            }
        }
        emitToJs("phone_status_updated", currentController().getTelemetryJson())
    }

    private var pendingOpenQrAfterPerm = false
    private var pendingStartVoiceAfterPerm = false
    private val statusThrottle = StatusPushThrottle(NativeEventHelper.STATUS_HEARTBEAT_INTERVAL_MS)

    private val statusTick = object : Runnable {
        override fun run() {
            val telemetry = currentController().getTelemetryJson()
            val now = SystemClock.elapsedRealtime()
            if (statusThrottle.shouldEmit(telemetry, now)) {
                emitToJs("phone_status_updated", telemetry)
            }
            mainHandler.postDelayed(this, NativeEventHelper.STATUS_POLL_INTERVAL_MS)
        }
    }

    private fun currentController(): PhoneController =
        BridgeForegroundService.activeController ?: localController

    inner class AndroidWebBridge {
        @JavascriptInterface
        fun openQrScanner() {
            openCameraQrScanner()
        }

        @JavascriptInterface
        fun startVoiceInput(lang: String?) {
            startVoiceSessionWithLocale(lang)
        }

        @JavascriptInterface
        fun stopVoiceInput() {
            stopVoiceSession()
        }

        @JavascriptInterface
        fun startVoiceListening() {
            startVoiceSession()
        }

        @JavascriptInterface
        fun stopVoiceListening() {
            stopVoiceSession()
        }

        @JavascriptInterface
        fun speakText(text: String, lang: String?) {
            speakTextBargeSafeWithLocale(text, lang)
        }

        @JavascriptInterface
        fun openExternalUrl(rawUrl: String) {
            val clean = rawUrl.trim()
            if (!clean.startsWith("https://", ignoreCase = true) && !clean.startsWith("http://", ignoreCase = true)) {
                return
            }
            mainHandler.post {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(clean)))
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun getPlatformInfo(): String {
            return JSONObject()
                .put("platform", "android")
                .put("version", BuildConfig.VERSION_NAME)
                .put("runtime_url", "http://127.0.0.1:${AndroidLocalRuntimeHelpers.RUNTIME_PORT}")
                .put("accessibility_enabled", GeminiMinisAccessibilityService.instance != null)
                .toString()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#090A0F")
        window.navigationBarColor = Color.parseColor("#090A0F")
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        tokenStore = BridgeForegroundService.activeTokenStore ?: BridgeTokenStore(this)
        localController = PhoneController(this, tokenStore)
        BridgeForegroundService.start(this)

        store = BridgeForegroundService.activeStore ?: AndroidStudioStore(this, tokenStore)
        agentEngine = BridgeForegroundService.activeAgentEngine ?: AndroidAgentEngine(
            store,
            tokenStore,
            currentController(),
            BridgeForegroundService.activeCloudClient,
        )
        bridge = AndroidStudioBridge(this, store, tokenStore, currentController(), agentEngine) { ev, data ->
            emitToJs(ev, data)
        }

        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale.US
                ttsReady = true
            }
        }
        BridgeForegroundService.ttsSpeakerCallback = { txt, lang ->
            speakTextBargeSafeWithLocale(txt, lang)
        }

        ensureLoopbackServerListening()

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#161618"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mediaPlaybackRequiresUserGesture = false
            addJavascriptInterface(bridge, "GeminiMinisNative")
            addJavascriptInterface(AndroidWebBridge(), "GeminiMinisAndroid")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?,
                ): Boolean {
                    val uri = request?.url ?: return false
                    val host = uri.host?.lowercase(Locale.US).orEmpty()
                    if (host == "127.0.0.1" || host == "localhost") {
                        return false
                    }
                    if (uri.scheme == "geminiminis") {
                        handleOAuthDeepLink(uri)
                        return true
                    }
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    } catch (_: Throwable) {
                    }
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest?) {
                    request?.let { req ->
                        runOnUiThread { req.grant(req.resources) }
                    }
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?,
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    return try {
                        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "*/*"
                        }
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (_: Throwable) {
                        fileChooserCallback = null
                        false
                    }
                }
            }
        }
        setContentView(webView)
        webView.loadUrl("http://127.0.0.1:${AndroidLocalRuntimeHelpers.RUNTIME_PORT}/")

        handleOAuthIntentIfPresent(intent)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (::webView.isInitialized && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    moveTaskToBack(true)
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleOAuthIntentIfPresent(intent)
    }

    private fun handleOAuthIntentIfPresent(intent: Intent?) {
        val uri = intent?.data ?: return
        if (uri.scheme == "geminiminis" && uri.host == "oauth") {
            handleOAuthDeepLink(uri)
        }
    }

    private fun handleOAuthDeepLink(uri: Uri) {
        val jwt = uri.getQueryParameter("access_token")
            ?: uri.getQueryParameter("cloud_jwt")
            ?: uri.getQueryParameter("token")
            ?: ""
        if (jwt.isNotBlank()) {
            tokenStore.setCloudJwt(jwt.trim())
            val devId = uri.getQueryParameter("device_id").orEmpty().trim()
            val secret = uri.getQueryParameter("client_binding_secret").orEmpty().trim()
            if (devId.isNotEmpty() && secret.isNotEmpty()) {
                tokenStore.setCloudProof(devId, secret)
            }
            BridgeForegroundService.reconnectCloud(this)
            emitToJs("oauth_completed", JSONObject().put("ok", true))
            mainHandler.post { webView.reload() }
        }
    }

    private fun ensureLoopbackServerListening() {
        val svcSrv = BridgeForegroundService.activeRuntimeServer
        if (svcSrv != null && svcSrv.isListening()) return
        for (i in 0 until 8) {
            if (BridgeForegroundService.activeRuntimeServer?.isListening() == true) return
            try {
                Thread.sleep(60L)
            } catch (_: Throwable) {
                break
            }
        }
        if (BridgeForegroundService.activeRuntimeServer?.isListening() != true) {
            val srv = AndroidLocalRuntimeServer(
                context = this,
                store = store,
                tokenStore = tokenStore,
                controller = currentController(),
                agentEngine = agentEngine,
                cloudClient = BridgeForegroundService.activeCloudClient,
                ttsCallback = { text, lang -> speakTextBargeSafeWithLocale(text, lang) },
            )
            srv.start()
            fallbackRuntimeServer = srv
        }
    }

    override fun onResume() {
        super.onResume()
        mainHandler.post(statusTick)
    }

    override fun onPause() {
        mainHandler.removeCallbacks(statusTick)
        super.onPause()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(statusTick)
        if (BridgeForegroundService.ttsSpeakerCallback != null) {
            BridgeForegroundService.ttsSpeakerCallback = null
        }
        voiceLoopActive = false
        speechRecognizer?.destroy()
        tts?.shutdown()
        fallbackRuntimeServer?.stop()
        if (BridgeForegroundService.activeStore == null) {
            store.close()
        }
        localController.shutdown()
        bgExecutor.shutdownNow()
        super.onDestroy()
    }

    fun runInBackground(block: () -> Unit) {
        bgExecutor.execute(block)
    }

    fun emitToJs(eventType: String, payload: JSONObject) {
        if (eventType == "phone_status_updated") {
            statusThrottle.recordEmitted(payload, SystemClock.elapsedRealtime())
        }
        val eventJson = NativeEventHelper.buildNativeEventObject(eventType, payload).toString()
        mainHandler.post {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.__onNativeEvent && window.__onNativeEvent($eventJson);",
                    null,
                )
            }
        }
    }

    fun openCameraQrScanner() {
        mainHandler.post {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                launchQrDialogNow()
            } else {
                pendingOpenQrAfterPerm = true
                permLauncher.launch(arrayOf(Manifest.permission.CAMERA))
            }
        }
    }

    private fun launchQrDialogNow() {
        QrScannerDialog(this, this) { rawUri ->
            emitToJs("qr_claim_started", JSONObject().put("raw", rawUri))
            bgExecutor.execute {
                val res = bridge.pairQrUri(rawUri)
                val json = try {
                    JSONObject(res)
                } catch (_: Throwable) {
                    JSONObject().put("ok", false).put("error", "QR handshake failed")
                }
                if (!json.optBoolean("ok", false)) {
                    emitToJs("qr_claim_error", json)
                    mainHandler.post { Toast.makeText(this, json.optString("error", "QR error"), Toast.LENGTH_LONG).show() }
                } else {
                    mainHandler.post { webView.evaluateJavascript("window.location.reload();", null) }
                }
            }
        }.show()
    }

    fun requestAllStudioPermissions() {
        mainHandler.post {
            val perms = mutableListOf(
                Manifest.permission.CAMERA,
                Manifest.permission.READ_CONTACTS,
                Manifest.permission.CALL_PHONE,
                Manifest.permission.READ_SMS,
                Manifest.permission.SEND_SMS,
                Manifest.permission.RECORD_AUDIO,
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                perms.add(Manifest.permission.POST_NOTIFICATIONS)
            }
            permLauncher.launch(perms.toTypedArray())
        }
    }

    fun startVoiceSession() = startVoiceSessionWithLocale(store.getLocale())

    fun startVoiceSessionWithLocale(localeCode: String?) {
        activeSpeechLang = resolveBcp47Locale(localeCode)
        mainHandler.post {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                pendingStartVoiceAfterPerm = true
                permLauncher.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
                emitToJs(
                    "voice_state",
                    JSONObject()
                        .put("active", false)
                        .put("error", "permission_required")
                        .put("status", "Microphone permission required"),
                )
                return@post
            }
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                voiceLoopActive = false
                emitToJs(
                    "voice_state",
                    JSONObject()
                        .put("active", false)
                        .put("error", "recognizer_unavailable")
                        .put("status", "Speech recognition unavailable"),
                )
                return@post
            }
            voiceLoopActive = true
            listenNextUtterance()
        }
    }

    fun stopVoiceSession() {
        mainHandler.post {
            pendingStartVoiceAfterPerm = false
            voiceLoopActive = false
            try {
                speechRecognizer?.stopListening()
                speechRecognizer?.cancel()
                speechRecognizer?.destroy()
            } catch (_: Throwable) {
            }
            speechRecognizer = null
            tts?.stop()
            emitToJs("voice_state", JSONObject().put("active", false).put("status", "Stopped"))
        }
    }

    fun stopTtsPlayback() {
        mainHandler.post { tts?.stop() }
    }

    fun speakTextBargeSafe(text: String) = speakTextBargeSafeWithLocale(text, store.getLocale())

    fun speakTextBargeSafeWithLocale(text: String, localeCode: String?) {
        mainHandler.post {
            if (!ttsReady) return@post
            val clean = text.replace(Regex("```[\\s\\S]*?```"), " code block ").trim()
            if (clean.isEmpty()) return@post
            tts?.language = resolveJavaLocale(localeCode)
            val chunks = chunkTtsText(clean, 2400)
            for ((idx, chunk) in chunks.withIndex()) {
                val mode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                tts?.speak(chunk, mode, null, "minis_tts_$idx")
            }
        }
    }

    private fun chunkTtsText(text: String, maxLen: Int): List<String> {
        if (text.length <= maxLen) return listOf(text)
        val out = mutableListOf<String>()
        var idx = 0
        while (idx < text.length) {
            val end = (idx + maxLen).coerceAtMost(text.length)
            out.add(text.substring(idx, end))
            idx = end
        }
        return out
    }

    private fun resolveBcp47Locale(code: String?): String {
        val norm = code?.trim()?.lowercase(Locale.US).orEmpty()
        return when {
            norm.startsWith("uz") -> "uz-UZ"
            norm.startsWith("ru") -> "ru-RU"
            else -> "en-US"
        }
    }

    private fun resolveJavaLocale(code: String?): Locale {
        val norm = code?.trim()?.lowercase(Locale.US).orEmpty()
        return when {
            norm.startsWith("uz") -> Locale("uz", "UZ")
            norm.startsWith("ru") -> Locale("ru", "RU")
            else -> Locale.US
        }
    }

    private fun listenNextUtterance() {
        if (!voiceLoopActive || isFinishing || isDestroyed) return
        try {
            speechRecognizer?.destroy()
        } catch (_: Throwable) {
        }
        val sr = try {
            SpeechRecognizer.createSpeechRecognizer(this)
        } catch (t: Throwable) {
            voiceLoopActive = false
            speechRecognizer = null
            emitToJs(
                "voice_state",
                JSONObject()
                    .put("active", false)
                    .put("error", "recognizer_error")
                    .put("status", "Speech recognizer failed: ${t.message ?: t.javaClass.simpleName}"),
            )
            return
        }
        speechRecognizer = sr
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {
                tts?.stop()
                emitToJs("voice_state", JSONObject().put("active", true).put("listening", true).put("status", "Listening..."))
            }

            override fun onBeginningOfSpeech() {
                tts?.stop()
                emitToJs("voice_state", JSONObject().put("active", true).put("hearing", true).put("status", "Hearing speech..."))
            }

            override fun onRmsChanged(rmsdB: Float) {
                emitToJs("voice_level", JSONObject().put("rms", rmsdB))
            }

            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onError(error: Int) {
                if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                    voiceLoopActive = false
                    emitToJs(
                        "voice_state",
                        JSONObject()
                            .put("active", false)
                            .put("error", "permission_denied")
                            .put("status", "Microphone permission denied"),
                    )
                } else if (voiceLoopActive && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)) {
                    mainHandler.postDelayed({ listenNextUtterance() }, 350L)
                } else if (voiceLoopActive) {
                    voiceLoopActive = false
                    emitToJs("voice_state", JSONObject().put("active", false).put("error", "recognizer_error").put("status", "Voice error $error"))
                }
            }

            override fun onResults(results: Bundle?) {
                val spoken = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                if (spoken.isNotEmpty()) {
                    emitToJs("voice_transcript", JSONObject().put("text", spoken).put("isFinal", true))
                }
                if (voiceLoopActive) {
                    mainHandler.postDelayed({ listenNextUtterance() }, 450L)
                }
            }

            override fun onPartialResults(partialResults: Bundle?) {
                val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                if (partial.isNotEmpty()) {
                    emitToJs("voice_transcript", JSONObject().put("text", partial).put("isFinal", false))
                }
            }

            override fun onEvent(eventType: Int, params: Bundle?) {}
        })

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, activeSpeechLang)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        }
        try {
            sr.startListening(intent)
        } catch (t: Throwable) {
            voiceLoopActive = false
            try {
                sr.destroy()
            } catch (_: Throwable) {
            }
            speechRecognizer = null
            emitToJs(
                "voice_state",
                JSONObject()
                    .put("active", false)
                    .put("error", "recognizer_error")
                    .put("status", "Speech start failed: ${t.message ?: t.javaClass.simpleName}"),
            )
        }
    }
}
