package uz.geminibots.companion

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var tokenStore: BridgeTokenStore
    private lateinit var localController: PhoneController
    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    private lateinit var statusText: TextView
    private lateinit var pcSpinner: Spinner
    private lateinit var pcPromptInput: EditText
    private lateinit var pcReplyView: TextView
    private lateinit var pcScreenshotView: ImageView
    private lateinit var pinValueText: TextView
    private lateinit var cloudJwtInput: EditText
    private lateinit var stopToggleBtn: Button

    private var onlineDesktopIds: List<String> = emptyList()
    private var speechRecognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var speakReplies = true

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        refreshStatus()
    }

    private val refreshTick = object : Runnable {
        override fun run() {
            refreshStatus()
            mainHandler.postDelayed(this, 4_000L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        tokenStore = BridgeTokenStore(this)
        localController = PhoneController(this, tokenStore)
        BridgeForegroundService.start(this)

        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale.US
                ttsReady = true
            }
        }

        buildUi()
        refreshStatus()
        refreshDesktopList()
    }

    override fun onResume() {
        super.onResume()
        mainHandler.post(refreshTick)
    }

    override fun onPause() {
        mainHandler.removeCallbacks(refreshTick)
        super.onPause()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(refreshTick)
        speechRecognizer?.destroy()
        tts?.shutdown()
        localController.shutdown()
        bgExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun buildUi() {
        val scroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#090A0F"))
            isFillViewport = true
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = dp(16)
            setPadding(pad, dp(24), pad, dp(32))
        }

        // Header
        val title = TextView(this).apply {
            text = "Gemini Minis Companion v${BuildConfig.VERSION_NAME}"
            textSize = 21f
            setTextColor(Color.parseColor("#F8FAFC"))
            setPadding(0, 0, 0, dp(4))
        }
        statusText = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.parseColor("#94A3B8"))
            setPadding(0, 0, 0, dp(14))
        }
        root.addView(title)
        root.addView(statusText)

        // Card 1: Remote Windows PC Control over Cloud Relay
        val pcCard = makeCard()
        pcCard.addView(makeSectionTitle("Remote Control Your Windows PC"))
        pcSpinner = Spinner(this).apply {
            adapter = ArrayAdapter(
                this@MainActivity,
                android.R.layout.simple_spinner_dropdown_item,
                listOf("Tap 'Refresh PCs' after Cloud Sign-in")
            )
        }
        pcCard.addView(pcSpinner)

        val pcQuickRow = makeRow()
        pcQuickRow.addView(makeButton("Refresh PCs", "#1E293B", "#00F0FF") { refreshDesktopList() }, weightParams())
        pcQuickRow.addView(makeButton("PC Status", "#1E293B", "#F8FAFC") { sendDesktopQuick("desktop_status") }, weightParams())
        pcQuickRow.addView(makeButton("PC Screen", "#1E293B", "#8B5CF6") { sendDesktopQuick("desktop_screenshot") }, weightParams())
        pcCard.addView(pcQuickRow)

        pcPromptInput = EditText(this).apply {
            hint = "Ask your Windows PC (e.g. Open Antigravity & check status)..."
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.parseColor("#F8FAFC"))
            setBackgroundColor(Color.parseColor("#0B0E16"))
            val p = dp(12)
            setPadding(p, p, p, p)
        }
        pcCard.addView(pcPromptInput, marginParams(top = dp(10)))

        val pcSendRow = makeRow()
        pcSendRow.addView(makeButton("Send to PC", "#00F0FF", "#090A0F") { sendDesktopPrompt() }, weightParams())
        pcSendRow.addView(makeButton("Speak (Mic)", "#8B5CF6", "#F8FAFC") { startVoiceCommand() }, weightParams())
        pcCard.addView(pcSendRow)

        pcReplyView = TextView(this).apply {
            text = "PC replies and remote actions appear here."
            textSize = 13f
            setTextColor(Color.parseColor("#CBD5E1"))
            setPadding(0, dp(10), 0, 0)
        }
        pcCard.addView(pcReplyView)

        pcScreenshotView = ImageView(this).apply {
            visibility = View.GONE
            adjustViewBounds = true
            maxHeight = dp(240)
            setPadding(0, dp(10), 0, 0)
        }
        pcCard.addView(pcScreenshotView)
        root.addView(pcCard, marginParams(bottom = dp(14)))

        // Card 2: Pairing & Cloud Relay
        val pairCard = makeCard()
        pairCard.addView(makeSectionTitle("USB ADB, Wi-Fi PIN & Cloud Pairing"))
        pinValueText = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.parseColor("#E2E8F0"))
            setPadding(0, 0, 0, dp(8))
        }
        pairCard.addView(pinValueText)

        pairCard.addView(makeButton("Rotate 6-Digit PIN", "#1E293B", "#00F0FF") {
            tokenStore.rotatePin()
            refreshStatus()
        }, marginParams(bottom = dp(10)))

        cloudJwtInput = EditText(this).apply {
            hint = "Paste Gemini Minis Cloud JWT token (from Desktop Settings -> Cloud)"
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.parseColor("#F8FAFC"))
            setText(tokenStore.getCloudJwt())
            setBackgroundColor(Color.parseColor("#0B0E16"))
            val p = dp(12)
            setPadding(p, p, p, p)
        }
        pairCard.addView(cloudJwtInput)
        pairCard.addView(makeButton("Save Cloud JWT & Connect", "#10B981", "#090A0F") {
            tokenStore.setCloudJwt(cloudJwtInput.text.toString())
            BridgeForegroundService.reconnectCloud(this)
            toast("Connecting to Cloud Device Mesh...")
            mainHandler.postDelayed({ refreshDesktopList() }, 1200L)
        }, marginParams(top = dp(8)))
        root.addView(pairCard, marginParams(bottom = dp(14)))

        // Card 3: Phone Self-Test & Permissions
        val ctrlCard = makeCard()
        ctrlCard.addView(makeSectionTitle("Phone Permissions & Controls"))
        val ctrlRow1 = makeRow()
        ctrlRow1.addView(makeButton("Flashlight", "#1E293B", "#F59E0B") { toggleFlashlight() }, weightParams())
        ctrlRow1.addView(makeButton("Permissions", "#1E293B", "#00F0FF") { requestRuntimePermissions() }, weightParams())
        ctrlCard.addView(ctrlRow1)

        val ctrlRow2 = makeRow()
        ctrlRow2.addView(makeButton("Accessibility", "#1E293B", "#F8FAFC") {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }, weightParams())
        ctrlRow2.addView(makeButton("Notifications", "#1E293B", "#F8FAFC") {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }, weightParams())
        ctrlCard.addView(ctrlRow2)

        stopToggleBtn = makeButton("Emergency Stop Automation", "#EF4444", "#FFFFFF") {
            if (GeminiMinisAccessibilityService.emergencyStopped.get()) {
                GeminiMinisAccessibilityService.clearEmergencyStop()
                toast("Phone automation resumed")
            } else {
                GeminiMinisAccessibilityService.triggerEmergencyStop()
                toast("Phone automation paused")
            }
            refreshStatus()
        }
        ctrlCard.addView(stopToggleBtn, marginParams(top = dp(8)))
        root.addView(ctrlCard)

        scroll.addView(root)
        setContentView(scroll)
    }

    private fun refreshStatus() {
        val controller = BridgeForegroundService.activeController ?: localController
        val telem = controller.getTelemetryJson()
        val batt = if (telem.has("battery_pct")) "${telem.getInt("battery_pct")}%" else "--%"
        val charging = if (telem.optBoolean("charging")) " (Charging)" else ""
        val acc = if (telem.optBoolean("accessibility_enabled")) "ON" else "OFF"
        val torch = if (telem.optBoolean("torch_on")) "ON" else "OFF"
        val cloudStatus = BridgeForegroundService.activeCloudClient?.lastCloudStatus ?: "Idle"
        statusText.text = "Battery: $batt$charging | Accessibility: $acc | Torch: $torch\n$cloudStatus"

        val ip = telem.optString("local_ip", "<connect Wi-Fi>")
        val pin = tokenStore.getOrCreatePin()
        val usbPaired = if (tokenStore.readUsbPairToken() != null) "USB Auto-Pair Ready" else "Waiting for USB or PIN"
        val devId = tokenStore.getOrCreateCloudDeviceId()
        pinValueText.text = "Wi-Fi Bridge: http://$ip:${LocalBridgeServer.DEFAULT_PORT}\nPIN: $pin  |  $usbPaired\nDevice ID: $devId"

        val paused = GeminiMinisAccessibilityService.emergencyStopped.get()
        stopToggleBtn.text = if (paused) "Resume Automation (Paused)" else "Emergency Stop Automation"
    }

    private fun refreshDesktopList() {
        val cloud = BridgeForegroundService.activeCloudClient ?: return
        bgExecutor.execute {
            try {
                val desktops = cloud.listOnlineDesktops()
                val ids = desktops.map { it.optString("id") }
                val labels = if (desktops.isEmpty()) {
                    listOf("No Windows PC online on Cloud Relay")
                } else {
                    desktops.map { d ->
                        val name = d.optString("name", "Windows PC")
                        val online = if (d.optBoolean("online")) "Online" else "Offline"
                        "$name ($online)"
                    }
                }
                mainHandler.post {
                    onlineDesktopIds = ids
                    pcSpinner.adapter = ArrayAdapter(
                        this@MainActivity,
                        android.R.layout.simple_spinner_dropdown_item,
                        labels,
                    )
                }
            } catch (t: Throwable) {
                mainHandler.post {
                    pcReplyView.text = "Desktop lookup error: ${t.message}"
                }
            }
        }
    }

    private fun selectedDesktopId(): String? {
        val idx = pcSpinner.selectedItemPosition
        if (idx < 0 || idx >= onlineDesktopIds.size) return null
        return onlineDesktopIds[idx]
    }

    private fun sendDesktopQuick(commandType: String) {
        val desktopId = selectedDesktopId()
        if (desktopId == null) {
            toast("Select an online Windows PC first")
            refreshDesktopList()
            return
        }
        val cloud = BridgeForegroundService.activeCloudClient ?: return
        pcReplyView.text = "Sending $commandType to PC..."
        bgExecutor.execute {
            try {
                val res = cloud.sendDesktopCommand(desktopId, commandType, JSONObject())
                mainHandler.post { handleDesktopResult(res) }
            } catch (t: Throwable) {
                mainHandler.post { pcReplyView.text = "PC command error: ${t.message}" }
            }
        }
    }

    private fun sendDesktopPrompt() {
        val prompt = pcPromptInput.text.toString().trim()
        if (prompt.isEmpty()) {
            toast("Enter a command for your Windows PC")
            return
        }
        val desktopId = selectedDesktopId()
        if (desktopId == null) {
            toast("Refresh PCs & sign in to Cloud Relay first")
            return
        }
        val cloud = BridgeForegroundService.activeCloudClient ?: return
        pcReplyView.text = "Running on Windows PC..."
        bgExecutor.execute {
            try {
                val res = cloud.sendDesktopCommand(
                    desktopId,
                    "desktop_prompt",
                    JSONObject().put("prompt", prompt),
                )
                mainHandler.post { handleDesktopResult(res) }
            } catch (t: Throwable) {
                mainHandler.post { pcReplyView.text = "PC prompt error: ${t.message}" }
            }
        }
    }

    private fun handleDesktopResult(res: JSONObject) {
        if (!res.optBoolean("ok", true)) {
            pcReplyView.text = "PC Error: ${res.optString("error", "Unknown failure")}"
            return
        }
        val reply = res.optString("reply", "").ifBlank { res.toString(2) }
        pcReplyView.text = reply
        val dataUrl = res.optString("screenshot_data_url", "")
        if (dataUrl.contains("base64,")) {
            val b64 = dataUrl.substringAfter("base64,")
            try {
                val raw = Base64.decode(b64, Base64.DEFAULT)
                val bmp = BitmapFactory.decodeByteArray(raw, 0, raw.size)
                if (bmp != null) {
                    pcScreenshotView.setImageBitmap(bmp)
                    pcScreenshotView.visibility = View.VISIBLE
                }
            } catch (_: Throwable) {
            }
        }
        if (speakReplies && ttsReady && res.has("reply")) {
            tts?.speak(reply.take(400), TextToSpeech.QUEUE_FLUSH, null, "pc_reply")
        }
    }

    private fun startVoiceCommand() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permLauncher.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            toast("Speech recognition unavailable on this device")
            return
        }
        speechRecognizer?.destroy()
        val sr = SpeechRecognizer.createSpeechRecognizer(this)
        speechRecognizer = sr
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {
                pcReplyView.text = "Listening for voice command..."
            }

            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onError(error: Int) {
                pcReplyView.text = "Voice recognition error (code $error)"
            }

            override fun onResults(results: Bundle?) {
                val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                val spoken = list?.firstOrNull()?.trim().orEmpty()
                if (spoken.isNotEmpty()) {
                    pcPromptInput.setText(spoken)
                    sendDesktopPrompt()
                }
            }

            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        }
        sr.startListening(intent)
    }

    private fun toggleFlashlight() {
        val controller = BridgeForegroundService.activeController ?: localController
        val res = controller.setTorch(!controller.torchOn)
        if (!res.optBoolean("ok", false)) {
            toast(res.optString("error", "Flashlight toggle failed"))
        }
        refreshStatus()
    }

    private fun requestRuntimePermissions() {
        val perms = mutableListOf(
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

    private fun makeCard(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val p = dp(14)
            setPadding(p, p, p, p)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#12151E"))
                cornerRadius = dp(14).toFloat()
                setStroke(dp(1), Color.parseColor("#252B3B"))
            }
        }
    }

    private fun makeSectionTitle(title: String): TextView {
        return TextView(this).apply {
            text = title
            textSize = 15f
            setTextColor(Color.parseColor("#00F0FF"))
            setPadding(0, 0, 0, dp(8))
        }
    }

    private fun makeRow(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(8), 0, 0)
        }
    }

    private fun makeButton(label: String, bgHex: String, fgHex: String, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(Color.parseColor(fgHex))
            background = GradientDrawable().apply {
                setColor(Color.parseColor(bgHex))
                cornerRadius = dp(10).toFloat()
            }
            val p = dp(8)
            setPadding(p, p, p, p)
            setOnClickListener { onClick() }
        }
    }

    private fun weightParams(): LinearLayout.LayoutParams {
        return LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
            setMargins(dp(3), 0, dp(3), 0)
        }
    }

    private fun marginParams(top: Int = 0, bottom: Int = 0): LinearLayout.LayoutParams {
        return LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            setMargins(0, top, 0, bottom)
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
    }
}
