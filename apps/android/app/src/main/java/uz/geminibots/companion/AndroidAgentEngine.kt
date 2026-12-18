package uz.geminibots.companion

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

object AndroidAgentToolSchema {
    val ALL_TOOL_NAMES = listOf(
        "phone_status",
        "phone_screen",
        "phone_ui_tree",
        "phone_action",
        "phone_contacts",
        "phone_call",
        "phone_sms_list",
        "phone_sms_send",
        "phone_device_control",
        "phone_apps",
        "phone_notifications",
        "phone_list_devices",
        "pc_status",
        "pc_live_screen",
        "pc_skydive_run",
    )

    private fun fn(name: String, desc: String, props: JSONObject, required: List<String> = emptyList()): JSONObject {
        val params = JSONObject()
            .put("type", "object")
            .put("properties", props)
        if (required.isNotEmpty()) {
            params.put("required", JSONArray(required))
        }
        return JSONObject()
            .put("type", "function")
            .put(
                "function",
                JSONObject()
                    .put("name", name)
                    .put("description", desc)
                    .put("parameters", params),
            )
    }

    fun buildToolsJsonArray(): JSONArray {
        val arr = JSONArray()
        arr.put(fn("phone_status", "Read phone battery %, charging status, temperature, Wi-Fi IP, torch state, and foreground app.", JSONObject()))
        arr.put(fn("phone_screen", "Capture live phone screen image and compact @p1..@pN UI refs using AccessibilityService.", JSONObject()))
        arr.put(fn("phone_ui_tree", "Inspect phone @p1..@pN interactive UI elements fast without image encoding.", JSONObject()))
        arr.put(
            fn(
                "phone_action",
                "Control the Android UI: tap (@p ref_id or x,y), long_press, swipe, type_text, back, home, recents, notifications, open_app (package/app), open_url.",
                JSONObject()
                    .put("action", JSONObject().put("type", "string"))
                    .put("ref_id", JSONObject().put("type", "string"))
                    .put("x", JSONObject().put("type", "integer"))
                    .put("y", JSONObject().put("type", "integer"))
                    .put("text", JSONObject().put("type", "string"))
                    .put("package", JSONObject().put("type", "string"))
                    .put("url", JSONObject().put("type", "string"))
                    .put("x1", JSONObject().put("type", "integer"))
                    .put("y1", JSONObject().put("type", "integer"))
                    .put("x2", JSONObject().put("type", "integer"))
                    .put("y2", JSONObject().put("type", "integer")),
                listOf("action"),
            ),
        )
        arr.put(
            fn(
                "phone_contacts",
                "Search Android phone contacts by name or number.",
                JSONObject().put("query", JSONObject().put("type", "string")).put("limit", JSONObject().put("type", "integer")),
            ),
        )
        arr.put(
            fn(
                "phone_call",
                "Open the dialer or place a direct phone call.",
                JSONObject().put("number", JSONObject().put("type", "string")).put("direct", JSONObject().put("type", "boolean")),
                listOf("number"),
            ),
        )
        arr.put(
            fn(
                "phone_sms_list",
                "Read recent SMS inbox messages.",
                JSONObject().put("limit", JSONObject().put("type", "integer")),
            ),
        )
        arr.put(
            fn(
                "phone_sms_send",
                "Send an SMS message to a phone number.",
                JSONObject().put("to", JSONObject().put("type", "string")).put("body", JSONObject().put("type", "string")),
                listOf("to", "body"),
            ),
        )
        arr.put(
            fn(
                "phone_device_control",
                "Hardware/OS control: action='torch'|'volume'|'clipboard_get'|'clipboard_set'|'alarm'.",
                JSONObject()
                    .put("action", JSONObject().put("type", "string"))
                    .put("enabled", JSONObject().put("type", "boolean"))
                    .put("percent", JSONObject().put("type", "integer"))
                    .put("text", JSONObject().put("type", "string"))
                    .put("hour", JSONObject().put("type", "integer"))
                    .put("minute", JSONObject().put("type", "integer")),
                listOf("action"),
            ),
        )
        arr.put(fn("phone_apps", "List installed launchable Android apps with labels and package names.", JSONObject()))
        arr.put(fn("phone_notifications", "Read recent notifications from Android status bar.", JSONObject()))
        arr.put(
            fn(
                "pc_status",
                "Check paired Windows PC online state, active window, and Skydive telemetry over 1ms LAN or Cloud.",
                JSONObject().put("pc_id", JSONObject().put("type", "string")),
            ),
        )
        arr.put(
            fn(
                "pc_live_screen",
                "Capture the live Windows PC screen frame from the paired PC.",
                JSONObject().put("pc_id", JSONObject().put("type", "string")),
            ),
        )
        arr.put(
            fn(
                "pc_skydive_run",
                "Send an autonomous Skydive task to execute directly on the paired Windows PC (e.g., Open Antigravity and check workspace, open Chrome, run build).",
                JSONObject().put("prompt", JSONObject().put("type", "string")).put("pc_id", JSONObject().put("type", "string")),
                listOf("prompt"),
            ),
        )
        arr.put(
            fn(
                "phone_list_devices",
                "List this Android phone and all paired Windows PCs with battery and connection transports.",
                JSONObject(),
            ),
        )
        return arr
    }

    /** Maps canonical Studio model IDs onto upstream provider endpoints & model slugs. */
    fun resolveEndpointAndUpstreamModel(
        providerId: String,
        modelId: String,
        store: AndroidStudioStore,
        tokenStore: BridgeTokenStore,
    ): Triple<String, String, String>? {
        val nimModelMap = mapOf(
            "gemini-4-kripton" to "stepfun-ai/step-5-preview",
            "gemini-4-carbon" to "nvidia/nemotron-3-ultra-550b-a55b",
            "gemini-4-neon" to "minimaxai/minimax-m3.1-flash",
            "gemini-4-argon" to "poolside/laguna-xs-2.1",
            "gemini-4-hydrogen" to "z-ai/glm-5.3-flash",
            "claude-opus-5-5" to "moonshotai/kimi-k3.1-pro",
            "claude-fable-5-2" to "nvidia/nemotron-3.5-super-vl-120b-a12b",
        )
        val pid = providerId.trim().lowercase()
        val jwt = tokenStore.getCloudJwt()
        if ((pid == "gemini_studio" || pid == "gemini_cloud") && jwt.isNotEmpty()) {
            val base = tokenStore.getCloudBaseUrl()
            return Triple("$base/v1/chat/completions", jwt, modelId)
        }
        val nimKey = store.getProviderKey("nvidia_nim")
        if ((pid == "nvidia_nim" || pid == "gemini_studio") && nimKey.isNotEmpty()) {
            val upstream = nimModelMap[modelId] ?: modelId
            return Triple("https://integrate.api.nvidia.com/v1/chat/completions", nimKey, upstream)
        }
        val orKey = store.getProviderKey("openrouter")
        if ((pid == "openrouter" || orKey.isNotEmpty()) && orKey.isNotEmpty()) {
            val upstream = nimModelMap[modelId] ?: modelId
            return Triple("https://openrouter.ai/api/v1/chat/completions", orKey, upstream)
        }
        val gemKey = store.getProviderKey("gemini")
        if (gemKey.isNotEmpty()) {
            val upstream = if (modelId.startsWith("gemini-4")) "gemini-2.5-flash" else modelId
            return Triple("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", gemKey, upstream)
        }
        return null
    }
}

class AndroidAgentEngine(
    private val store: AndroidStudioStore,
    private val tokenStore: BridgeTokenStore,
    private val controller: PhoneController,
    private val cloudClient: CloudMeshClient?,
) {
    fun interface EventSink {
        fun onEvent(eventType: String, payload: JSONObject)
    }

    private val canceled = AtomicBoolean(false)

    fun cancelActiveRun() {
        canceled.set(true)
    }

    fun runTurn(
        convId: String,
        prompt: String,
        botId: String,
        targetMode: String,
        providerId: String,
        modelId: String,
        modeFlagsJson: JSONObject,
        sink: EventSink,
    ) {
        canceled.set(false)
        val bot = store.getBotById(botId) ?: store.getBotById("direct_model")
        val botName = bot?.optString("name", "Spark") ?: "Spark"
        store.updateConversationTitleIfDefault(convId, prompt)

        sink.onEvent(
            "turn_started",
            JSONObject()
                .put("conversation_id", convId)
                .put("bot_name", botName)
                .put("target_mode", targetMode),
        )

        // Direct fast-path when Kai explicitly selects "Windows PC" as target and no complex local orchestration needed
        val route = AndroidAgentToolSchema.resolveEndpointAndUpstreamModel(providerId, modelId, store, tokenStore)
        if (route == null) {
            // If user didn't add an AI key yet BUT a paired Windows PC is online, forward `pc_skydive_run` directly!
            if (targetMode == "pc" || targetMode == "auto") {
                val pcRes = store.sendToPairedPc(null, "desktop_prompt", JSONObject().put("prompt", prompt), cloudClient)
                if (pcRes.optBoolean("ok", false)) {
                    val reply = pcRes.optString("reply", pcRes.optString("summary", "Executed on Windows PC"))
                    val shot = pcRes.optString("screenshot_data_url", "").takeIf { it.isNotBlank() }
                    store.appendMessage(convId, "assistant", reply, JSONArray().put("pc_skydive_run").toString(), shot, botName)
                    if (shot != null) {
                        sink.onEvent("screenshot_captured", JSONObject().put("conversation_id", convId).put("screenshot_data_url", shot))
                    }
                    sink.onEvent(
                        "turn_completed",
                        JSONObject().put("conversation_id", convId).put("content", reply).put("bot_name", botName),
                    )
                    return
                }
            }
            val msg = "Connect via QR code to your Windows PC (which syncs Cloud/AI keys automatically) or enter an NVIDIA NIM / OpenRouter / Gemini key in Models & Keys."
            sink.onEvent("turn_error", JSONObject().put("conversation_id", convId).put("error", msg))
            return
        }

        val (endpointUrl, apiKey, upstreamModel) = route
        val sysPrompt = buildString {
            append(bot?.optString("system_prompt", "You are Gemini Minis on Android.") ?: "You are Gemini Minis on Android.")
            append("\n\nRouting preference: target_mode=").append(targetMode)
            if (modeFlagsJson.optBoolean("goal", false)) append("\n/goal mode active: complete every step reliably and summarize verified results.")
            if (modeFlagsJson.optBoolean("boost", false)) append("\n/boost mode active: double-check edge cases with readbacks.")
            append("\nReply concisely in the user's language (Uzbek, English, or Russian). When operating phone UI or PC, invoke tools directly.")
        }

        val messages = JSONArray()
        messages.put(JSONObject().put("role", "system").put("content", sysPrompt))
        val history = store.loadMessages(convId)
        val startIdx = (history.length() - 14).coerceAtLeast(0)
        for (i in startIdx until history.length()) {
            val h = history.getJSONObject(i)
            val r = h.optString("role", "user")
            if (r == "user" || r == "assistant") {
                messages.put(JSONObject().put("role", r).put("content", h.optString("content", "")))
            }
        }

        val toolsArr = AndroidAgentToolSchema.buildToolsJsonArray()
        val toolsUsed = JSONArray()
        var latestShot: String? = null
        var finalReply = ""

        try {
            for (step in 0 until 10) {
                if (canceled.get()) {
                    sink.onEvent("turn_error", JSONObject().put("conversation_id", convId).put("error", "Canceled by user"))
                    return
                }
                val effort = store.getReasoningEffort()
                val reqBody = JSONObject()
                    .put("model", upstreamModel)
                    .put("messages", messages)
                    .put("tools", toolsArr)
                    .put("max_tokens", 4096)
                    .put("temperature", 0.7)
                    .put("stream", true)
                if (effort == "off") {
                    reqBody.put("chat_template_kwargs", JSONObject().put("enable_thinking", false).put("clear_thinking", true))
                } else {
                    reqBody.put("reasoning_effort", effort)
                }

                val stepRes = streamCompletion(endpointUrl, apiKey, reqBody) { delta ->
                    sink.onEvent("token_delta", JSONObject().put("conversation_id", convId).put("delta", delta))
                }
                val content = stepRes.optString("content", "")
                val toolCalls = stepRes.optJSONArray("tool_calls")
                if (toolCalls == null || toolCalls.length() == 0) {
                    finalReply = content.ifBlank { "Done." }
                    break
                }

                messages.put(
                    JSONObject()
                        .put("role", "assistant")
                        .put("content", if (content.isBlank()) JSONObject.NULL else content)
                        .put("tool_calls", toolCalls),
                )

                for (i in 0 until toolCalls.length()) {
                    if (canceled.get()) break
                    val tc = toolCalls.getJSONObject(i)
                    val tcId = tc.optString("id", "tc_${step}_$i")
                    val fnObj = tc.optJSONObject("function") ?: JSONObject()
                    val fnName = fnObj.optString("name", "")
                    val rawArgs = fnObj.optString("arguments", "{}")
                    val args = try {
                        if (rawArgs.trim().startsWith("{")) JSONObject(rawArgs) else JSONObject()
                    } catch (_: Throwable) {
                        JSONObject()
                    }

                    toolsUsed.put(fnName)
                    sink.onEvent(
                        "tool_started",
                        JSONObject().put("conversation_id", convId).put("tool", fnName),
                    )
                    val rawToolOut = executeTool(fnName, args)
                    val cleanedOut = JSONObject(rawToolOut.toString())
                    val shot = cleanedOut.optString("screenshot_data_url", "")
                    if (shot.startsWith("data:image/")) {
                        latestShot = shot
                        cleanedOut.remove("screenshot_data_url")
                        cleanedOut.put("has_screenshot", true)
                        sink.onEvent(
                            "screenshot_captured",
                            JSONObject().put("conversation_id", convId).put("screenshot_data_url", shot).put("tool", fnName),
                        )
                    }
                    sink.onEvent(
                        "tool_finished",
                        JSONObject().put("conversation_id", convId).put("tool", fnName).put("ok", cleanedOut.optBoolean("ok", true)),
                    )
                    messages.put(
                        JSONObject()
                            .put("role", "tool")
                            .put("tool_call_id", tcId)
                            .put("content", cleanedOut.toString()),
                    )
                }
                if (step == 9 && finalReply.isBlank()) {
                    finalReply = "Completed automated actions."
                }
            }

            if (finalReply.isBlank()) finalReply = "Done."
            store.appendMessage(convId, "assistant", finalReply, toolsUsed.toString(), latestShot, botName)
            sink.onEvent(
                "turn_completed",
                JSONObject()
                    .put("conversation_id", convId)
                    .put("content", finalReply)
                    .put("tools", toolsUsed)
                    .put("screenshot_data_url", latestShot ?: "")
                    .put("bot_name", botName),
            )
        } catch (t: Throwable) {
            val err = t.message ?: t.javaClass.simpleName
            sink.onEvent("turn_error", JSONObject().put("conversation_id", convId).put("error", err))
        }
    }

    private fun executeTool(name: String, args: JSONObject): JSONObject {
        return try {
            when (name) {
                "phone_status" -> controller.getTelemetryJson()
                "phone_screen" -> GeminiMinisAccessibilityService.instance?.captureScreenWithRefs()
                    ?: JSONObject().put("ok", false).put("error", "Enable Gemini Minis Accessibility Service in Android Settings")
                "phone_ui_tree" -> {
                    val acc = GeminiMinisAccessibilityService.instance
                    if (acc != null) JSONObject().put("ok", true).put("ui_refs", acc.dumpUiTree())
                    else JSONObject().put("ok", false).put("error", "Accessibility Service disabled")
                }
                "phone_action" -> {
                    val kind = args.optString("action", "tap").trim().lowercase()
                    when (kind) {
                        "open_app" -> controller.openApp(args.optString("package", "").ifBlank { args.optString("app", "") })
                        "open_url" -> controller.openUrl(args.optString("url", ""))
                        else -> GeminiMinisAccessibilityService.instance?.performUiAction(args, controller)
                            ?: JSONObject().put("ok", false).put("error", "Enable Accessibility Service to tap/type/swipe")
                    }
                }
                "phone_contacts" -> controller.searchContacts(args.optString("query", ""), args.optInt("limit", 20))
                "phone_call" -> controller.placeCall(args.optString("number", ""), args.optBoolean("direct", false))
                "phone_sms_list" -> controller.listSms(args.optInt("limit", 20))
                "phone_sms_send" -> controller.sendSms(args.optString("to", ""), args.optString("body", ""))
                "phone_device_control" -> controller.deviceControl(args)
                "phone_apps" -> controller.listLaunchableApps()
                "phone_notifications" -> JSONObject()
                    .put("ok", true)
                    .put("listener_connected", CompanionNotificationListener.isConnected())
                    .put("notifications", NotificationRingBuffer.snapshotJson(20))
                "phone_list_devices" -> JSONObject()
                    .put("ok", true)
                    .put("phone", controller.getTelemetryJson())
                    .put("desktops", store.resolveAllDesktopStates(cloudClient))
                "pc_status" -> store.sendToPairedPc(args.optString("pc_id", "").ifBlank { null }, "desktop_status", JSONObject(), cloudClient)
                "pc_live_screen" -> store.sendToPairedPc(args.optString("pc_id", "").ifBlank { null }, "desktop_screenshot", JSONObject(), cloudClient)
                "pc_skydive_run" -> store.sendToPairedPc(
                    args.optString("pc_id", "").ifBlank { null },
                    "desktop_prompt",
                    JSONObject().put("prompt", args.optString("prompt", "")),
                    cloudClient,
                )
                else -> JSONObject().put("ok", false).put("error", "Unknown tool '$name'")
            }
        } catch (t: Throwable) {
            JSONObject().put("ok", false).put("error", t.message ?: "Tool error")
        }
    }

    private fun streamCompletion(url: String, apiKey: String, body: JSONObject, onDelta: (String) -> Unit): JSONObject {
        val bodyBytes = body.toString().toByteArray(StandardCharsets.UTF_8)
        val cloudBase = tokenStore.getCloudBaseUrl()
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            setRequestProperty("Authorization", "Bearer $apiKey")
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Accept", "text/event-stream")
            if (url.startsWith(cloudBase)) {
                val pathAndQuery = try {
                    val u = URL(url)
                    u.path + if (!u.query.isNullOrEmpty()) "?${u.query}" else ""
                } catch (_: Throwable) {
                    "/v1/chat/completions"
                }
                for ((k, v) in tokenStore.buildCloudProofHeaders("POST", pathAndQuery, bodyBytes)) {
                    setRequestProperty(k, v)
                }
            }
            connectTimeout = 15_000
            readTimeout = 90_000
            doOutput = true
        }
        try {
            conn.outputStream.use { it.write(bodyBytes) }
            val code = conn.responseCode
            if (code !in 200..299) {
                val errTxt = conn.errorStream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
                throw IllegalStateException("LLM HTTP $code: ${errTxt.take(260)}")
            }
            val contentBuf = StringBuilder()
            val toolAcc = LinkedHashMap<Int, JSONObject>()

            BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use { reader ->
                while (true) {
                    if (canceled.get()) break
                    val line = reader.readLine() ?: break
                    if (!line.startsWith("data:")) continue
                    val raw = line.removePrefix("data:").trim()
                    if (raw == "[DONE]" || raw.isEmpty()) continue
                    val chunk = try {
                        JSONObject(raw)
                    } catch (_: Throwable) {
                        continue
                    }
                    val choices = chunk.optJSONArray("choices") ?: continue
                    if (choices.length() == 0) continue
                    val delta = choices.getJSONObject(0).optJSONObject("delta") ?: continue

                    val txt = delta.optString("content", "")
                    if (txt.isNotEmpty()) {
                        contentBuf.append(txt)
                        onDelta(txt)
                    }

                    val tcs = delta.optJSONArray("tool_calls")
                    if (tcs != null) {
                        for (j in 0 until tcs.length()) {
                            val item = tcs.getJSONObject(j)
                            val idx = item.optInt("index", j)
                            val cur = toolAcc.getOrPut(idx) {
                                JSONObject()
                                    .put("id", item.optString("id", "tc_$idx"))
                                    .put("type", "function")
                                    .put("function", JSONObject().put("name", "").put("arguments", ""))
                            }
                            if (item.has("id") && item.optString("id").isNotEmpty()) {
                                cur.put("id", item.optString("id"))
                            }
                            val fnIn = item.optJSONObject("function")
                            if (fnIn != null) {
                                val fnOut = cur.getJSONObject("function")
                                val namePart = fnIn.optString("name", "")
                                if (namePart.isNotEmpty()) fnOut.put("name", fnOut.optString("name", "") + namePart)
                                val argPart = fnIn.optString("arguments", "")
                                if (argPart.isNotEmpty()) fnOut.put("arguments", fnOut.optString("arguments", "") + argPart)
                            }
                        }
                    }
                }
            }

            val tcArr = JSONArray()
            for (k in toolAcc.keys.sorted()) {
                tcArr.put(toolAcc[k])
            }
            return JSONObject()
                .put("content", contentBuf.toString())
                .put("tool_calls", tcArr)
        } finally {
            conn.disconnect()
        }
    }
}
