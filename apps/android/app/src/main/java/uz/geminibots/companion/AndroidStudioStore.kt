package uz.geminibots.companion

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

class AndroidStudioStore(
    context: Context,
    private val tokenStore: BridgeTokenStore,
) : SQLiteOpenHelper(context.applicationContext, DB_NAME, null, DB_VERSION) {

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_STUDIO, Context.MODE_PRIVATE)

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                bot_id TEXT NOT NULL,
                target_mode TEXT NOT NULL DEFAULT 'auto',
                provider_id TEXT NOT NULL DEFAULT 'gemini_studio',
                model_id TEXT NOT NULL DEFAULT 'gemini-4-kripton',
                archived INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                tool_calls_json TEXT,
                screenshot_data_url TEXT,
                bot_name TEXT,
                created_at TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS bots (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                avatar_shape TEXT NOT NULL,
                avatar_finish TEXT NOT NULL,
                system_prompt TEXT NOT NULL,
                model_id TEXT NOT NULL,
                is_builtin INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS paired_desktops (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                lan_ip TEXT,
                lan_port INTEGER NOT NULL DEFAULT 43220,
                lan_token TEXT,
                cloud_device_id TEXT,
                last_seen_at TEXT NOT NULL
            )
            """.trimIndent(),
        )
        seedDefaultBots(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
    }

    private fun nowIso(): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date())
    }

    private fun seedDefaultBots(db: SQLiteDatabase) {
        val now = nowIso()
        val builtIns = listOf(
            arrayOf("direct_model", "Spark", "spark", "gemini_spark", "You are Gemini Minis Spark: fast, accurate multi-surface assistant bridging Android phone & Windows PC Skydive.", "gemini-4-kripton"),
            arrayOf("mini_phone", "Phone Pilot", "blob", "mint_frost", "You automate this Android phone cleanly: inspect UI refs with phone_screen, tap @p refs, check notifications, toggle flashlight, or send SMS/calls.", "gemini-4-kripton"),
            arrayOf("mini_skydive", "PC Skydive", "star", "cyan_prism", "You operate the user's paired Windows PC in real time via pc_skydive_run, pc_status, and pc_live_screen without hesitation.", "gemini-4-kripton"),
            arrayOf("mini_coder", "Coder", "gear", "violet_glass", "You are a crisp engineering specialist delivering concrete code, diagnostics, and verification.", "gemini-4-carbon"),
            arrayOf("mini_planner", "Planner", "cat", "amber_peach", "You break ambiguous multi-step requests across phone & desktop into clear executable steps.", "gemini-4-neon"),
        )
        for (b in builtIns) {
            val cv = ContentValues().apply {
                put("id", b[0])
                put("name", b[1])
                put("avatar_shape", b[2])
                put("avatar_finish", b[3])
                put("system_prompt", b[4])
                put("model_id", b[5])
                put("is_builtin", 1)
                put("created_at", now)
            }
            db.insertWithOnConflict("bots", null, cv, SQLiteDatabase.CONFLICT_IGNORE)
        }
    }

    fun listBots(): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, name, avatar_shape, avatar_finish, system_prompt, model_id, is_builtin FROM bots ORDER BY is_builtin DESC, created_at ASC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                arr.put(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("name", c.getString(1))
                        .put("avatar_shape", c.getString(2))
                        .put("avatar_finish", c.getString(3))
                        .put("system_prompt", c.getString(4))
                        .put("model_id", c.getString(5))
                        .put("is_builtin", c.getInt(6) == 1),
                )
            }
        }
        return arr
    }

    fun getBotById(botId: String): JSONObject? {
        readableDatabase.rawQuery(
            "SELECT id, name, avatar_shape, avatar_finish, system_prompt, model_id, is_builtin FROM bots WHERE id = ? LIMIT 1",
            arrayOf(botId),
        ).use { c ->
            if (!c.moveToFirst()) return null
            return JSONObject()
                .put("id", c.getString(0))
                .put("name", c.getString(1))
                .put("avatar_shape", c.getString(2))
                .put("avatar_finish", c.getString(3))
                .put("system_prompt", c.getString(4))
                .put("model_id", c.getString(5))
                .put("is_builtin", c.getInt(6) == 1)
        }
    }

    fun createCustomBot(name: String, shape: String, finish: String, prompt: String, modelId: String): JSONObject {
        val id = "mini_" + UUID.randomUUID().toString().replace("-", "").take(10)
        val now = nowIso()
        val cv = ContentValues().apply {
            put("id", id)
            put("name", name.trim().ifEmpty { "Custom Mini" })
            put("avatar_shape", shape.trim().ifEmpty { "blob" })
            put("avatar_finish", finish.trim().ifEmpty { "cyan_prism" })
            put("system_prompt", prompt.trim().ifEmpty { "You are a helpful Gemini Mini." })
            put("model_id", modelId.trim().ifEmpty { getDefaultModel() })
            put("is_builtin", 0)
            put("created_at", now)
        }
        writableDatabase.insert("bots", null, cv)
        return getBotById(id) ?: JSONObject().put("id", id)
    }

    fun createConversation(title: String, botId: String, targetMode: String, providerId: String, modelId: String): JSONObject {
        val id = "conv_m_" + UUID.randomUUID().toString().replace("-", "").take(14)
        val now = nowIso()
        val cv = ContentValues().apply {
            put("id", id)
            put("title", title.trim().ifEmpty { "New Chat" }.take(64))
            put("bot_id", botId.ifBlank { "direct_model" })
            put("target_mode", targetMode.ifBlank { "auto" })
            put("provider_id", providerId.ifBlank { getDefaultProvider() })
            put("model_id", modelId.ifBlank { getDefaultModel() })
            put("archived", 0)
            put("created_at", now)
            put("updated_at", now)
        }
        writableDatabase.insert("conversations", null, cv)
        return JSONObject()
            .put("id", id)
            .put("title", cv.getAsString("title"))
            .put("bot_id", cv.getAsString("bot_id"))
            .put("target_mode", cv.getAsString("target_mode"))
            .put("provider_id", cv.getAsString("provider_id"))
            .put("model_id", cv.getAsString("model_id"))
            .put("archived", false)
            .put("updated_at", now)
    }

    fun listConversations(archived: Boolean = false): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, title, bot_id, target_mode, provider_id, model_id, archived, updated_at FROM conversations WHERE archived = ? ORDER BY updated_at DESC LIMIT 60",
            arrayOf(if (archived) "1" else "0"),
        ).use { c ->
            while (c.moveToNext()) {
                arr.put(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("title", c.getString(1))
                        .put("bot_id", c.getString(2))
                        .put("target_mode", c.getString(3))
                        .put("provider_id", c.getString(4))
                        .put("model_id", c.getString(5))
                        .put("archived", c.getInt(6) == 1)
                        .put("updated_at", c.getString(7)),
                )
            }
        }
        return arr
    }

    fun archiveConversation(convId: String, archived: Boolean) {
        val cv = ContentValues().apply {
            put("archived", if (archived) 1 else 0)
            put("updated_at", nowIso())
        }
        writableDatabase.update("conversations", cv, "id = ?", arrayOf(convId))
    }

    fun updateConversationTitleIfDefault(convId: String, firstPrompt: String) {
        val preview = firstPrompt.trim().replace(Regex("\\s+"), " ").take(48)
        if (preview.isEmpty()) return
        writableDatabase.execSQL(
            "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND (title = 'New Chat' OR title = '')",
            arrayOf(preview, nowIso(), convId),
        )
    }

    fun appendMessage(
        convId: String,
        role: String,
        content: String,
        toolCallsJson: String? = null,
        screenshotDataUrl: String? = null,
        botName: String? = null,
    ): String {
        val id = "msg_m_" + UUID.randomUUID().toString().replace("-", "").take(14)
        val now = nowIso()
        val cv = ContentValues().apply {
            put("id", id)
            put("conversation_id", convId)
            put("role", role)
            put("content", content)
            put("tool_calls_json", toolCallsJson)
            put("screenshot_data_url", screenshotDataUrl)
            put("bot_name", botName)
            put("created_at", now)
        }
        writableDatabase.insert("messages", null, cv)
        writableDatabase.execSQL("UPDATE conversations SET updated_at = ? WHERE id = ?", arrayOf(now, convId))
        return id
    }

    fun loadMessages(convId: String): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, role, content, tool_calls_json, screenshot_data_url, bot_name, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
            arrayOf(convId),
        ).use { c ->
            while (c.moveToNext()) {
                val obj = JSONObject()
                    .put("id", c.getString(0))
                    .put("role", c.getString(1))
                    .put("content", c.getString(2))
                    .put("created_at", c.getString(6))
                if (!c.isNull(3) && c.getString(3).isNotBlank()) {
                    try {
                        obj.put("tools", JSONArray(c.getString(3)))
                    } catch (_: Throwable) {
                    }
                }
                if (!c.isNull(4) && c.getString(4).isNotBlank()) {
                    obj.put("screenshot_data_url", c.getString(4))
                }
                if (!c.isNull(5)) {
                    obj.put("bot_name", c.getString(5))
                }
                arr.put(obj)
            }
        }
        return arr
    }

    fun savePairedDesktop(
        id: String,
        name: String,
        lanIp: String?,
        lanPort: Int,
        lanToken: String?,
        cloudDeviceId: String?,
    ) {
        val cv = ContentValues().apply {
            put("id", id)
            put("name", name.ifBlank { "Windows PC" })
            put("lan_ip", lanIp)
            put("lan_port", lanPort)
            put("lan_token", lanToken)
            put("cloud_device_id", cloudDeviceId ?: id)
            put("last_seen_at", nowIso())
        }
        writableDatabase.insertWithOnConflict("paired_desktops", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun listPairedDesktops(): List<JSONObject> {
        val out = mutableListOf<JSONObject>()
        readableDatabase.rawQuery(
            "SELECT id, name, lan_ip, lan_port, lan_token, cloud_device_id, last_seen_at FROM paired_desktops ORDER BY last_seen_at DESC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                out.add(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("name", c.getString(1))
                        .put("lan_ip", c.getString(2) ?: "")
                        .put("lan_port", c.getInt(3))
                        .put("lan_token", c.getString(4) ?: "")
                        .put("cloud_device_id", c.getString(5) ?: c.getString(0))
                        .put("last_seen_at", c.getString(6)),
                )
            }
        }
        return out
    }

    fun forgetPairedDesktop(id: String) {
        writableDatabase.delete("paired_desktops", "id = ?", arrayOf(id))
    }

    /** Probes LAN `/v1/lan/ping` (fast 900ms) + Cloud desktops without returning unverified fake metrics. */
    fun resolveAllDesktopStates(cloudClient: CloudMeshClient?): JSONArray {
        val arr = JSONArray()
        val seenIds = HashSet<String>()
        val cloudMap = HashMap<String, JSONObject>()
        if (cloudClient != null && tokenStore.getCloudJwt().isNotEmpty()) {
            try {
                for (cd in cloudClient.listOnlineDesktops()) {
                    cloudMap[cd.optString("id")] = cd
                }
            } catch (_: Throwable) {
            }
        }

        for (saved in listPairedDesktops()) {
            val id = saved.optString("id")
            seenIds.add(id)
            val ip = saved.optString("lan_ip", "").trim()
            val port = saved.optInt("lan_port", 43220)
            var lanOnline = false
            if (ip.isNotEmpty()) {
                lanOnline = probeLanPing(ip, port)
            }
            val cloudEntry = cloudMap[saved.optString("cloud_device_id", id)] ?: cloudMap[id]
            val cloudOnline = cloudEntry?.optBoolean("online", false) == true
            val transport = when {
                lanOnline -> "wifi_lan"
                cloudOnline -> "cloud_relay"
                else -> "offline"
            }
            arr.put(
                JSONObject()
                    .put("id", id)
                    .put("name", saved.optString("name", "Windows PC"))
                    .put("lan_ip", ip)
                    .put("lan_port", port)
                    .put("lan_online", lanOnline)
                    .put("cloud_online", cloudOnline)
                    .put("transport", transport)
                    .put("paired_via_qr", saved.optString("lan_token", "").isNotEmpty())
                    .put("active_window", cloudEntry?.optJSONObject("telemetry")?.optString("active_window", "") ?: ""),
            )
        }

        // Also surface Cloud desktops under the signed-in account not yet locally paired
        for ((cid, cd) in cloudMap) {
            if (seenIds.contains(cid)) continue
            val online = cd.optBoolean("online", false)
            arr.put(
                JSONObject()
                    .put("id", cid)
                    .put("name", cd.optString("name", "Windows PC"))
                    .put("lan_ip", cd.optString("local_ip", ""))
                    .put("lan_port", 43220)
                    .put("lan_online", false)
                    .put("cloud_online", online)
                    .put("transport", if (online) "cloud_relay" else "offline")
                    .put("paired_via_qr", false)
                    .put("active_window", cd.optJSONObject("telemetry")?.optString("active_window", "") ?: ""),
            )
        }
        return arr
    }

    private fun probeLanPing(ip: String, port: Int): Boolean {
        return try {
            val conn = (URL("http://$ip:$port/v1/lan/ping").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 900
                readTimeout = 900
            }
            val code = conn.responseCode
            conn.disconnect()
            code in 200..299
        } catch (_: Throwable) {
            false
        }
    }

    /** Routes Windows PC commands over 1ms Wi-Fi LAN first, then falls back cleanly to Cloud Relay. */
    fun sendToPairedPc(
        pcId: String?,
        commandType: String,
        payload: JSONObject,
        cloudClient: CloudMeshClient?,
    ): JSONObject {
        val list = listPairedDesktops()
        val chosen = list.firstOrNull { pcId.isNullOrBlank() || it.optString("id") == pcId }
        if (chosen != null) {
            val ip = chosen.optString("lan_ip", "").trim()
            val port = chosen.optInt("lan_port", 43220)
            val tok = chosen.optString("lan_token", "").trim()
            if (ip.isNotEmpty() && tok.isNotEmpty()) {
                try {
                    val conn = (URL("http://$ip:$port/v1/lan/desktop-command").openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        setRequestProperty("Authorization", "Bearer $tok")
                        setRequestProperty("Content-Type", "application/json; charset=utf-8")
                        connectTimeout = 2_200
                        readTimeout = if (commandType == "desktop_prompt") 65_000 else 12_000
                        doOutput = true
                    }
                    try {
                        val body = JSONObject()
                            .put("command_type", commandType)
                            .put("payload", payload)
                        conn.outputStream.use { it.write(body.toString().toByteArray(StandardCharsets.UTF_8)) }
                        val code = conn.responseCode
                        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                        val txt = stream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
                        val res = if (txt.trim().startsWith("{")) JSONObject(txt) else JSONObject()
                        if (code in 200..299 && res.optBoolean("ok", true)) {
                            res.put("transport", "wifi_lan")
                            return res
                        }
                    } finally {
                        conn.disconnect()
                    }
                } catch (_: Throwable) {
                    // Fall through to Cloud Relay
                }
            }
        }

        val cloudTarget = chosen?.optString("cloud_device_id")?.takeIf { it.isNotBlank() } ?: pcId?.trim().orEmpty()
        if (cloudTarget.isNotEmpty() && cloudClient != null && tokenStore.getCloudJwt().isNotEmpty()) {
            val res = cloudClient.sendDesktopCommand(cloudTarget, commandType, payload)
            res.put("transport", "cloud_relay")
            return res
        }

        return JSONObject()
            .put("ok", false)
            .put("error", "No reachable Windows PC found. Scan the QR code from Desktop Phone Dock or sign in to Cloud Relay.")
    }

    // Provider, Model & UI Settings
    fun getDefaultProvider(): String = prefs.getString("default_provider", "gemini_studio") ?: "gemini_studio"
    fun getDefaultModel(): String = prefs.getString("default_model", "gemini-4-kripton") ?: "gemini-4-kripton"
    fun getReasoningEffort(): String = prefs.getString("reasoning_effort", "medium") ?: "medium"
    fun getProviderKey(providerId: String): String = prefs.getString("key_$providerId", "") ?: ""
    fun getLocale(): String = prefs.getString("locale", "en") ?: "en"
    fun getSnowEnabled(): Boolean = prefs.getBoolean("snow_enabled", true)
    fun getAutoSpeak(): Boolean = prefs.getBoolean("auto_speak", false)

    fun saveProviderSettings(
        defaultProvider: String? = null,
        defaultModel: String? = null,
        reasoningEffort: String? = null,
        keysJson: JSONObject? = null,
    ) {
        val ed = prefs.edit()
        defaultProvider?.trim()?.takeIf { it.isNotEmpty() }?.let { ed.putString("default_provider", it) }
        defaultModel?.trim()?.takeIf { it.isNotEmpty() }?.let { ed.putString("default_model", it) }
        reasoningEffort?.trim()?.takeIf { it.isNotEmpty() }?.let { ed.putString("reasoning_effort", it) }
        if (keysJson != null) {
            val it = keysJson.keys()
            while (it.hasNext()) {
                val pid = it.next()
                val kVal = keysJson.optString(pid, "").trim()
                if (kVal.isNotEmpty()) {
                    ed.putString("key_$pid", kVal)
                }
            }
        }
        ed.apply()
    }

    fun saveUiPrefs(locale: String? = null, snowEnabled: Boolean? = null, autoSpeak: Boolean? = null) {
        val ed = prefs.edit()
        locale?.trim()?.takeIf { it in listOf("en", "uz", "ru") }?.let { ed.putString("locale", it) }
        snowEnabled?.let { ed.putBoolean("snow_enabled", it) }
        autoSpeak?.let { ed.putBoolean("auto_speak", it) }
        ed.apply()
    }

    fun applyQrBootstrap(claimResp: JSONObject, matchedLanIp: String) {
        val desktopId = claimResp.optString("desktop_id", "").trim()
        val desktopName = claimResp.optString("desktop_name", "Windows PC").trim()
        val lanPort = claimResp.optInt("desktop_lan_port", 43220)
        val lanToken = claimResp.optString("desktop_lan_token", "").trim()
        val cloudDevId = claimResp.optString("desktop_cloud_device_id", desktopId).trim()
        if (desktopId.isNotEmpty()) {
            savePairedDesktop(desktopId, desktopName, matchedLanIp, lanPort, lanToken, cloudDevId)
        }
        val cloudUrl = claimResp.optString("cloud_base_url", "").trim()
        if (cloudUrl.isNotEmpty()) tokenStore.setCloudBaseUrl(cloudUrl)
        val cloudJwt = claimResp.optString("cloud_jwt", "").trim()
        if (cloudJwt.isNotEmpty()) tokenStore.setCloudJwt(cloudJwt)
        if (!tokenStore.getCloudJwt().isNullOrBlank()) {
            // Ensure cloud device id initialized
            tokenStore.getOrCreateCloudDeviceId()
        }
        val cid = claimResp.optString("cloud_device_id", "").trim()
        val csec = claimResp.optString("cloud_client_secret", "").trim()
        if (cid.isNotEmpty() && csec.isNotEmpty()) {
            tokenStore.setCloudProof(cid, csec)
        }
        val ai = claimResp.optJSONObject("ai_bootstrap")
        if (ai != null) {
            saveProviderSettings(
                defaultProvider = ai.optString("provider_id", ""),
                defaultModel = ai.optString("model_id", ""),
                keysJson = ai.optJSONObject("provider_keys"),
            )
        }
    }

    private fun ensureExtraTables() {
        try {
            writableDatabase.execSQL(
                """
                CREATE TABLE IF NOT EXISTS memories (
                    id TEXT PRIMARY KEY,
                    scope TEXT NOT NULL,
                    key_name TEXT NOT NULL,
                    value_text TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
            )
            writableDatabase.execSQL(
                """
                CREATE TABLE IF NOT EXISTS runs_log (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL,
                    bot_id TEXT NOT NULL,
                    provider_id TEXT NOT NULL,
                    model_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    partial_response TEXT NOT NULL,
                    error_message TEXT,
                    started_at TEXT NOT NULL,
                    ended_at TEXT
                )
                """.trimIndent(),
            )
        } catch (_: Throwable) {
        }
    }

    fun listBotsFull(): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, name, avatar_shape, avatar_finish, system_prompt, model_id, is_builtin FROM bots ORDER BY is_builtin DESC, created_at ASC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                val name = c.getString(1)
                val shape = c.getString(2)
                val finish = c.getString(3)
                val prompt = c.getString(4)
                val modelId = c.getString(5)
                val isBuiltin = c.getInt(6) == 1
                arr.put(
                    JSONObject()
                        .put("id", id)
                        .put("slug", id)
                        .put("name", name)
                        .put("role", if (id == "mini_coder") "Engineer" else "Assistant")
                        .put("system_prompt", prompt)
                        .put("model_policy", modelId)
                        .put("preferred_provider_id", getDefaultProvider())
                        .put("preferred_model_id", modelId)
                        .put("enabled_skills", JSONArray())
                        .put("reasoning_effort", getReasoningEffort())
                        .put("mini_scope", "personal")
                        .put("mini_handle", id)
                        .put("standing_responsibilities", "")
                        .put("allowed_paths", JSONArray())
                        .put("version", 1)
                        .put("avatar_shape", shape)
                        .put("avatar_finish", finish)
                        .put("is_builtin", isBuiltin),
                )
            }
        }
        return arr
    }

    fun updateBot(botId: String, name: String?, prompt: String?, modelId: String?) {
        val cv = ContentValues()
        if (!name.isNullOrBlank()) cv.put("name", name.trim())
        if (!prompt.isNullOrBlank()) cv.put("system_prompt", prompt.trim())
        if (!modelId.isNullOrBlank()) cv.put("model_id", modelId.trim())
        if (cv.size() > 0) {
            writableDatabase.update("bots", cv, "id = ?", arrayOf(botId))
        }
    }

    fun deleteBot(botId: String): Boolean {
        return writableDatabase.delete("bots", "id = ? AND is_builtin = 0", arrayOf(botId)) > 0
    }

    fun listConversationsFull(): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            """
            SELECT c.id, c.title, c.bot_id, c.target_mode, c.provider_id, c.model_id, c.archived, c.created_at, c.updated_at,
                   (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
            FROM conversations c ORDER BY c.updated_at DESC LIMIT 80
            """.trimIndent(),
            null,
        ).use { c ->
            while (c.moveToNext()) {
                val arch = c.getInt(6) == 1
                val updatedAt = c.getString(8)
                arr.put(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("title", c.getString(1))
                        .put("workspace_id", JSONObject.NULL)
                        .put("bot_id", c.getString(2))
                        .put("bot_version", 1)
                        .put("target_mode", c.getString(3))
                        .put("workspace_root", JSONObject.NULL)
                        .put("provider_id", c.getString(4))
                        .put("model_id", c.getString(5))
                        .put("archived", arch)
                        .put("archived_at", if (arch) updatedAt else JSONObject.NULL)
                        .put("created_at", c.getString(7))
                        .put("updated_at", updatedAt)
                        .put("message_count", c.getInt(9)),
                )
            }
        }
        return arr
    }

    fun updateConversationMeta(
        convId: String,
        title: String?,
        botId: String?,
        providerId: String?,
        modelId: String?,
        archived: Boolean?,
    ) {
        val now = nowIso()
        val cv = ContentValues().apply {
            if (!title.isNullOrBlank()) put("title", title.trim().take(64))
            if (!botId.isNullOrBlank()) put("bot_id", botId.trim())
            if (!providerId.isNullOrBlank()) put("provider_id", providerId.trim())
            if (!modelId.isNullOrBlank()) put("model_id", modelId.trim())
            if (archived != null) put("archived", if (archived) 1 else 0)
            put("updated_at", now)
        }
        writableDatabase.update("conversations", cv, "id = ?", arrayOf(convId))
    }

    fun deleteConversation(convId: String) {
        writableDatabase.delete("messages", "conversation_id = ?", arrayOf(convId))
        writableDatabase.delete("conversations", "id = ?", arrayOf(convId))
    }

    fun loadMessagesFull(convId: String): JSONArray {
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, role, content, tool_calls_json, screenshot_data_url, bot_name, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
            arrayOf(convId),
        ).use { c ->
            while (c.moveToNext()) {
                val obj = JSONObject()
                    .put("id", c.getString(0))
                    .put("role", c.getString(1))
                    .put("content", c.getString(2))
                    .put("reasoning_summary", JSONObject.NULL)
                    .put("attachments", JSONArray())
                    .put("usage", JSONObject.NULL)
                    .put("bot_id", JSONObject.NULL)
                    .put("bot_name", if (c.isNull(5)) JSONObject.NULL else c.getString(5))
                    .put("worker_reports", JSONArray())
                    .put("citations", JSONArray())
                    .put("generated_images", JSONArray())
                    .put("created_at", c.getString(6))
                if (!c.isNull(3) && c.getString(3).isNotBlank()) {
                    try {
                        obj.put("tools", JSONArray(c.getString(3)))
                    } catch (_: Throwable) {
                    }
                }
                if (!c.isNull(4) && c.getString(4).isNotBlank()) {
                    obj.put("screenshot_data_url", c.getString(4))
                }
                arr.put(obj)
            }
        }
        return arr
    }

    fun recordRunRow(
        runId: String,
        convId: String,
        botId: String,
        providerId: String,
        modelId: String,
        status: String,
        partial: String = "",
        errorMessage: String? = null,
    ) {
        ensureExtraTables()
        val now = nowIso()
        val cv = ContentValues().apply {
            put("id", runId)
            put("conversation_id", convId)
            put("bot_id", botId)
            put("provider_id", providerId)
            put("model_id", modelId)
            put("status", status)
            put("partial_response", partial)
            if (errorMessage != null) put("error_message", errorMessage)
            put("started_at", now)
            if (status == "completed" || status == "failed" || status == "canceled") {
                put("ended_at", now)
            }
        }
        writableDatabase.insertWithOnConflict("runs_log", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun listRunsForConversation(convId: String): JSONArray {
        ensureExtraTables()
        val arr = JSONArray()
        readableDatabase.rawQuery(
            "SELECT id, conversation_id, bot_id, provider_id, model_id, status, partial_response, error_message, started_at, ended_at FROM runs_log WHERE conversation_id = ? ORDER BY started_at DESC LIMIT 40",
            arrayOf(convId),
        ).use { c ->
            while (c.moveToNext()) {
                arr.put(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("conversation_id", c.getString(1))
                        .put("bot_id", c.getString(2))
                        .put("bot_version", 1)
                        .put("execution_mode", "execute")
                        .put("permission_profile", "auto_approve")
                        .put("provider_id", c.getString(3))
                        .put("model_id", c.getString(4))
                        .put("status", c.getString(5))
                        .put("last_seq", 0)
                        .put("partial_response", c.getString(6))
                        .put("error_message", if (c.isNull(7)) JSONObject.NULL else c.getString(7))
                        .put("started_at", c.getString(8))
                        .put("ended_at", if (c.isNull(9)) JSONObject.NULL else c.getString(9)),
                )
            }
        }
        return arr
    }

    fun listMemories(scopeFilter: String? = null): JSONArray {
        ensureExtraTables()
        val arr = JSONArray()
        val sql = if (scopeFilter.isNullOrBlank()) {
            "SELECT id, scope, key_name, value_text, created_at FROM memories ORDER BY created_at DESC LIMIT 100"
        } else {
            "SELECT id, scope, key_name, value_text, created_at FROM memories WHERE scope = ? ORDER BY created_at DESC LIMIT 100"
        }
        val args = if (scopeFilter.isNullOrBlank()) null else arrayOf(scopeFilter)
        readableDatabase.rawQuery(sql, args).use { c ->
            while (c.moveToNext()) {
                arr.put(
                    JSONObject()
                        .put("id", c.getString(0))
                        .put("scope", c.getString(1))
                        .put("key", c.getString(2))
                        .put("value", c.getString(3))
                        .put("created_at", c.getString(4)),
                )
            }
        }
        return arr
    }

    fun saveMemory(scope: String, key: String, value: String): JSONObject {
        ensureExtraTables()
        val id = "mem_m_" + UUID.randomUUID().toString().replace("-", "").take(12)
        val now = nowIso()
        val cv = ContentValues().apply {
            put("id", id)
            put("scope", scope.ifBlank { "global" })
            put("key_name", key.ifBlank { "note" })
            put("value_text", value)
            put("created_at", now)
        }
        writableDatabase.insertWithOnConflict("memories", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
        return JSONObject()
            .put("id", id)
            .put("scope", cv.getAsString("scope"))
            .put("key", cv.getAsString("key_name"))
            .put("value", value)
            .put("created_at", now)
    }

    fun deleteMemory(id: String) {
        ensureExtraTables()
        writableDatabase.delete("memories", "id = ?", arrayOf(id))
    }

    fun getSettingsMap(): JSONObject {
        val out = JSONObject()
        out.put("locale", JSONObject().put("value", getLocale()).put("updated_at", ""))
        out.put("snow_enabled", JSONObject().put("value", getSnowEnabled().toString()).put("updated_at", ""))
        out.put("voice_auto_speak", JSONObject().put("value", getAutoSpeak().toString()).put("updated_at", ""))
        out.put("default_provider", JSONObject().put("value", getDefaultProvider()).put("updated_at", ""))
        out.put("default_model", JSONObject().put("value", getDefaultModel()).put("updated_at", ""))
        out.put("reasoning_effort", JSONObject().put("value", getReasoningEffort()).put("updated_at", ""))
        for ((k, v) in prefs.all) {
            if (k.startsWith("setting_") && v is String) {
                val cleanKey = k.removePrefix("setting_")
                out.put(cleanKey, JSONObject().put("value", v).put("updated_at", ""))
            }
        }
        return out
    }

    fun putSetting(key: String, value: String) {
        when (key) {
            "locale" -> saveUiPrefs(locale = value)
            "snow_enabled" -> saveUiPrefs(snowEnabled = value == "true" || value == "1")
            "voice_auto_speak" -> saveUiPrefs(autoSpeak = value == "true" || value == "1")
            "default_provider" -> saveProviderSettings(defaultProvider = value)
            "default_model" -> saveProviderSettings(defaultModel = value)
            "reasoning_effort" -> saveProviderSettings(reasoningEffort = value)
            else -> prefs.edit().putString("setting_$key", value).apply()
        }
    }

    fun proxyToPairedPc(
        method: String,
        path: String,
        bodyObj: JSONObject?,
        cloudClient: CloudMeshClient?,
    ): Pair<Int, JSONObject>? {
        val list = listPairedDesktops()
        val chosen = list.firstOrNull() ?: return null
        val ip = chosen.optString("lan_ip", "").trim()
        val port = chosen.optInt("lan_port", 43220)
        val tok = chosen.optString("lan_token", "").trim()
        if (ip.isNotEmpty() && tok.isNotEmpty()) {
            try {
                val conn = (URL("http://$ip:$port/v1/lan/proxy").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Authorization", "Bearer $tok")
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    connectTimeout = 1_800
                    readTimeout = 12_000
                    doOutput = true
                }
                try {
                    val reqPayload = JSONObject()
                        .put("method", method)
                        .put("path", path)
                    if (bodyObj != null) reqPayload.put("body", bodyObj)
                    conn.outputStream.use { it.write(reqPayload.toString().toByteArray(StandardCharsets.UTF_8)) }
                    val code = conn.responseCode
                    val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                    val txt = stream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
                    if (code in 200..299 && txt.trim().startsWith("{")) {
                        val wrap = JSONObject(txt)
                        val st = wrap.optInt("status", 200)
                        val inner = wrap.optJSONObject("body") ?: JSONObject()
                        return st to inner
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Throwable) {
            }
        }
        val cloudTarget = chosen.optString("cloud_device_id", "").trim()
        if (cloudTarget.isNotEmpty() && cloudClient != null && tokenStore.getCloudJwt().isNotEmpty()) {
            val payload = JSONObject().put("method", method).put("path", path)
            if (bodyObj != null) payload.put("body", bodyObj)
            val res = cloudClient.sendDesktopCommand(cloudTarget, "desktop_proxy", payload)
            if (res.optBoolean("ok", false)) {
                val st = res.optInt("status", 200)
                val inner = res.optJSONObject("body") ?: JSONObject()
                return st to inner
            }
        }
        return null
    }

    companion object {
        private const val DB_NAME = "gemini_minis_studio.db"
        private const val DB_VERSION = 1
        private const val PREFS_STUDIO = "gemini_minis_studio_prefs"
    }
}
