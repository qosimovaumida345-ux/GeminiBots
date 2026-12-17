package uz.geminibots.companion

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var tokenStore: BridgeTokenStore
    private lateinit var localController: PhoneController
    private lateinit var store: AndroidStudioStore
    private lateinit var agentEngine: AndroidAgentEngine
    private lateinit var bridge: AndroidStudioBridge
    private lateinit var webView: WebView

    private val bgExecutor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())

    private var speechRecognizer: SpeechRecognizer? = null
    private var voiceLoopActive = false
    private var tts: TextToSpeech? = null
    private var ttsReady = false

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val camOk = grants[Manifest.permission.CAMERA] == true
        if (camOk && pendingOpenQrAfterPerm) {
            pendingOpenQrAfterPerm = false
            launchQrDialogNow()
        }
        emitToJs("phone_status_updated", currentController().getTelemetryJson())
    }

    private var pendingOpenQrAfterPerm = false

    private val statusTick = object : Runnable {
        override fun run() {
            emitToJs("phone_status_updated", currentController().getTelemetryJson())
            mainHandler.postDelayed(this, 6_000L)
        }
    }

    private fun currentController(): PhoneController =
        BridgeForegroundService.activeController ?: localController

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#090A0F")
        window.navigationBarColor = Color.parseColor("#090A0F")
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        tokenStore = BridgeTokenStore(this)
        localController = PhoneController(this, tokenStore)
        BridgeForegroundService.start(this)

        store = AndroidStudioStore(this, tokenStore)
        agentEngine = AndroidAgentEngine(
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

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#090A0F"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mediaPlaybackRequiresUserGesture = false
            addJavascriptInterface(bridge, "GeminiMinisNative")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    return assetLoader.shouldInterceptRequest(request.url)
                }
            }
        }
        setContentView(webView)
        webView.loadUrl("https://appassets.androidplatform.net/assets/studio/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                emitToJs("hardware_back", JSONObject())
            }
        })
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
        voiceLoopActive = false
        speechRecognizer?.destroy()
        tts?.shutdown()
        store.close()
        localController.shutdown()
        bgExecutor.shutdownNow()
        super.onDestroy()
    }

    fun runInBackground(block: () -> Unit) {
        bgExecutor.execute(block)
    }

    fun emitToJs(eventType: String, payload: JSONObject) {
        val typeLit = JSONObject.quote(eventType)
        val payloadStr = payload.toString()
        mainHandler.post {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.__onNativeEvent && window.__onNativeEvent($typeLit, $payloadStr);",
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

    fun startVoiceSession() {
        mainHandler.post {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                permLauncher.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
                emitToJs("voice_state", JSONObject().put("active", false).put("status", "Microphone permission required"))
                return@post
            }
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                emitToJs("voice_state", JSONObject().put("active", false).put("status", "Speech recognition unavailable"))
                return@post
            }
            voiceLoopActive = true
            listenNextUtterance()
        }
    }

    fun stopVoiceSession() {
        mainHandler.post {
            voiceLoopActive = false
            speechRecognizer?.cancel()
            tts?.stop()
            emitToJs("voice_state", JSONObject().put("active", false).put("status", "Stopped"))
        }
    }

    fun stopTtsPlayback() {
        mainHandler.post { tts?.stop() }
    }

    fun speakTextBargeSafe(text: String) {
        mainHandler.post {
            if (!ttsReady) return@post
            val clean = text.replace(Regex("```[\\s\\S]*?```"), " code block ").trim()
            if (clean.isEmpty()) return@post
            tts?.speak(clean.take(450), TextToSpeech.QUEUE_FLUSH, null, "minis_tts")
        }
    }

    private fun listenNextUtterance() {
        if (!voiceLoopActive) return
        speechRecognizer?.destroy()
        val sr = SpeechRecognizer.createSpeechRecognizer(this)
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
                if (voiceLoopActive && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)) {
                    mainHandler.postDelayed({ listenNextUtterance() }, 350L)
                } else if (voiceLoopActive) {
                    voiceLoopActive = false
                    emitToJs("voice_state", JSONObject().put("active", false).put("status", "Voice error $error"))
                }
            }

            override fun onResults(results: Bundle?) {
                val spoken = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                if (spoken.isNotEmpty()) {
                    emitToJs("voice_transcript", JSONObject().put("text", spoken))
                }
                if (voiceLoopActive) {
                    mainHandler.postDelayed({ listenNextUtterance() }, 450L)
                }
            }

            override fun onPartialResults(partialResults: Bundle?) {
                val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                if (partial.isNotEmpty()) {
                    emitToJs("voice_partial", JSONObject().put("text", partial))
                }
            }

            override fun onEvent(eventType: Int, params: Bundle?) {}
        })

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        }
        sr.startListening(intent)
    }
}
