package uz.geminibots.companion

import android.content.Intent
import android.provider.Settings
import android.webkit.JavascriptInterface
import org.json.JSONObject

class AndroidStudioBridge(
    private val activity: MainActivity,
    private val store: AndroidStudioStore,
    private val tokenStore: BridgeTokenStore,
    private val controller: PhoneController,
    private val agentEngine: AndroidAgentEngine,
    private val emitEvent: (String, JSONObject) -> Unit,
) {
    private fun cloud(): CloudMeshClient? = BridgeForegroundService.activeCloudClient

    @JavascriptInterface
    fun getBootstrapState(): String {
        val activeConvs = store.listConversations(false)
        val archivedConvs = store.listConversations(true)
        var initialConvId = if (activeConvs.length() > 0) activeConvs.getJSONObject(0).getString("id") else ""
        if (initialConvId.isEmpty()) {
            val created = store.createConversation(
                "New Chat",
                "direct_model",
                "auto",
                store.getDefaultProvider(),
                store.getDefaultModel(),
            )
            initialConvId = created.getString("id")
        }
        val activeConvsFinal = store.listConversations(false)
        val telem = controller.getTelemetryJson()
        val desktops = try {
            store.resolveAllDesktopStates(cloud())
        } catch (_: Throwable) {
            org.json.JSONArray()
        }
        val keysMasked = JSONObject()
            .put("nvidia_nim", store.getProviderKey("nvidia_nim").isNotEmpty())
            .put("openrouter", store.getProviderKey("openrouter").isNotEmpty())
            .put("gemini", store.getProviderKey("gemini").isNotEmpty())
            .put("cloud_jwt", tokenStore.getCloudJwt().isNotEmpty())

        return JSONObject()
            .put("ok", true)
            .put("version", BuildConfig.VERSION_NAME)
            .put("phone", telem)
            .put("pin", tokenStore.getOrCreatePin())
            .put("emergency_stopped", GeminiMinisAccessibilityService.emergencyStopped.get())
            .put("conversations", activeConvsFinal)
            .put("archived_conversations", archivedConvs)
            .put("active_conversation_id", initialConvId)
            .put("messages", store.loadMessages(initialConvId))
            .put("bots", store.listBots())
            .put("desktops", desktops)
            .put("default_provider", store.getDefaultProvider())
            .put("default_model", store.getDefaultModel())
            .put("reasoning_effort", store.getReasoningEffort())
            .put("keys_configured", keysMasked)
            .put("locale", store.getLocale())
            .put("snow_enabled", store.getSnowEnabled())
            .put("auto_speak", store.getAutoSpeak())
            .toString()
    }

    @JavascriptInterface
    fun createConversation(title: String, botId: String, targetMode: String): String {
        val conv = store.createConversation(
            title,
            botId.ifBlank { "direct_model" },
            targetMode.ifBlank { "auto" },
            store.getDefaultProvider(),
            store.getDefaultModel(),
        )
        return JSONObject().put("ok", true).put("conversation", conv).toString()
    }

    @JavascriptInterface
    fun loadMessages(convId: String): String {
        return JSONObject()
            .put("ok", true)
            .put("conversation_id", convId)
            .put("messages", store.loadMessages(convId))
            .toString()
    }

    @JavascriptInterface
    fun archiveConversation(convId: String, archived: Boolean): String {
        store.archiveConversation(convId, archived)
        return JSONObject()
            .put("ok", true)
            .put("conversations", store.listConversations(false))
            .put("archived_conversations", store.listConversations(true))
            .toString()
    }

    @JavascriptInterface
    fun createBot(name: String, shape: String, finish: String, prompt: String, modelId: String): String {
        val bot = store.createCustomBot(name, shape, finish, prompt, modelId)
        return JSONObject().put("ok", true).put("bot", bot).put("bots", store.listBots()).toString()
    }

    @JavascriptInterface
    fun sendMessage(convId: String, prompt: String, botId: String, targetMode: String, modeFlagsJsonStr: String) {
        val cleanPrompt = prompt.trim()
        if (cleanPrompt.isEmpty()) return
        store.appendMessage(convId, "user", cleanPrompt)
        val flags = try {
            if (modeFlagsJsonStr.trim().startsWith("{")) JSONObject(modeFlagsJsonStr) else JSONObject()
        } catch (_: Throwable) {
            JSONObject()
        }
        val provider = store.getDefaultProvider()
        val model = store.getDefaultModel()
        activity.runInBackground {
            agentEngine.runTurn(convId, cleanPrompt, botId, targetMode, provider, model, flags) { type, payload ->
                emitEvent(type, payload)
            }
        }
    }

    @JavascriptInterface
    fun abortActiveRun() {
        agentEngine.cancelActiveRun()
    }

    @JavascriptInterface
    fun startQrScanner() {
        activity.openCameraQrScanner()
    }

    @JavascriptInterface
    fun pairQrUri(rawUri: String): String {
        val payload = QrPairingCodec.parseDesktopQrUri(rawUri)
            ?: return JSONObject().put("ok", false).put("error", "Invalid Gemini Minis QR code URI").toString()
        val claim = QrPairingCodec.claimDesktopQrHandshake(payload, tokenStore, controller)
        if (!claim.optBoolean("ok", false)) {
            return claim.toString()
        }
        store.applyQrBootstrap(claim, claim.optString("matched_lan_ip", ""))
        BridgeForegroundService.reconnectCloud(activity)
        val desktops = store.resolveAllDesktopStates(cloud())
        emitEvent("desktop_paired", JSONObject().put("desktops", desktops).put("paired", claim.optString("desktop_name", "Windows PC")))
        return JSONObject().put("ok", true).put("desktops", desktops).toString()
    }

    @JavascriptInterface
    fun refreshDesktops() {
        activity.runInBackground {
            val desktops = store.resolveAllDesktopStates(cloud())
            emitEvent("desktops_updated", JSONObject().put("desktops", desktops))
        }
    }

    @JavascriptInterface
    fun forgetPc(pcId: String): String {
        store.forgetPairedDesktop(pcId)
        val desktops = store.resolveAllDesktopStates(cloud())
        return JSONObject().put("ok", true).put("desktops", desktops).toString()
    }

    @JavascriptInterface
    fun checkPcStatus(pcId: String) {
        activity.runInBackground {
            val res = store.sendToPairedPc(pcId.ifBlank { null }, "desktop_status", JSONObject(), cloud())
            emitEvent("pc_status_result", res)
        }
    }

    @JavascriptInterface
    fun capturePcScreen(pcId: String) {
        activity.runInBackground {
            val res = store.sendToPairedPc(pcId.ifBlank { null }, "desktop_screenshot", JSONObject(), cloud())
            emitEvent("pc_screen_result", res)
        }
    }

    @JavascriptInterface
    fun runPcPrompt(pcId: String, prompt: String) {
        activity.runInBackground {
            val res = store.sendToPairedPc(pcId.ifBlank { null }, "desktop_prompt", JSONObject().put("prompt", prompt), cloud())
            emitEvent("pc_prompt_result", res)
        }
    }

    @JavascriptInterface
    fun saveProviderSettings(defaultProvider: String, defaultModel: String, reasoningEffort: String, keysJsonStr: String): String {
        val keys = try {
            if (keysJsonStr.trim().startsWith("{")) JSONObject(keysJsonStr) else null
        } catch (_: Throwable) {
            null
        }
        val jwt = keys?.optString("cloud_jwt", "")?.trim().orEmpty()
        if (jwt.isNotEmpty()) {
            tokenStore.setCloudJwt(jwt)
            BridgeForegroundService.reconnectCloud(activity)
        }
        store.saveProviderSettings(defaultProvider, defaultModel, reasoningEffort, keys)
        val keysMasked = JSONObject()
            .put("nvidia_nim", store.getProviderKey("nvidia_nim").isNotEmpty())
            .put("openrouter", store.getProviderKey("openrouter").isNotEmpty())
            .put("gemini", store.getProviderKey("gemini").isNotEmpty())
            .put("cloud_jwt", tokenStore.getCloudJwt().isNotEmpty())
        return JSONObject().put("ok", true).put("keys_configured", keysMasked).toString()
    }

    @JavascriptInterface
    fun toggleTorch(): String {
        val res = controller.setTorch(!controller.torchOn)
        emitEvent("phone_status_updated", controller.getTelemetryJson())
        return res.toString()
    }

    @JavascriptInterface
    fun rotatePin(): String {
        val nextPin = tokenStore.rotatePin()
        return JSONObject().put("ok", true).put("pin", nextPin).toString()
    }

    @JavascriptInterface
    fun requestPermissions() {
        activity.requestAllStudioPermissions()
    }

    @JavascriptInterface
    fun openAccessibilitySettings() {
        activity.runOnUiThread {
            activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
    }

    @JavascriptInterface
    fun openNotificationSettings() {
        activity.runOnUiThread {
            activity.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
    }

    @JavascriptInterface
    fun toggleEmergencyStop(): String {
        val stopped = if (GeminiMinisAccessibilityService.emergencyStopped.get()) {
            GeminiMinisAccessibilityService.clearEmergencyStop()
            false
        } else {
            GeminiMinisAccessibilityService.triggerEmergencyStop()
            true
        }
        return JSONObject().put("ok", true).put("emergency_stopped", stopped).toString()
    }

    @JavascriptInterface
    fun saveUiPrefs(locale: String, snowEnabled: Boolean, autoSpeak: Boolean): String {
        store.saveUiPrefs(locale, snowEnabled, autoSpeak)
        return JSONObject().put("ok", true).toString()
    }

    @JavascriptInterface
    fun startVoiceListening() {
        activity.startVoiceSession()
    }

    @JavascriptInterface
    fun stopVoiceListening() {
        activity.stopVoiceSession()
    }

    @JavascriptInterface
    fun startVoiceInput(lang: String?) {
        activity.startVoiceSessionWithLocale(lang)
    }

    @JavascriptInterface
    fun stopVoiceInput() {
        activity.stopVoiceSession()
    }

    @JavascriptInterface
    fun stopSpeaking() {
        activity.stopTtsPlayback()
    }

    @JavascriptInterface
    fun speakText(text: String) {
        if (store.getAutoSpeak()) {
            activity.speakTextBargeSafe(text)
        }
    }
}
