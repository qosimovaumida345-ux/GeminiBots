package uz.geminibots.companion

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

object AndroidLocalRuntimeHelpers {
    const val RUNTIME_PORT = 43111
    const val COMPUTER_SSE_KEEPALIVE_MS = 15_000L
    const val MAX_STEERING_NOTES = 20
    const val MAX_STEER_CONTINUATIONS = 5
    private val ALLOWED_EXECUTION_MODES = setOf("execute", "plan_only")
    private val ALLOWED_PERMISSION_PROFILES = setOf("ask_every_time", "auto_approve", "full_access")
    private val PC_PROXY_PREFIXES = listOf(
        "/api/computer/",
        "/api/workspaces",
        "/api/browser/",
        "/api/chrome-extension/",
        "/api/mission-control",
        "/api/analytics",
        "/api/schedules",
        "/api/workflows",
        "/api/harness/",
        "/api/cloud-runs",
        "/api/preview/",
        "/api/http/",
        "/api/db/",
        "/api/vault/",
        "/api/ci/",
        "/api/workspace-artifacts",
        "/api/tools/terminal",
        "/api/skydive/",
        "/api/ports",
        "/api/files/",
    )

    fun mimeTypeForPath(path: String): String {
        val clean = path.substringBefore('?').substringBefore('#').lowercase(Locale.US)
        return when {
            clean.endsWith(".html") -> "text/html; charset=utf-8"
            clean.endsWith(".js") || clean.endsWith(".mjs") -> "application/javascript; charset=utf-8"
            clean.endsWith(".css") -> "text/css; charset=utf-8"
            clean.endsWith(".svg") -> "image/svg+xml"
            clean.endsWith(".png") -> "image/png"
            clean.endsWith(".jpg") || clean.endsWith(".jpeg") -> "image/jpeg"
            clean.endsWith(".webp") -> "image/webp"
            clean.endsWith(".ico") -> "image/x-icon"
            clean.endsWith(".woff2") -> "font/woff2"
            clean.endsWith(".woff") -> "font/woff"
            clean.endsWith(".ttf") -> "font/ttf"
            clean.endsWith(".json") -> "application/json; charset=utf-8"
            else -> "application/octet-stream"
        }
    }

    fun resolveStudioAssetRelPath(rawPath: String): String? {
        val path = rawPath.substringBefore('?').trim()
        if (path.startsWith("/api/") || path == "/api" || path == "/health" || path == "/healthz") {
            return null
        }
        if (path.contains("..") || path.contains('\\') || path.contains('\u0000')) {
            return null
        }
        val stripped = path.trimStart('/')
        return if (stripped.isEmpty()) "index.html" else stripped
    }

    fun shouldProxyToPairedPc(path: String): Boolean {
        val clean = path.substringBefore('?')
        return PC_PROXY_PREFIXES.any { clean.startsWith(it) }
    }

    fun offlineFallbackJson(path: String): JSONObject {
        val clean = path.substringBefore('?')
        return when {
            clean == "/api/computer/state" -> JSONObject().put(
                "state",
                JSONObject()
                    .put("active", false)
                    .put("skydive_live", false)
                    .put("mode", "win32_desktop")
                    .put("phase", "idle")
                    .put("glow_mode", "none")
                    .put("desktop_name", "Android")
                    .put("visible_in_ui", false)
                    .put("active_window_title", "")
                    .put("active_url", "")
                    .put("cursor_x", 0)
                    .put("cursor_y", 0)
                    .put("width", 0)
                    .put("height", 0)
                    .put("screenshot_data_url", JSONObject.NULL)
                    .put("accessibility_summary", "")
                    .put("recent_actions", JSONArray())
                    .put("updated_at", ""),
            )
            clean == "/api/computer/overlay-state" -> JSONObject()
                .put("active", false)
                .put("phase", "idle")
                .put("glow_mode", "none")
                .put("skydive_live", false)
                .put("annotations", JSONArray())
            clean == "/api/skydive/live-capabilities" -> JSONObject()
                .put("supported", true)
                .put("active", false)
                .put("models", JSONArray().put("gemini-live-1").put("gemini-4-live"))
                .put("has_gemini_key", false)
                .put("transport", "bidi_ws")
            clean == "/api/workspaces" -> JSONObject().put("workspaces", JSONArray())
            clean.startsWith("/api/browser/profiles") -> JSONObject()
                .put("profiles", JSONArray())
                .put("browser", JSONObject.NULL)
            clean.startsWith("/api/browser/tabs") -> JSONObject().put("tabs", JSONArray())
            clean.startsWith("/api/browser/permissions") -> JSONObject().put("rules", JSONArray())
            clean == "/api/browser/inspect" -> JSONObject().put("events", JSONArray())
            clean == "/api/chrome-extension/status" -> JSONObject()
                .put("connected", false)
                .put("installed", false)
            clean == "/api/mission-control" -> JSONObject()
                .put("ok", true)
                .put("offline", true)
                .put("cloud_runs", JSONArray())
                .put("schedules", JSONArray())
                .put("queues", JSONArray())
                .put("bg_shells", JSONArray())
            clean == "/api/analytics" -> JSONObject()
                .put("ok", true)
                .put("summary", JSONObject().put("total_runs", 0).put("total_cost_usd", 0.0))
                .put("by_model", JSONArray())
                .put("daily", JSONArray())
            clean.startsWith("/api/schedules") -> JSONObject().put("schedules", JSONArray())
            clean.startsWith("/api/workflows") -> JSONObject().put("workflows", JSONArray())
            clean == "/api/harness/summary" -> JSONObject()
                .put("ok", true)
                .put("instincts", JSONArray())
                .put("hooks", JSONArray())
                .put("bg_shells", JSONArray())
            clean.startsWith("/api/harness/instincts") -> JSONObject().put("instincts", JSONArray())
            clean.startsWith("/api/harness/hooks") -> JSONObject().put("hooks", JSONArray())
            clean == "/api/cloud-runs/health" -> JSONObject()
                .put("ok", true)
                .put("offline", true)
                .put("worker_ok", false)
                .put("ram_mb", 0)
            clean.startsWith("/api/cloud-runs") -> JSONObject().put("runs", JSONArray())
            clean.startsWith("/api/workspace-artifacts") -> JSONObject().put("artifacts", JSONArray())
            clean.startsWith("/api/ci/runs") -> JSONObject().put("runs", JSONArray())
            clean.startsWith("/api/ci/watch") -> JSONObject().put("items", JSONArray())
            clean.startsWith("/api/db/connections") -> JSONObject().put("connections", JSONArray())
            clean.startsWith("/api/http/history") -> JSONObject().put("history", JSONArray())
            clean.startsWith("/api/workspaces/rules") -> JSONObject().put("rules", "")
            clean.startsWith("/api/workspaces/prompts") -> JSONObject().put("prompts", JSONArray())
            clean.startsWith("/api/workspaces/diffs") -> JSONObject().put("diffs", JSONArray())
            clean.startsWith("/api/workspaces/errors") -> JSONObject().put("errors", JSONArray())
            clean.startsWith("/api/workspaces/worktrees") -> JSONObject().put("worktrees", JSONArray())
            clean.startsWith("/api/workspaces/checkpoints") -> JSONObject().put("checkpoints", JSONArray())
            clean.startsWith("/api/workspaces/external-edits") -> JSONObject().put("edits", JSONArray())
            clean.startsWith("/api/ports") -> JSONObject().put("ports", JSONArray())
            else -> JSONObject().put("ok", true).put("offline", true)
        }
    }

    fun parseQueryParams(query: String): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        if (query.isBlank()) return map
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val rawK = if (eq >= 0) pair.substring(0, eq) else pair
            val rawV = if (eq >= 0) pair.substring(eq + 1) else ""
            val k = try { URLDecoder.decode(rawK, "UTF-8") } catch (_: Throwable) { rawK }
            val v = try { URLDecoder.decode(rawV, "UTF-8") } catch (_: Throwable) { rawV }
            map[k] = v
        }
        return map
    }

    fun buildChunkedSseFrame(eventId: String?, eventType: String?, dataJson: String): ByteArray {
        val sse = buildString {
            if (!eventId.isNullOrBlank()) append("id: ").append(eventId).append("\n")
            if (!eventType.isNullOrBlank()) append("event: ").append(eventType).append("\n")
            append("data: ").append(dataJson).append("\n\n")
        }.toByteArray(StandardCharsets.UTF_8)
        return encodeHttpChunk(sse)
    }

    fun encodeHttpChunk(payload: ByteArray): ByteArray {
        val prefix = (Integer.toHexString(payload.size) + "\r\n").toByteArray(StandardCharsets.US_ASCII)
        val suffix = "\r\n".toByteArray(StandardCharsets.US_ASCII)
        val out = ByteArray(prefix.size + payload.size + suffix.size)
        System.arraycopy(prefix, 0, out, 0, prefix.size)
        System.arraycopy(payload, 0, out, prefix.size, payload.size)
        System.arraycopy(suffix, 0, out, prefix.size + payload.size, suffix.size)
        return out
    }

    fun mapAgentEventKind(evType: String): String = when (evType) {
        "turn_started" -> "turn_thinking"
        "token_delta" -> "token_delta"
        "tool_started" -> "tool_started"
        "tool_finished" -> "tool_completed"
        "turn_completed" -> "run_completed"
        "turn_error" -> "run_failed"
        else -> evType
    }

    fun buildSseResponseHeaders(keepAlive: Boolean): ByteArray {
        return buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: text/event-stream; charset=utf-8\r\n")
            append("Cache-Control: no-cache\r\n")
            append("X-Accel-Buffering: no\r\n")
            append("Transfer-Encoding: chunked\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Connection: ").append(if (keepAlive) "keep-alive" else "close").append("\r\n\r\n")
        }.toByteArray(StandardCharsets.US_ASCII)
    }

    fun buildKeepaliveSseChunk(): ByteArray {
        return encodeHttpChunk(": keepalive\n\n".toByteArray(StandardCharsets.UTF_8))
    }

    fun streamComputerOverlaySse(
        output: OutputStream,
        initialPayload: JSONObject,
        isRunning: () -> Boolean,
        awaitNextHeartbeat: () -> Boolean,
    ) {
        output.write(buildSseResponseHeaders(keepAlive = true))
        output.write(buildChunkedSseFrame("1", "overlay", initialPayload.toString()))
        output.flush()
        while (isRunning()) {
            val proceed = awaitNextHeartbeat()
            if (!proceed || !isRunning()) break
            output.write(buildKeepaliveSseChunk())
            output.flush()
        }
        try {
            output.write("0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
            output.flush()
        } catch (_: Throwable) {
        }
    }

    fun buildSteerContinuationPrompt(notes: List<String>): String {
        val bullets = notes.joinToString("\n") { "- $it" }
        return "<live_operator_steering>\n$bullets\n</live_operator_steering>\n" +
            "Apply the operator steering update(s) above immediately and continue the task."
    }

    fun isValidExecutionMode(mode: String): Boolean = mode in ALLOWED_EXECUTION_MODES

    fun isValidPermissionProfile(profile: String): Boolean = profile in ALLOWED_PERMISSION_PROFILES

    fun buildVoiceTranscribeRequestPayload(body: JSONObject): Pair<JSONObject?, JSONObject?> {
        val audioBase64 = body.optString("audio_base64", "").trim()
        if (audioBase64.isEmpty()) {
            return null to JSONObject()
                .put("ok", false)
                .put("error", "audio_base64 is required")
                .put("code", "invalid_audio")
        }
        val format = body.optString("format", "")
            .ifBlank { body.optString("mime_format", "") }
            .ifBlank { body.optString("format_hint", "") }
            .ifBlank { "wav" }
            .trim()
        val hintLang = body.optString("hint_lang", "")
            .ifBlank { body.optString("lang", "") }
            .ifBlank { body.optString("locale", "") }
            .trim()
        val req = JSONObject()
            .put("audio_base64", audioBase64)
            .put("format", format)
        if (hintLang.isNotEmpty()) {
            req.put("hint_lang", hintLang)
        }
        return req to null
    }

    fun buildVoiceTranscribeUnconfiguredError(): JSONObject {
        return JSONObject()
            .put("ok", false)
            .put("error", "Cloud Whisper STT is not configured. Sign in to Cloud or use on-device Android speech recognition.")
            .put("code", "stt_unconfigured")
            .put("offline", true)
    }

    fun buildVoiceTranscribeFailure(
        statusCode: Int,
        message: String,
        code: String,
        offline: Boolean,
    ): JSONObject {
        return JSONObject()
            .put("ok", false)
            .put("error", message.ifBlank { "Speech transcription failed" })
            .put("code", code)
            .put("status", statusCode)
            .put("offline", offline)
    }

    fun formatVoiceTranscribeSuccess(
        upstreamJson: JSONObject,
        defaultUpstream: String = "cloud-whisper",
    ): JSONObject? {
        val transcriptObj = upstreamJson.optJSONObject("transcript")
        val text = upstreamJson.optString("text", "").trim()
            .ifEmpty { transcriptObj?.optString("text", "")?.trim().orEmpty() }
            .ifEmpty {
                val rawTranscript = upstreamJson.opt("transcript")
                if (rawTranscript is String) rawTranscript.trim() else ""
            }
        if (text.isEmpty()) return null
        val modelUsed = upstreamJson.optString("model_used", "")
            .ifBlank { transcriptObj?.optString("model_used", "").orEmpty() }
            .ifBlank { upstreamJson.optString("model", "") }
            .ifBlank { "@cf/openai/whisper-large-v3-turbo" }
        val upstream = upstreamJson.optString("provider", "")
            .ifBlank { upstreamJson.optString("upstream", "") }
            .ifBlank { transcriptObj?.optString("upstream", "").orEmpty() }
            .ifBlank { defaultUpstream }
        val transcript = JSONObject()
            .put("text", text)
            .put("model_used", modelUsed)
            .put("upstream", upstream)
        return JSONObject()
            .put("ok", true)
            .put("transcript", transcript)
            .put("text", text)
            .put("upstream", upstream)
    }
}

class AndroidRunControlRegistry(
    private val nowIso: () -> String,
) {
    class RunEventItem(
        val seq: Int,
        val jsonLine: String,
    )

    class QueuedRunRecord(
        val runId: String,
        val convId: String,
        val botId: String,
        val providerId: String,
        val modelId: String,
        val prompt: String,
        val flags: JSONObject,
        val targetMode: String,
        val queuedAt: String,
    )

    class RunSession(
        val runId: String,
        val convId: String,
        val botId: String,
        val providerId: String,
        val modelId: String,
    ) {
        val seqCounter = AtomicInteger(0)
        val events = CopyOnWriteArrayList<RunEventItem>()
        val contentBuf = StringBuilder()
        val done = AtomicBoolean(false)
        val canceled = AtomicBoolean(false)
        val lock = Object()
        val steeringQueue = ArrayDeque<String>()
        var steerContinuations: Int = 0

        @Volatile
        var executionMode: String = "execute"

        @Volatile
        var permissionProfile: String = "auto_approve"

        @Volatile
        var status: String = "running"

        @Volatile
        var pendingChoiceId: String? = null

        @Volatile
        var resolvedChoice: JSONObject? = null
    }

    private val sessions = ConcurrentHashMap<String, RunSession>()
    private val queueLock = Object()
    private val queuedRuns = ArrayDeque<QueuedRunRecord>()

    fun registerSession(sess: RunSession) {
        sessions[sess.runId] = sess
    }

    fun getSession(runId: String): RunSession? = sessions[runId]

    fun activeSessions(): Collection<RunSession> = sessions.values

    fun enqueueRun(record: QueuedRunRecord, sess: RunSession): Int {
        sess.status = "queued"
        sessions[sess.runId] = sess
        val position = synchronized(queueLock) {
            queuedRuns.addLast(record)
            queuedRuns.size
        }
        return position
    }

    fun popNextQueuedRun(): QueuedRunRecord? {
        return synchronized(queueLock) {
            if (queuedRuns.isEmpty()) null else queuedRuns.removeFirst()
        }
    }

    fun isQueued(runId: String): Boolean {
        return synchronized(queueLock) {
            queuedRuns.any { it.runId == runId }
        }
    }

    fun cancelQueuedRun(runId: String): Boolean {
        val removed = synchronized(queueLock) {
            val idx = queuedRuns.indexOfFirst { it.runId == runId }
            if (idx >= 0) {
                queuedRuns.removeAt(idx)
                true
            } else {
                false
            }
        }
        if (removed) {
            sessions[runId]?.let { s ->
                s.canceled.set(true)
                s.status = "canceled"
                appendEvent(s, "run_canceled", "Removed from queue", JSONObject())
                s.done.set(true)
                synchronized(s.lock) { s.lock.notifyAll() }
            }
        }
        return removed
    }

    fun listQueuedRuns(convIdFilter: String? = null): JSONArray {
        val arr = JSONArray()
        synchronized(queueLock) {
            var pos = 0
            for (item in queuedRuns) {
                if (!convIdFilter.isNullOrBlank() && item.convId != convIdFilter) continue
                pos += 1
                arr.put(
                    JSONObject()
                        .put("run_id", item.runId)
                        .put("conversation_id", item.convId)
                        .put("bot_id", item.botId)
                        .put("goal", item.prompt)
                        .put("position", pos)
                        .put("queued_at", item.queuedAt)
                        .put("status", "queued"),
                )
            }
        }
        return arr
    }

    fun appendEvent(sess: RunSession, kind: String, summary: String, payload: JSONObject) {
        val seq = sess.seqCounter.incrementAndGet()
        val evJson = JSONObject()
            .put("run_id", sess.runId)
            .put("seq", seq)
            .put("timestamp", nowIso())
            .put("kind", kind)
            .put("agent_id", sess.botId)
            .put("tool_call_id", JSONObject.NULL)
            .put("summary", summary)
            .put("artifact_id", JSONObject.NULL)
            .put("payload", payload)
            .toString()
        sess.events.add(RunEventItem(seq, evJson))
        synchronized(sess.lock) {
            sess.lock.notifyAll()
        }
    }

    fun pushSteeringNote(runId: String, rawMessage: String): Triple<Int, String, JSONObject> {
        val msg = rawMessage.trim()
        if (msg.isEmpty()) {
            return Triple(400, "Bad Request", JSONObject().put("ok", false).put("error", "Steering message cannot be empty"))
        }
        val sess = sessions[runId]
        if (sess == null || sess.done.get() || sess.canceled.get()) {
            return Triple(409, "Conflict", JSONObject().put("ok", false).put("error", "Run is not active for live steering"))
        }
        val count = synchronized(sess.lock) {
            if (sess.steeringQueue.size >= AndroidLocalRuntimeHelpers.MAX_STEERING_NOTES) {
                sess.steeringQueue.removeFirst()
            }
            sess.steeringQueue.addLast(msg)
            sess.steeringQueue.size
        }
        appendEvent(
            sess,
            "run_steered",
            "Steering note queued ($count pending)",
            JSONObject()
                .put("queued", true)
                .put("message", msg)
                .put("notes", JSONArray().put(msg))
                .put("steering_count", count),
        )
        return Triple(
            200,
            "OK",
            JSONObject()
                .put("ok", true)
                .put("run_id", runId)
                .put("queued", true)
                .put("steering_count", count),
        )
    }

    fun drainSteeringNotes(runId: String): List<String> {
        val sess = sessions[runId] ?: return emptyList()
        return synchronized(sess.lock) {
            if (sess.steeringQueue.isEmpty()) {
                emptyList()
            } else {
                val out = sess.steeringQueue.toList()
                sess.steeringQueue.clear()
                out
            }
        }
    }

    fun updateRunPolicy(
        runId: String,
        requestedMode: String?,
        requestedProfile: String?,
    ): Triple<Int, String, JSONObject> {
        val sess = sessions[runId]
            ?: return Triple(404, "Not Found", JSONObject().put("ok", false).put("error", "Run not found"))
        val cleanMode = requestedMode?.trim()?.takeIf { it.isNotEmpty() }
        val cleanProfile = requestedProfile?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanMode != null && !AndroidLocalRuntimeHelpers.isValidExecutionMode(cleanMode)) {
            return Triple(
                400,
                "Bad Request",
                JSONObject().put("ok", false).put("error", "Invalid execution_mode '$cleanMode'"),
            )
        }
        if (cleanProfile != null && !AndroidLocalRuntimeHelpers.isValidPermissionProfile(cleanProfile)) {
            return Triple(
                400,
                "Bad Request",
                JSONObject().put("ok", false).put("error", "Invalid permission_profile '$cleanProfile'"),
            )
        }
        if (cleanMode != null) sess.executionMode = cleanMode
        if (cleanProfile != null) sess.permissionProfile = cleanProfile
        val nextMode = sess.executionMode
        val nextProfile = sess.permissionProfile
        appendEvent(
            sess,
            "policy_updated",
            "Policy updated: $nextMode / $nextProfile",
            JSONObject()
                .put("execution_mode", nextMode)
                .put("permission_profile", nextProfile),
        )
        return Triple(
            200,
            "OK",
            JSONObject()
                .put("ok", true)
                .put("execution_mode", nextMode)
                .put("permission_profile", nextProfile),
        )
    }

    fun registerPendingChoice(runId: String, choiceId: String): Boolean {
        val sess = sessions[runId] ?: return false
        sess.pendingChoiceId = choiceId.trim()
        return true
    }

    fun submitChoice(runId: String, body: JSONObject): Triple<Int, String, JSONObject> {
        val choiceId = body.optString("choice_id", "").trim()
        if (choiceId.isEmpty()) {
            return Triple(400, "Bad Request", JSONObject().put("ok", false).put("error", "choice_id is required"))
        }
        val sess = sessions[runId]
        if (sess == null || sess.pendingChoiceId != choiceId) {
            return Triple(
                404,
                "Not Found",
                JSONObject().put("ok", false).put("error", "Pending choice not found or already resolved"),
            )
        }
        val selectedIds = body.optJSONArray("selected_ids") ?: JSONArray()
        val customText = body.optString("custom_text", "").trim()
        val answers = body.optJSONArray("answers") ?: JSONArray()
        val resolved = JSONObject()
            .put("choice_id", choiceId)
            .put("selected_ids", selectedIds)
            .put("custom_text", customText)
            .put("answers", answers)
        synchronized(sess.lock) {
            if (sess.pendingChoiceId != choiceId) {
                return Triple(
                    404,
                    "Not Found",
                    JSONObject().put("ok", false).put("error", "Pending choice not found or already resolved"),
                )
            }
            sess.pendingChoiceId = null
            sess.resolvedChoice = resolved
            sess.lock.notifyAll()
        }
        appendEvent(sess, "user_choice_resolved", "User choice submitted", resolved)
        return Triple(200, "OK", JSONObject().put("ok", true).put("run_id", runId).put("choice_id", choiceId))
    }
}

class AndroidLocalRuntimeServer(
    private val context: Context,
    private val store: AndroidStudioStore,
    private val tokenStore: BridgeTokenStore,
    private val controller: PhoneController,
    private val agentEngine: AndroidAgentEngine,
    private val cloudClient: CloudMeshClient? = null,
    private val ttsCallback: ((String, String) -> Unit)? = null,
    private val port: Int = AndroidLocalRuntimeHelpers.RUNTIME_PORT,
) {
    private val appContext = context.applicationContext
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val workers = Executors.newCachedThreadPool()
    private val sseShutdownLock = Object()
    private val openSseSockets = ConcurrentHashMap.newKeySet<Socket>()
    private val localRunActive = AtomicBoolean(false)
    private val runRegistry = AndroidRunControlRegistry { nowIso() }

    private fun nowIso(): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date())
    }

    fun start() {
        if (!running.compareAndSet(false, true)) return
        val acceptThread = Thread({
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress("127.0.0.1", port))
                serverSocket = ss
                while (running.get()) {
                    try {
                        val client = ss.accept()
                        workers.execute { handleSocket(client) }
                    } catch (_: Throwable) {
                        if (!running.get()) break
                    }
                }
            } catch (_: Throwable) {
                running.set(false)
            }
        }, "AndroidLocalRuntimeAccept")
        acceptThread.isDaemon = true
        acceptThread.start()
    }

    fun stop() {
        running.set(false)
        synchronized(sseShutdownLock) {
            sseShutdownLock.notifyAll()
        }
        for (sock in openSseSockets) {
            try {
                sock.close()
            } catch (_: Throwable) {
            }
        }
        openSseSockets.clear()
        try {
            serverSocket?.close()
        } catch (_: Throwable) {
        }
        serverSocket = null
        workers.shutdownNow()
    }

    fun isListening(): Boolean = running.get() && serverSocket != null && serverSocket?.isClosed == false

    private fun handleSocket(socket: Socket) {
        try {
            socket.soTimeout = 15_000
            val input = BufferedInputStream(socket.getInputStream())
            val output = socket.getOutputStream()
            val req = readHttpRequest(input) ?: return

            if (req.method == "OPTIONS") {
                writeEmptyStatus(output, 204, "No Content")
                return
            }

            if (req.method == "GET" && req.path.startsWith("/api/runs/") && req.path.endsWith("/events")) {
                val runId = decodeSegment(req.path.removePrefix("/api/runs/").removeSuffix("/events"))
                handleRunEventsSse(socket, output, runId, req.query)
                return
            }

            if (req.method == "GET" && req.path == "/api/computer/stream") {
                handleComputerStreamSse(socket, output)
                return
            }

            if (req.method == "GET" && req.path == "/api/skydive/live-ws") {
                handleSingleShotSse(output, "live_status", JSONObject().put("active", false))
                return
            }

            if (req.method == "GET") {
                val assetRel = AndroidLocalRuntimeHelpers.resolveStudioAssetRelPath(req.path)
                if (assetRel != null) {
                    serveStudioAsset(output, assetRel)
                    return
                }
            }

            val (statusCode, statusText, jsonBody) = dispatchApi(req)
            writeJson(output, statusCode, statusText, jsonBody.toString())
        } catch (_: Throwable) {
        } finally {
            try {
                socket.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun readHttpRequest(input: InputStream): ParsedHttpRequest? {
        val headerBuf = ByteArrayOutputStream()
        var state = 0
        while (headerBuf.size() < 32 * 1024) {
            val b = input.read()
            if (b == -1) break
            headerBuf.write(b)
            state = when (state) {
                0 -> if (b == '\r'.code) 1 else 0
                1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
                2 -> if (b == '\r'.code) 3 else 0
                3 -> if (b == '\n'.code) 4 else if (b == '\r'.code) 1 else 0
                else -> 0
            }
            if (state == 4) break
        }
        val rawHeaders = headerBuf.toString("ISO-8859-1")
        val lines = rawHeaders.split("\r\n").filter { it.isNotEmpty() }
        if (lines.isEmpty()) return null
        val (method, path, query) = LocalBridgeHttpParser.parseRequestLine(lines[0]) ?: return null
        val (headers, contentLen) = LocalBridgeHttpParser.parseHeadersAndContentLength(lines.drop(1))
        val bodyBytes = if (contentLen > 0) {
            val buf = ByteArray(contentLen)
            var offset = 0
            while (offset < contentLen) {
                val n = input.read(buf, offset, contentLen - offset)
                if (n <= 0) break
                offset += n
            }
            String(buf, 0, offset, StandardCharsets.UTF_8)
        } else {
            ""
        }
        return ParsedHttpRequest(method, path, query, headers, bodyBytes)
    }

    private fun serveStudioAsset(output: OutputStream, relPath: String) {
        val assets = appContext.assets
        var chosenPath = relPath
        val bytes = try {
            assets.open("studio/$chosenPath").use { it.readBytes() }
        } catch (_: FileNotFoundException) {
            chosenPath = "index.html"
            try {
                assets.open("studio/index.html").use { it.readBytes() }
            } catch (_: Throwable) {
                writeJson(output, 404, "Not Found", JSONObject().put("error", "Studio UI assets missing").toString())
                return
            }
        }
        val mime = AndroidLocalRuntimeHelpers.mimeTypeForPath(chosenPath)
        val cacheHdr = if (chosenPath.startsWith("assets/")) {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        }
        val hdr = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: ").append(mime).append("\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Cache-Control: ").append(cacheHdr).append("\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.US_ASCII)
        output.write(hdr)
        output.write(bytes)
        output.flush()
    }

    private fun writeEmptyStatus(output: OutputStream, code: Int, text: String) {
        val hdr = buildString {
            append("HTTP/1.1 ").append(code).append(' ').append(text).append("\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS\r\n")
            append("Access-Control-Allow-Headers: Content-Type, Authorization\r\n")
            append("Content-Length: 0\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.US_ASCII)
        output.write(hdr)
        output.flush()
    }

    private fun writeJson(output: OutputStream, code: Int, text: String, jsonBody: String) {
        val bytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
        val hdr = buildString {
            append("HTTP/1.1 ").append(code).append(' ').append(text).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Cache-Control: no-store\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.US_ASCII)
        output.write(hdr)
        output.write(bytes)
        output.flush()
    }

    private fun dispatchApi(req: ParsedHttpRequest): Triple<Int, String, JSONObject> {
        val path = req.path
        val method = req.method
        val query = AndroidLocalRuntimeHelpers.parseQueryParams(req.query)
        val body = try {
            if (req.body.trim().startsWith("{")) JSONObject(req.body) else JSONObject()
        } catch (_: Throwable) {
            JSONObject()
        }

        // 1. Health / Recovery / Updates / Settings
        if (path == "/health" || path == "/healthz") {
            return Triple(
                200,
                "OK",
                JSONObject()
                    .put("status", "ok")
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("platform", "android"),
            )
        }
        if (path == "/api/updates/check") {
            return Triple(
                200,
                "OK",
                JSONObject()
                    .put("has_update", false)
                    .put("current_version", BuildConfig.VERSION_NAME)
                    .put("latest_version", BuildConfig.VERSION_NAME)
                    .put("notes", ""),
            )
        }
        if (path == "/api/recovery") {
            return Triple(200, "OK", JSONObject().put("items", JSONArray()))
        }
        if (path == "/api/settings") {
            if (method == "PUT" || method == "POST") {
                val k = body.optString("key", "").trim()
                val v = body.optString("value", "")
                if (k.isNotEmpty()) {
                    store.putSetting(k, v)
                }
                return Triple(200, "OK", JSONObject().put("ok", true).put("updated_at", nowIso()))
            }
            return Triple(
                200,
                "OK",
                JSONObject()
                    .put("scope", query["scope"] ?: "global")
                    .put("settings", store.getSettingsMap()),
            )
        }

        // 2. Providers & Models
        if (path == "/api/providers" && method == "GET") {
            val provs = JSONArray()
                .put(buildProviderObj("gemini_studio", "Gemini 4 Cloud", "gemini_cloud", tokenStore.getCloudBaseUrl(), false, tokenStore.getCloudJwt().isNotEmpty(), "gemini-4-kripton"))
                .put(buildProviderObj("nvidia_nim", "NVIDIA NIM", "nvidia_nim", "https://integrate.api.nvidia.com/v1", true, store.getProviderKey("nvidia_nim").isNotEmpty(), "gemini-4-kripton"))
                .put(buildProviderObj("openrouter", "OpenRouter", "openrouter", "https://openrouter.ai/api/v1", true, store.getProviderKey("openrouter").isNotEmpty(), "claude-opus-5-5"))
                .put(buildProviderObj("gemini", "Google Gemini Direct", "gemini", "https://generativelanguage.googleapis.com/v1beta/openai", true, store.getProviderKey("gemini").isNotEmpty(), "gemini-3.5-flash-lite"))
            return Triple(200, "OK", JSONObject().put("providers", provs))
        }
        if (path.startsWith("/api/providers/") && path.endsWith("/key") && (method == "POST" || method == "PUT")) {
            val pid = decodeSegment(path.removePrefix("/api/providers/").removeSuffix("/key"))
            val apiKey = body.optString("api_key", "").trim()
            store.saveProviderSettings(keysJson = JSONObject().put(pid, apiKey))
            return Triple(200, "OK", JSONObject().put("ok", true).put("provider_id", pid).put("masked_preview", "****${apiKey.takeLast(4)}"))
        }
        if (path.startsWith("/api/providers/") && path.endsWith("/test") && method == "POST") {
            val pid = decodeSegment(path.removePrefix("/api/providers/").removeSuffix("/test"))
            val ok = (pid == "gemini_studio" && tokenStore.getCloudJwt().isNotEmpty()) || store.getProviderKey(pid).isNotEmpty()
            return Triple(200, "OK", JSONObject().put("report", JSONObject().put("ok", ok).put("provider_id", pid).put("status", if (ok) "ready" else "missing_key")))
        }
        if (path == "/api/models" && method == "GET") {
            val filterPid = query["provider_id"]
            val list = buildCatalogModels(filterPid)
            return Triple(200, "OK", JSONObject().put("models", list))
        }
        if (path == "/api/models/refresh" && method == "POST") {
            return Triple(200, "OK", JSONObject().put("models", buildCatalogModels(body.optString("provider_id", "").ifBlank { null })).put("refreshed_at", nowIso()))
        }

        // 3. Bots / Minis
        if (path == "/api/bots") {
            if (method == "POST") {
                val created = store.createCustomBot(
                    body.optString("name", "Custom Mini"),
                    body.optString("avatar_shape", "blob"),
                    body.optString("avatar_finish", "cyan_prism"),
                    body.optString("system_prompt", "You are a helpful Gemini Mini."),
                    body.optString("model_policy", body.optString("preferred_model_id", store.getDefaultModel())),
                )
                return Triple(200, "OK", JSONObject().put("bot", created))
            }
            return Triple(200, "OK", JSONObject().put("bots", store.listBotsFull()))
        }
        if (path == "/api/bots/squad") {
            return Triple(200, "OK", JSONObject().put("bots", store.listBotsFull()))
        }
        if (path.startsWith("/api/bots/")) {
            val rest = path.removePrefix("/api/bots/")
            val segs = rest.split('/')
            val botId = decodeSegment(segs[0])
            if (segs.size == 1 && (method == "PUT" || method == "PATCH")) {
                store.updateBot(
                    botId,
                    body.optString("name", "").ifBlank { null },
                    body.optString("system_prompt", "").ifBlank { null },
                    body.optString("model_policy", "").ifBlank { null },
                )
                return Triple(200, "OK", JSONObject().put("ok", true).put("bot", store.getBotById(botId) ?: JSONObject()))
            }
            if (segs.size == 1 && method == "DELETE") {
                val del = store.deleteBot(botId)
                return Triple(200, "OK", JSONObject().put("ok", del))
            }
            if (segs.getOrNull(1) == "browser-permissions") {
                return Triple(200, "OK", JSONObject().put("rules", JSONArray()))
            }
            if (segs.getOrNull(1) == "evolution-proposal") {
                return Triple(200, "OK", JSONObject().put("proposal", JSONObject.NULL))
            }
        }

        // 4. Conversations & Messages
        if (path == "/api/conversations") {
            if (method == "POST") {
                val created = store.createConversation(
                    body.optString("title", "New Chat"),
                    body.optString("bot_id", "direct_model"),
                    "auto",
                    body.optString("provider_id", store.getDefaultProvider()),
                    body.optString("model_id", store.getDefaultModel()),
                )
                return Triple(200, "OK", created)
            }
            return Triple(200, "OK", JSONObject().put("conversations", store.listConversationsFull()))
        }
        if (path.startsWith("/api/conversations/")) {
            val rest = path.removePrefix("/api/conversations/")
            val segs = rest.split('/')
            val convId = decodeSegment(segs[0])
            if (segs.size == 1) {
                if (method == "DELETE") {
                    store.deleteConversation(convId)
                    return Triple(200, "OK", JSONObject().put("ok", true).put("deleted_id", convId))
                }
                if (method == "PATCH" || method == "PUT") {
                    val arch = if (body.has("archived")) body.optBoolean("archived", false) else null
                    store.updateConversationMeta(
                        convId,
                        body.optString("title", "").ifBlank { null },
                        body.optString("bot_id", "").ifBlank { null },
                        body.optString("provider_id", "").ifBlank { null },
                        body.optString("model_id", "").ifBlank { null },
                        arch,
                    )
                    return Triple(200, "OK", JSONObject().put("ok", true))
                }
            }
            if (segs.getOrNull(1) == "messages" && method == "GET") {
                return Triple(200, "OK", JSONObject().put("messages", store.loadMessagesFull(convId)))
            }
            if (segs.getOrNull(1) == "runs" && method == "GET") {
                return Triple(200, "OK", JSONObject().put("runs", store.listRunsForConversation(convId)))
            }
            if (segs.getOrNull(1) == "diffs" && method == "GET") {
                return Triple(200, "OK", JSONObject().put("diffs", JSONArray()))
            }
            if (segs.getOrNull(1) == "compact" && method == "POST") {
                return Triple(200, "OK", JSONObject().put("ok", true).put("compacted", false))
            }
        }

        // 5. Runs Execution & Active Run State
        if (path == "/api/runs" && method == "POST") {
            return handleStartRun(body)
        }
        if (path == "/api/runs/queue" && method == "GET") {
            val queueArr = runRegistry.listQueuedRuns(query["conversation_id"])
            return Triple(200, "OK", JSONObject().put("queue", queueArr).put("queues", queueArr))
        }
        if (path == "/api/runs/abort-active" && method == "POST") {
            agentEngine.cancelActiveRun()
            val ids = JSONArray()
            for (s in runRegistry.activeSessions()) {
                if (!s.done.get()) {
                    s.canceled.set(true)
                    s.status = "canceled"
                    ids.put(s.runId)
                }
            }
            return Triple(200, "OK", JSONObject().put("ok", true).put("aborted_runs", ids.length()).put("canceled_run_ids", ids))
        }
        if (path.startsWith("/api/runs/")) {
            val rest = path.removePrefix("/api/runs/")
            val segs = rest.split('/')
            val runId = decodeSegment(segs[0])
            if (segs.size == 1 && method == "GET") {
                val sess = runRegistry.getSession(runId)
                val runObj = JSONObject()
                    .put("id", runId)
                    .put("conversation_id", sess?.convId ?: "")
                    .put("bot_id", sess?.botId ?: "direct_model")
                    .put("execution_mode", sess?.executionMode ?: "execute")
                    .put("permission_profile", sess?.permissionProfile ?: "auto_approve")
                    .put("status", sess?.status ?: "completed")
                    .put("last_seq", sess?.seqCounter?.get() ?: 0)
                    .put("partial_response", sess?.contentBuf?.toString() ?: "")
                val pendingChoice = sess?.pendingChoiceId?.let { JSONObject().put("choice_id", it) } ?: JSONObject.NULL
                return Triple(200, "OK", JSONObject().put("run", runObj).put("pending_approval", JSONObject.NULL).put("pending_choice", pendingChoice))
            }
            if (segs.getOrNull(1) == "cancel" && method == "POST") {
                if (runRegistry.cancelQueuedRun(runId)) {
                    runRegistry.getSession(runId)?.let { s ->
                        store.recordRunRow(runId, s.convId, s.botId, s.providerId, s.modelId, "canceled", s.contentBuf.toString(), "Canceled by operator")
                    }
                    return Triple(200, "OK", JSONObject().put("ok", true).put("removed_from_queue", true))
                }
                val sess = runRegistry.getSession(runId)
                if (sess != null && !sess.done.get()) {
                    sess.canceled.set(true)
                    sess.status = "canceled"
                    agentEngine.cancelActiveRun()
                    runRegistry.appendEvent(sess, "run_canceled", "Canceled by operator", JSONObject())
                    store.recordRunRow(runId, sess.convId, sess.botId, sess.providerId, sess.modelId, "canceled", sess.contentBuf.toString(), "Canceled by operator")
                    sess.done.set(true)
                    synchronized(sess.lock) { sess.lock.notifyAll() }
                    return Triple(200, "OK", JSONObject().put("ok", true))
                }
                agentEngine.cancelActiveRun()
                return Triple(200, "OK", JSONObject().put("ok", true))
            }
            if (segs.getOrNull(1) == "events" && segs.getOrNull(2) == "snapshot" && method == "GET") {
                val sess = runRegistry.getSession(runId)
                val arr = JSONArray()
                sess?.events?.forEach { arr.put(JSONObject(it.jsonLine)) }
                return Triple(200, "OK", JSONObject().put("events", arr))
            }
            if (segs.getOrNull(1) == "steer" && method == "POST") {
                val message = body.optString("message", "")
                val localRes = runRegistry.pushSteeringNote(runId, message)
                if (localRes.first == 200) {
                    runRegistry.getSession(runId)?.let { s ->
                        store.appendMessage(s.convId, "user", message.trim())
                    }
                    return localRes
                }
                if (localRes.first == 400) return localRes
                val proxied = store.proxyToPairedPc("POST", req.path, body, cloudClient)
                if (proxied != null) {
                    return Triple(proxied.first, if (proxied.first in 200..299) "OK" else "Error", proxied.second)
                }
                return localRes
            }
            if (segs.getOrNull(1) == "policy" && (method == "PATCH" || method == "POST" || method == "PUT")) {
                val execMode = if (body.has("execution_mode")) body.optString("execution_mode", "") else null
                val permProfile = if (body.has("permission_profile")) body.optString("permission_profile", "") else null
                val localRes = runRegistry.updateRunPolicy(runId, execMode, permProfile)
                if (localRes.first != 404) return localRes
                val proxied = store.proxyToPairedPc(method, req.path, body, cloudClient)
                if (proxied != null) {
                    return Triple(proxied.first, if (proxied.first in 200..299) "OK" else "Error", proxied.second)
                }
                return localRes
            }
            if (segs.getOrNull(1) == "choice" && method == "POST") {
                val localRes = runRegistry.submitChoice(runId, body)
                if (localRes.first != 404) return localRes
                val proxied = store.proxyToPairedPc("POST", req.path, body, cloudClient)
                if (proxied != null) {
                    return Triple(proxied.first, if (proxied.first in 200..299) "OK" else "Error", proxied.second)
                }
                return localRes
            }
            if (segs.getOrNull(1) == "queue") {
                if (method == "DELETE") {
                    val removed = runRegistry.cancelQueuedRun(runId)
                    if (removed) {
                        runRegistry.getSession(runId)?.let { s ->
                            store.recordRunRow(runId, s.convId, s.botId, s.providerId, s.modelId, "canceled", "", "Removed from queue")
                        }
                        return Triple(200, "OK", JSONObject().put("ok", true).put("removed", true).put("run_id", runId))
                    }
                    val proxied = store.proxyToPairedPc("DELETE", req.path, null, cloudClient)
                    if (proxied != null) {
                        return Triple(proxied.first, if (proxied.first in 200..299) "OK" else "Error", proxied.second)
                    }
                    return Triple(200, "OK", JSONObject().put("ok", true).put("removed", false).put("run_id", runId))
                }
                if (method == "GET") {
                    val queued = runRegistry.isQueued(runId)
                    return Triple(200, "OK", JSONObject().put("ok", true).put("run_id", runId).put("queued", queued))
                }
                if (method == "POST") {
                    val sess = runRegistry.getSession(runId)
                    val queued = runRegistry.isQueued(runId)
                    return if (sess != null && queued) {
                        Triple(200, "OK", JSONObject().put("ok", true).put("run_id", runId).put("queued", true).put("status", "queued"))
                    } else {
                        Triple(409, "Conflict", JSONObject().put("ok", false).put("error", "Run is not queued"))
                    }
                }
            }
            if (segs.getOrNull(1) == "diffs" || segs.getOrNull(1) == "filmstrip") {
                return Triple(200, "OK", JSONObject().put("diffs", JSONArray()).put("frames", JSONArray()))
            }
        }
        if (path.startsWith("/api/approvals/")) {
            return Triple(200, "OK", JSONObject().put("ok", true))
        }

        // 6. Auth & Cloud Account
        if (path == "/api/auth/google/status") {
            val signedIn = tokenStore.getCloudJwt().isNotEmpty()
            return Triple(
                200,
                "OK",
                JSONObject().put(
                    "auth",
                    JSONObject()
                        .put("configured", true)
                        .put("builtin", true)
                        .put("signed_in", signedIn)
                        .put("cloud_access", signedIn)
                        .put("user", if (signedIn) JSONObject().put("name", "Android User").put("email", "cloud@geminiminis") else JSONObject.NULL),
                ),
            )
        }
        if (path == "/api/auth/google/start" && method == "POST") {
            val url = "${tokenStore.getCloudBaseUrl()}/v1/auth/google/mobile-start?redirect_uri=${Uri.encode("geminiminis://oauth")}"
            try {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                appContext.startActivity(intent)
            } catch (_: Throwable) {
            }
            return Triple(200, "OK", JSONObject().put("started", JSONObject().put("auth_url", url)))
        }
        if (path == "/api/auth/google/logout" && method == "POST") {
            tokenStore.setCloudJwt("")
            return Triple(200, "OK", JSONObject().put("auth", JSONObject().put("signed_in", false).put("user", JSONObject.NULL)))
        }
        if (path == "/api/cloud/account") {
            return handleCloudAccountGet()
        }

        // 7. Phone Bridge Status / Action / QR
        if (path == "/api/phone/status") {
            return Triple(200, "OK", buildPhoneStatusSnapshot())
        }
        if (path == "/api/phone/action" && method == "POST") {
            return handleLocalPhoneAction(body)
        }
        if (path == "/api/phone/qr-session") {
            return Triple(
                200,
                "OK",
                JSONObject()
                    .put("ok", true)
                    .put("qr_svg", "")
                    .put("ips", JSONArray())
                    .put("lan_port", LocalBridgeServer.DEFAULT_PORT),
            )
        }
        if (path == "/api/phone/devices/forget" && method == "POST") {
            val id = body.optString("device_id", "").trim()
            if (id.isNotEmpty()) store.forgetPairedDesktop(id)
            return Triple(200, "OK", JSONObject().put("ok", true).put("deleted", if (id.isNotEmpty()) 1 else 0).put("status", buildPhoneStatusSnapshot()))
        }
        if (path == "/api/phone/settings" && method == "POST") {
            return Triple(200, "OK", JSONObject().put("ok", true).put("status", buildPhoneStatusSnapshot()))
        }

        // 8. Voice (models / TTS / STT)
        if (path == "/api/voice/models") {
            return Triple(
                200,
                "OK",
                JSONObject()
                    .put("stt_models", JSONArray().put("android-speech-recognizer"))
                    .put("tts_voices", JSONArray().put("alloy").put("android-tts")),
            )
        }
        if (path == "/api/voice/tts" && method == "POST") {
            val txt = body.optString("text", "")
            val lang = body.optString("locale", store.getLocale())
            ttsCallback?.invoke(txt, lang)
            return Triple(200, "OK", JSONObject().put("ok", true).put("spoken_native", true))
        }
        if (path == "/api/voice/transcribe" && method == "POST") {
            return handleVoiceTranscribe(body)
        }

        // 9. Memory / Knowledge / Skills / Extensions / Pet / Misc
        if (path == "/api/memory") {
            if (method == "POST") {
                val item = store.saveMemory(
                    body.optString("scope", "global"),
                    body.optString("key", "note"),
                    body.optString("value", ""),
                )
                return Triple(200, "OK", JSONObject().put("ok", true).put("memory", item))
            }
            return Triple(200, "OK", JSONObject().put("memories", store.listMemories(query["scope"])))
        }
        if (path.startsWith("/api/memory/") && method == "DELETE") {
            val mid = decodeSegment(path.removePrefix("/api/memory/"))
            store.deleteMemory(mid)
            return Triple(200, "OK", JSONObject().put("ok", true))
        }
        if (path == "/api/knowledge") {
            return Triple(200, "OK", JSONObject().put("entries", JSONArray()))
        }
        if (path == "/api/skills") {
            return Triple(200, "OK", JSONObject().put("skills", JSONArray()))
        }
        if (path == "/api/connectors" || path == "/api/connectors/presets") {
            return Triple(200, "OK", JSONObject().put("connectors", JSONArray()).put("presets", JSONArray()))
        }
        if (path == "/api/mcp/servers") {
            return Triple(200, "OK", JSONObject().put("servers", JSONArray()))
        }
        if (path == "/api/images/health") {
            return Triple(200, "OK", JSONObject().put("ok", false).put("offline", true))
        }
        if (path == "/api/free-apis") {
            return Triple(200, "OK", JSONObject().put("apis", JSONArray()))
        }
        if (path == "/api/pet/status") {
            return Triple(200, "OK", JSONObject().put("mood", "idle").put("computer_active", false).put("computer_visible", false))
        }

        // 10. Paired-PC Proxy Routes (or typed offline fallback so Desktop UI gets 0 404s)
        if (AndroidLocalRuntimeHelpers.shouldProxyToPairedPc(path)) {
            val targetWithQuery = if (req.query.isNotEmpty()) "$path?${req.query}" else path
            val proxied = store.proxyToPairedPc(
                method,
                targetWithQuery,
                if (method == "GET") null else body,
                cloudClient,
            )
            if (proxied != null) {
                return Triple(proxied.first, if (proxied.first in 200..299) "OK" else "Error", proxied.second)
            }
            return Triple(200, "OK", AndroidLocalRuntimeHelpers.offlineFallbackJson(path))
        }

        return Triple(200, "OK", JSONObject().put("ok", true))
    }

    private fun handleStartRun(body: JSONObject): Triple<Int, String, JSONObject> {
        val prompt = body.optString("user_prompt", "").trim()
        if (prompt.isEmpty()) {
            return Triple(400, "Bad Request", JSONObject().put("error", "user_prompt is required"))
        }
        val requestedConv = body.optString("conversation_id", "").trim()
        val botId = body.optString("bot_id", "direct_model").ifBlank { "direct_model" }
        val providerId = body.optString("provider_id", store.getDefaultProvider()).ifBlank { store.getDefaultProvider() }
        val modelId = body.optString("model_id", store.getDefaultModel()).ifBlank { store.getDefaultModel() }
        val convId = if (requestedConv.isNotEmpty()) {
            requestedConv
        } else {
            store.createConversation("New Chat", botId, "auto", providerId, modelId).getString("id")
        }

        val userMsgId = store.appendMessage(convId, "user", prompt)
        val runId = "run_m_" + UUID.randomUUID().toString().replace("-", "").take(12)
        val sess = AndroidRunControlRegistry.RunSession(runId, convId, botId, providerId, modelId)
        val flags = JSONObject()
            .put("goal", body.optBoolean("goal_mode", false))
            .put("boost", body.optBoolean("boost_mode", false))
        val targetMode = if (body.optBoolean("computer_mode", false)) "pc" else "auto"

        val startNow = localRunActive.compareAndSet(false, true)
        var queuePosition = 0
        if (startNow) {
            sess.status = "running"
            runRegistry.registerSession(sess)
            store.recordRunRow(runId, convId, botId, providerId, modelId, "running")
            workers.execute { executeRunSession(sess, prompt, flags, targetMode) }
        } else {
            val record = AndroidRunControlRegistry.QueuedRunRecord(
                runId = runId,
                convId = convId,
                botId = botId,
                providerId = providerId,
                modelId = modelId,
                prompt = prompt,
                flags = flags,
                targetMode = targetMode,
                queuedAt = nowIso(),
            )
            queuePosition = runRegistry.enqueueRun(record, sess)
            store.recordRunRow(runId, convId, botId, providerId, modelId, "queued")
            runRegistry.appendEvent(
                sess,
                "run_queued",
                "Queued at position $queuePosition",
                JSONObject().put("position", queuePosition).put("conversation_id", convId),
            )
        }

        val resp = JSONObject()
            .put("run_id", runId)
            .put("status", if (startNow) "running" else "queued")
            .put("queued", !startNow)
            .put("conversation_id", convId)
            .put(
                "user_message",
                JSONObject()
                    .put("id", userMsgId)
                    .put("conversation_id", convId)
                    .put("role", "user")
                    .put("content", prompt)
                    .put("attachments", JSONArray())
                    .put("created_at", nowIso()),
            )
        if (!startNow) {
            resp.put("position", queuePosition)
        }
        return Triple(200, "OK", resp)
    }

    private fun executeRunSession(
        initialSess: AndroidRunControlRegistry.RunSession,
        initialPrompt: String,
        initialFlags: JSONObject,
        initialTargetMode: String,
    ) {
        var curSess = initialSess
        var curPrompt = initialPrompt
        var curFlags = initialFlags
        var curTargetMode = initialTargetMode
        while (true) {
            try {
                runSingleSessionWithSteering(curSess, curPrompt, curFlags, curTargetMode)
            } catch (t: Throwable) {
                if (!curSess.done.get()) {
                    val err = t.message ?: t.javaClass.simpleName
                    store.recordRunRow(curSess.runId, curSess.convId, curSess.botId, curSess.providerId, curSess.modelId, "failed", curSess.contentBuf.toString(), err)
                    runRegistry.appendEvent(curSess, "run_failed", err, JSONObject().put("error", err))
                    curSess.status = "failed"
                    curSess.done.set(true)
                    synchronized(curSess.lock) { curSess.lock.notifyAll() }
                }
            }
            val nextRecord = runRegistry.popNextQueuedRun()
            if (nextRecord == null) {
                localRunActive.set(false)
                val lateRecord = runRegistry.popNextQueuedRun()
                if (lateRecord != null && localRunActive.compareAndSet(false, true)) {
                    val lateSess = runRegistry.getSession(lateRecord.runId)
                    if (lateSess != null && !lateSess.canceled.get()) {
                        lateSess.status = "running"
                        store.recordRunRow(lateSess.runId, lateSess.convId, lateSess.botId, lateSess.providerId, lateSess.modelId, "running")
                        curSess = lateSess
                        curPrompt = lateRecord.prompt
                        curFlags = lateRecord.flags
                        curTargetMode = lateRecord.targetMode
                        continue
                    }
                    localRunActive.set(false)
                }
                break
            }
            val nextSess = runRegistry.getSession(nextRecord.runId)
            if (nextSess != null && !nextSess.canceled.get()) {
                nextSess.status = "running"
                store.recordRunRow(nextSess.runId, nextSess.convId, nextSess.botId, nextSess.providerId, nextSess.modelId, "running")
                curSess = nextSess
                curPrompt = nextRecord.prompt
                curFlags = nextRecord.flags
                curTargetMode = nextRecord.targetMode
            }
        }
    }

    private fun runSingleSessionWithSteering(
        sess: AndroidRunControlRegistry.RunSession,
        initialPrompt: String,
        flags: JSONObject,
        targetMode: String,
    ) {
        var currentPrompt = initialPrompt
        while (true) {
            var turnFailed = false
            var lastCompletedPayload: JSONObject? = null
            var lastFinalText = ""
            agentEngine.runTurn(sess.convId, currentPrompt, sess.botId, targetMode, sess.providerId, sess.modelId, flags) { evType, payload ->
                val mappedKind = AndroidLocalRuntimeHelpers.mapAgentEventKind(evType)
                when (evType) {
                    "turn_started" -> {
                        runRegistry.appendEvent(sess, mappedKind, "Spark thinking...", payload.put("model", sess.modelId))
                    }
                    "token_delta" -> {
                        val delta = payload.optString("delta", "")
                        sess.contentBuf.append(delta)
                        runRegistry.appendEvent(sess, mappedKind, "", JSONObject().put("delta", delta))
                    }
                    "tool_started" -> {
                        val tName = payload.optString("tool", "tool")
                        runRegistry.appendEvent(sess, mappedKind, tName, payload)
                    }
                    "tool_finished" -> {
                        val tName = payload.optString("tool", "tool")
                        runRegistry.appendEvent(sess, mappedKind, tName, payload)
                    }
                    "screenshot_captured" -> {
                        runRegistry.appendEvent(sess, "screenshot_captured", "Screen captured", payload)
                    }
                    "turn_completed" -> {
                        lastFinalText = payload.optString("content", sess.contentBuf.toString())
                        lastCompletedPayload = payload
                    }
                    "turn_error" -> {
                        turnFailed = true
                        val err = payload.optString("error", "Run failed")
                        val status = if (sess.canceled.get()) "canceled" else "failed"
                        if (!sess.done.get()) {
                            store.recordRunRow(sess.runId, sess.convId, sess.botId, sess.providerId, sess.modelId, status, sess.contentBuf.toString(), err)
                            val evKind = if (sess.canceled.get()) "run_canceled" else mappedKind
                            runRegistry.appendEvent(sess, evKind, err, JSONObject().put("error", err))
                            sess.status = status
                            sess.done.set(true)
                            synchronized(sess.lock) { sess.lock.notifyAll() }
                        }
                    }
                }
            }
            if (sess.canceled.get()) {
                runRegistry.drainSteeringNotes(sess.runId)
                if (!sess.done.get()) {
                    store.recordRunRow(sess.runId, sess.convId, sess.botId, sess.providerId, sess.modelId, "canceled", sess.contentBuf.toString(), "Canceled by operator")
                    runRegistry.appendEvent(sess, "run_canceled", "Canceled by operator", JSONObject())
                    sess.status = "canceled"
                    sess.done.set(true)
                    synchronized(sess.lock) { sess.lock.notifyAll() }
                }
                return
            }
            if (turnFailed) {
                runRegistry.drainSteeringNotes(sess.runId)
                return
            }
            val pendingNotes = runRegistry.drainSteeringNotes(sess.runId)
            if (pendingNotes.isNotEmpty() && sess.steerContinuations < AndroidLocalRuntimeHelpers.MAX_STEER_CONTINUATIONS) {
                sess.steerContinuations += 1
                runRegistry.appendEvent(
                    sess,
                    "run_steered",
                    "Live operator steering injected (${pendingNotes.size} note(s))",
                    JSONObject().put("notes", JSONArray(pendingNotes)).put("injected", true),
                )
                runRegistry.appendEvent(
                    sess,
                    "turn_thinking",
                    "Applying steering update...",
                    JSONObject().put("model", sess.modelId),
                )
                currentPrompt = AndroidLocalRuntimeHelpers.buildSteerContinuationPrompt(pendingNotes)
                continue
            }
            val finalTxt = lastFinalText.ifEmpty { sess.contentBuf.toString() }
            store.recordRunRow(sess.runId, sess.convId, sess.botId, sess.providerId, sess.modelId, "completed", finalTxt)
            runRegistry.appendEvent(
                sess,
                AndroidLocalRuntimeHelpers.mapAgentEventKind("turn_completed"),
                "Task completed",
                JSONObject()
                    .put("content", finalTxt)
                    .put("bot_id", sess.botId)
                    .put("bot_name", lastCompletedPayload?.optString("bot_name", "Spark") ?: "Spark")
                    .put("model_id", sess.modelId)
                    .put("provider_id", sess.providerId),
            )
            sess.status = "completed"
            sess.done.set(true)
            synchronized(sess.lock) { sess.lock.notifyAll() }
            return
        }
    }

    private fun handleVoiceTranscribe(body: JSONObject): Triple<Int, String, JSONObject> {
        val (reqPayload, invalidErr) = AndroidLocalRuntimeHelpers.buildVoiceTranscribeRequestPayload(body)
        if (invalidErr != null || reqPayload == null) {
            return Triple(
                400,
                "Bad Request",
                invalidErr ?: JSONObject().put("ok", false).put("error", "audio_base64 is required").put("code", "invalid_audio"),
            )
        }
        val jwt = tokenStore.getCloudJwt()
        if (jwt.isEmpty()) {
            return Triple(503, "Service Unavailable", AndroidLocalRuntimeHelpers.buildVoiceTranscribeUnconfiguredError())
        }
        val base = tokenStore.getCloudBaseUrl().trimEnd('/')
        val bodyBytes = reqPayload.toString().toByteArray(StandardCharsets.UTF_8)
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("$base/v1/voice/transcribe").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                setRequestProperty("Authorization", "Bearer $jwt")
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Accept", "application/json")
                for ((k, v) in tokenStore.buildCloudProofHeaders("POST", "/v1/voice/transcribe", bodyBytes)) {
                    setRequestProperty(k, v)
                }
                connectTimeout = 8_000
                readTimeout = 35_000
                doOutput = true
            }
            conn.outputStream.use { it.write(bodyBytes) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val rawTxt = stream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
            val parsed = try {
                if (rawTxt.trim().startsWith("{")) JSONObject(rawTxt) else JSONObject()
            } catch (_: Throwable) {
                JSONObject()
            }
            if (code in 200..299) {
                val formatted = AndroidLocalRuntimeHelpers.formatVoiceTranscribeSuccess(parsed)
                if (formatted != null) {
                    Triple(200, "OK", formatted)
                } else {
                    Triple(
                        502,
                        "Bad Gateway",
                        AndroidLocalRuntimeHelpers.buildVoiceTranscribeFailure(
                            502,
                            "Cloud Whisper STT returned an empty transcript",
                            "stt_empty_transcript",
                            offline = false,
                        ),
                    )
                }
            } else {
                val msg = parsed.optString("error", "").ifBlank { "Cloud Whisper STT HTTP $code" }
                val errCode = parsed.optString("code", "").ifBlank { "stt_upstream_error" }
                Triple(
                    code,
                    "Error",
                    AndroidLocalRuntimeHelpers.buildVoiceTranscribeFailure(code, msg, errCode, offline = false),
                )
            }
        } catch (t: Throwable) {
            Triple(
                503,
                "Service Unavailable",
                AndroidLocalRuntimeHelpers.buildVoiceTranscribeFailure(
                    503,
                    "Cloud Whisper STT unreachable: ${t.message ?: t.javaClass.simpleName}",
                    "stt_offline",
                    offline = true,
                ),
            )
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    private fun handleRunEventsSse(socket: Socket, output: OutputStream, runId: String, queryStr: String) {
        socket.soTimeout = 0
        socket.tcpNoDelay = true
        openSseSockets.add(socket)
        try {
            val q = AndroidLocalRuntimeHelpers.parseQueryParams(queryStr)
            var lastSeq = q["last_seq"]?.toIntOrNull() ?: 0
            val sess = runRegistry.getSession(runId)
            output.write(AndroidLocalRuntimeHelpers.buildSseResponseHeaders(keepAlive = false))
            output.flush()

            if (sess == null) {
                val doneEv = JSONObject()
                    .put("run_id", runId)
                    .put("seq", 1)
                    .put("timestamp", nowIso())
                    .put("kind", "run_completed")
                    .put("summary", "Completed")
                    .put("payload", JSONObject().put("content", ""))
                    .toString()
                output.write(AndroidLocalRuntimeHelpers.buildChunkedSseFrame("1", null, doneEv))
                output.write("0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                output.flush()
                return
            }

            while (running.get()) {
                val batch = sess.events.filter { it.seq > lastSeq }
                for (ev in batch) {
                    output.write(AndroidLocalRuntimeHelpers.buildChunkedSseFrame(ev.seq.toString(), null, ev.jsonLine))
                    lastSeq = ev.seq
                }
                if (batch.isNotEmpty()) output.flush()
                if (sess.done.get() && sess.events.none { it.seq > lastSeq }) {
                    break
                }
                var interrupted = false
                synchronized(sess.lock) {
                    if (!sess.done.get() && sess.events.none { it.seq > lastSeq }) {
                        try {
                            sess.lock.wait(10_000L)
                        } catch (_: InterruptedException) {
                            interrupted = true
                        }
                    }
                }
                if (interrupted) break
                if (sess.events.none { it.seq > lastSeq } && !sess.done.get()) {
                    output.write(AndroidLocalRuntimeHelpers.buildKeepaliveSseChunk())
                    output.flush()
                }
            }
            output.write("0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
            output.flush()
        } finally {
            openSseSockets.remove(socket)
        }
    }

    private fun handleComputerStreamSse(socket: Socket, output: OutputStream) {
        socket.soTimeout = 0
        socket.tcpNoDelay = true
        openSseSockets.add(socket)
        try {
            AndroidLocalRuntimeHelpers.streamComputerOverlaySse(
                output = output,
                initialPayload = AndroidLocalRuntimeHelpers.offlineFallbackJson("/api/computer/overlay-state"),
                isRunning = { running.get() && !socket.isClosed && !Thread.currentThread().isInterrupted },
                awaitNextHeartbeat = {
                    synchronized(sseShutdownLock) {
                        if (!running.get() || socket.isClosed) {
                            false
                        } else {
                            try {
                                sseShutdownLock.wait(AndroidLocalRuntimeHelpers.COMPUTER_SSE_KEEPALIVE_MS)
                                running.get() && !socket.isClosed
                            } catch (_: InterruptedException) {
                                false
                            }
                        }
                    }
                },
            )
        } finally {
            openSseSockets.remove(socket)
        }
    }

    private fun handleSingleShotSse(output: OutputStream, eventName: String, payload: JSONObject) {
        output.write(AndroidLocalRuntimeHelpers.buildSseResponseHeaders(keepAlive = false))
        output.write(AndroidLocalRuntimeHelpers.buildChunkedSseFrame("1", eventName, payload.toString()))
        output.write("0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
        output.flush()
    }

    private fun handleCloudAccountGet(): Triple<Int, String, JSONObject> {
        val jwt = tokenStore.getCloudJwt()
        if (jwt.isEmpty()) {
            return Triple(200, "OK", JSONObject().put("signed_in", false).put("account", JSONObject.NULL))
        }
        val base = tokenStore.getCloudBaseUrl()
        return try {
            val conn = (URL("$base/v1/account").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Authorization", "Bearer $jwt")
                for ((k, v) in tokenStore.buildCloudProofHeaders("GET", "/v1/account")) {
                    setRequestProperty(k, v)
                }
                connectTimeout = 5_000
                readTimeout = 8_000
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val txt = stream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
            val obj = if (txt.trim().startsWith("{")) JSONObject(txt) else JSONObject()
            Triple(code, if (code in 200..299) "OK" else "Error", obj)
        } catch (t: Throwable) {
            Triple(200, "OK", JSONObject().put("signed_in", true).put("offline", true).put("error", t.message ?: "Offline"))
        }
    }

    private fun buildPhoneStatusSnapshot(): JSONObject {
        val telem = controller.getTelemetryJson()
        val devList = JSONArray().put(
            JSONObject()
                .put("id", tokenStore.getOrCreateCloudDeviceId())
                .put("serial", JSONObject.NULL)
                .put("name", telem.optString("model", Build.MODEL ?: "Android Phone"))
                .put("model", Build.MODEL ?: "Android")
                .put("android_version", Build.VERSION.RELEASE ?: "14")
                .put("adb_state", JSONObject.NULL)
                .put("battery_pct", telem.optInt("battery_pct", 0))
                .put("charging", telem.optBoolean("charging", false))
                .put("torch_on", telem.optBoolean("torch_on", false))
                .put("local_ip", telem.optString("local_ip", JSONObject.NULL.toString()))
                .put("lan_port", LocalBridgeServer.DEFAULT_PORT)
                .put("companion_installed", true)
                .put("companion_version", BuildConfig.VERSION_NAME)
                .put("companion_reachable", true)
                .put("accessibility_enabled", GeminiMinisAccessibilityService.instance != null)
                .put("cloud_device_id", tokenStore.getOrCreateCloudDeviceId())
                .put("cloud_online", tokenStore.getCloudJwt().isNotEmpty())
                .put("preferred_transport", "local_android")
                .put("available_transports", JSONArray().put("local_android"))
                .put("foreground_app", JSONObject.NULL)
                .put("last_seen_at", nowIso()),
        )
        return JSONObject()
            .put("adb_installed", false)
            .put("adb_path", JSONObject.NULL)
            .put("apk_available", false)
            .put("apk_path", JSONObject.NULL)
            .put("auto_install_apk", false)
            .put("devices", devList)
            .put("saved_offline_devices", JSONArray())
            .put("paired_desktops", store.resolveAllDesktopStates(cloudClient))
    }

    private fun handleLocalPhoneAction(body: JSONObject): Triple<Int, String, JSONObject> {
        val op = body.optString("op", "")
        val res = when (op) {
            "status" -> buildPhoneStatusSnapshot()
            "device_control" -> controller.deviceControl(body)
            "screen" -> GeminiMinisAccessibilityService.instance?.captureScreenWithRefs()
                ?: JSONObject().put("ok", false).put("error", "Enable Accessibility Service")
            "action" -> GeminiMinisAccessibilityService.instance?.performUiAction(body, controller)
                ?: JSONObject().put("ok", false).put("error", "Enable Accessibility Service")
            "contacts" -> controller.searchContacts(body.optString("query", ""), body.optInt("limit", 20))
            "call" -> controller.placeCall(body.optString("number", ""), body.optBoolean("direct", false))
            "sms_list" -> controller.listSms(body.optInt("limit", 20))
            "sms_send" -> controller.sendSms(body.optString("to", ""), body.optString("body", ""))
            "apps" -> controller.listLaunchableApps()
            "notifications" -> JSONObject()
                .put("ok", true)
                .put("listener_connected", CompanionNotificationListener.isConnected())
                .put("notifications", NotificationRingBuffer.snapshotJson(20))
            else -> JSONObject().put("ok", false).put("error", "Unsupported phone op: $op")
        }
        return Triple(200, "OK", res)
    }

    private fun buildProviderObj(
        id: String,
        name: String,
        kind: String,
        baseUrl: String,
        requiresKey: Boolean,
        hasKey: Boolean,
        defaultModel: String,
    ): JSONObject {
        return JSONObject()
            .put("id", id)
            .put("name", name)
            .put("kind", kind)
            .put("base_url", baseUrl)
            .put("status", if (!requiresKey || hasKey) "ready" else "missing_key")
            .put("is_custom", false)
            .put("requires_key", requiresKey)
            .put("has_key", hasKey)
            .put("default_model", defaultModel)
            .put("privacy_note", "Encrypted locally on Android")
            .put("last_checked_at", nowIso())
    }

    private fun buildCatalogModels(filterProvider: String?): JSONArray {
        val specs = listOf(
            arrayOf("gemini-4-kripton", "gemini_studio", "Gemini 4 Kripton", true),
            arrayOf("gemini-4-carbon", "gemini_studio", "Gemini 4 Carbon", false),
            arrayOf("gemini-4-neon", "gemini_studio", "Gemini 4 Neon", false),
            arrayOf("gemini-4-argon", "gemini_studio", "Gemini 4 Argon", false),
            arrayOf("gemini-4-hydrogen", "gemini_studio", "Gemini 4 Hydrogen (Vision)", true),
            arrayOf("claude-opus-5-5", "gemini_studio", "Claude Opus 5.5", false),
            arrayOf("claude-fable-5-2", "gemini_studio", "Claude Fable 5.2 (Vision)", true),
            arrayOf("gemini-4-kripton", "nvidia_nim", "Step 5 Preview (NIM)", false),
            arrayOf("gemini-4-hydrogen", "nvidia_nim", "GLM 5.3 Flash (NIM)", true),
            arrayOf("gemini-3.5-flash-lite", "gemini", "Gemini 3.5 Flash Lite", true),
        )
        val arr = JSONArray()
        val efforts = JSONArray().put("off").put("low").put("medium").put("high").put("xhigh").put("adaptive")
        for (s in specs) {
            val id = s[0] as String
            val pid = s[1] as String
            if (!filterProvider.isNullOrBlank() && pid != filterProvider) continue
            val name = s[2] as String
            val vision = s[3] as Boolean
            val modalities = JSONArray().put("text")
            if (vision) modalities.put("image")
            arr.put(
                JSONObject()
                    .put("id", id)
                    .put("provider_id", pid)
                    .put("name", name)
                    .put("input_modalities", modalities)
                    .put("output_modalities", JSONArray().put("text"))
                    .put("context_length", 131072)
                    .put("max_output_tokens", 16384)
                    .put("supports_vision", vision)
                    .put("supports_reasoning", true)
                    .put("supported_reasoning_efforts", efforts)
                    .put("default_reasoning_effort", "medium")
                    .put("supports_tools", true)
                    .put("supports_streaming", true)
                    .put("supports_structured_output", true)
                    .put("source_note", "Android Companion Built-in")
                    .put("last_checked_at", nowIso())
                    .put("is_coding_candidate", true)
                    .put("historical_only", false),
            )
        }
        return arr
    }

    private fun decodeSegment(raw: String): String {
        return try {
            URLDecoder.decode(raw, "UTF-8")
        } catch (_: Throwable) {
            raw
        }
    }
}
