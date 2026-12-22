package uz.geminibots.companion

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

object CloudMeshCommandRouter {
    fun supportsOperation(op: String): Boolean {
        return when (op.trim().lowercase()) {
            "status", "screen", "ui_tree", "action", "contacts", "call",
            "sms_list", "sms_send", "device_control", "apps", "notifications" -> true
            else -> false
        }
    }

    fun buildRegisterPayload(deviceId: String, model: String, androidVersion: String, telemetry: JSONObject): JSONObject {
        return JSONObject()
            .put("id", deviceId)
            .put("device_type", "android")
            .put("name", model.ifBlank { "Android Phone" })
            .put("model", model)
            .put("app_version", telemetry.optString("app_version", "1.5.12"))
            .put("local_ip", telemetry.optString("local_ip", JSONObject.NULL.toString()).let { if (telemetry.has("local_ip")) telemetry.getString("local_ip") else JSONObject.NULL })
            .put("lan_port", LocalBridgeServer.DEFAULT_PORT)
            .put("telemetry", telemetry.put("android_version", androidVersion))
    }
}

class CloudMeshClient(
    private val tokenStore: BridgeTokenStore,
    private val controller: PhoneController,
) {
    private val running = AtomicBoolean(false)
    private val sseThreadLock = Any()
    private var sseWorker: Thread? = null
    private var heartbeatWorker: Thread? = null
    private val commandPool = Executors.newCachedThreadPool()

    @Volatile
    var lastCloudStatus: String = "Cloud not signed in"
        private set

    fun start() {
        if (!running.compareAndSet(false, true)) return
        heartbeatWorker = Thread({
            while (running.get()) {
                val jwt = tokenStore.getCloudJwt()
                if (jwt.isNotEmpty()) {
                    try {
                        registerOrHeartbeat(jwt)
                    } catch (t: Throwable) {
                        lastCloudStatus = "Cloud error: ${t.message ?: "unreachable"}"
                    }
                } else {
                    lastCloudStatus = "Paste Cloud JWT to enable remote PC <-> Phone relay"
                }
                sleepQuietly(HEARTBEAT_INTERVAL_MS)
            }
        }, "GeminiMinisCloudHeartbeat").apply {
            isDaemon = true
            start()
        }

        synchronized(sseThreadLock) {
            sseWorker = Thread({
                while (running.get()) {
                    val jwt = tokenStore.getCloudJwt()
                    if (jwt.isEmpty()) {
                        sleepQuietly(3_000L)
                        continue
                    }
                    try {
                        registerOrHeartbeat(jwt)
                        pollPendingCommands(jwt)
                        listenDeviceSse(jwt)
                    } catch (t: Throwable) {
                        lastCloudStatus = "Cloud reconnect: ${t.message ?: "network"}"
                    }
                    sleepQuietly(3_500L)
                }
            }, "GeminiMinisCloudSse").apply {
                isDaemon = true
                start()
            }
        }
    }

    fun triggerImmediateReconnect() {
        val jwt = tokenStore.getCloudJwt()
        if (jwt.isEmpty()) {
            lastCloudStatus = "Cloud JWT cleared"
            return
        }
        commandPool.execute {
            try {
                registerOrHeartbeat(jwt)
                pollPendingCommands(jwt)
            } catch (t: Throwable) {
                lastCloudStatus = "Cloud connect failed: ${t.message ?: "error"}"
            }
        }
    }

    fun stop() {
        running.set(false)
        commandPool.shutdownNow()
    }

    private fun registerOrHeartbeat(jwt: String) {
        val base = tokenStore.getCloudBaseUrl()
        val devId = tokenStore.getOrCreateCloudDeviceId()
        val telem = controller.getTelemetryJson()
        val payload = CloudMeshCommandRouter.buildRegisterPayload(
            deviceId = devId,
            model = telem.optString("model", "Android"),
            androidVersion = telem.optString("android_version", ""),
            telemetry = telem,
        )
        val res = httpJson("POST", "$base/v1/devices/register", jwt, payload, 12_000)
        if (res.optBoolean("ok", true) && res.has("device")) {
            lastCloudStatus = "Connected to Cloud Relay ($devId)"
        }
    }

    private fun pollPendingCommands(jwt: String) {
        val base = tokenStore.getCloudBaseUrl()
        val devId = tokenStore.getOrCreateCloudDeviceId()
        val res = httpJson("GET", "$base/v1/devices/$devId/commands/pending", jwt, null, 12_000)
        val cmds = res.optJSONArray("commands") ?: return
        for (i in 0 until cmds.length()) {
            val cmd = cmds.optJSONObject(i) ?: continue
            commandPool.execute { handleIncomingCommand(jwt, cmd) }
        }
    }

    private fun listenDeviceSse(jwt: String) {
        val base = tokenStore.getCloudBaseUrl()
        val devId = tokenStore.getOrCreateCloudDeviceId()
        val conn = (URL("$base/v1/devices/$devId/stream").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            setRequestProperty("Authorization", "Bearer $jwt")
            setRequestProperty("Accept", "text/event-stream")
            connectTimeout = 12_000
            readTimeout = 45_000
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("SSE HTTP $code")
            }
            lastCloudStatus = "Cloud Relay LIVE ($devId)"
            BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use { reader ->
                val dataBuf = StringBuilder()
                while (running.get() && tokenStore.getCloudJwt().isNotEmpty()) {
                    val line = reader.readLine() ?: break
                    if (line.startsWith("data:")) {
                        dataBuf.append(line.removePrefix("data:").trim())
                    } else if (line.isEmpty() && dataBuf.isNotEmpty()) {
                        val raw = dataBuf.toString()
                        dataBuf.setLength(0)
                        try {
                            val ev = JSONObject(raw)
                            val cmd = ev.optJSONObject("command")
                            if (cmd != null) {
                                commandPool.execute { handleIncomingCommand(jwt, cmd) }
                            }
                        } catch (_: Throwable) {
                        }
                    }
                }
            }
        } finally {
            try {
                conn.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    private fun handleIncomingCommand(jwt: String, cmd: JSONObject) {
        val cmdId = cmd.optString("id", "").trim()
        if (cmdId.isEmpty()) return
        val status = cmd.optString("status", "")
        if (status == "completed" || status == "failed") return

        val cmdType = cmd.optString("command_type", "")
        val payload = cmd.optJSONObject("payload") ?: JSONObject()
        val base = tokenStore.getCloudBaseUrl()

        submitCommandResult(base, jwt, cmdId, "running", null, null)

        try {
            val resultJson: JSONObject = if (cmdType == "phone_tool") {
                val op = payload.optString("op", "status")
                val args = payload.optJSONObject("args") ?: JSONObject()
                executePhoneOp(op, args)
            } else {
                JSONObject().put("ok", false).put("error", "Unsupported Android command_type '$cmdType'")
            }
            if (resultJson.optBoolean("ok", true)) {
                submitCommandResult(base, jwt, cmdId, "completed", resultJson, null)
            } else {
                submitCommandResult(
                    base,
                    jwt,
                    cmdId,
                    "failed",
                    resultJson,
                    resultJson.optString("error", "Phone command failed"),
                )
            }
        } catch (t: Throwable) {
            submitCommandResult(base, jwt, cmdId, "failed", null, t.message ?: "Phone command error")
        }
    }

    private fun executePhoneOp(op: String, args: JSONObject): JSONObject {
        return when (op.trim().lowercase()) {
            "status" -> controller.getTelemetryJson()
            "screen" -> {
                val acc = GeminiMinisAccessibilityService.instance
                acc?.captureScreenWithRefs()
                    ?: JSONObject().put("ok", false).put("error", "Accessibility Service disabled on phone")
            }
            "ui_tree" -> {
                val acc = GeminiMinisAccessibilityService.instance
                if (acc != null) {
                    JSONObject().put("ok", true).put("ui_refs", acc.dumpUiTree())
                } else {
                    JSONObject().put("ok", false).put("error", "Accessibility Service disabled on phone")
                }
            }
            "action" -> {
                val kind = args.optString("action", "tap").trim().lowercase()
                when (kind) {
                    "open_app" -> controller.openApp(args.optString("package", "").ifBlank { args.optString("app", "") })
                    "open_url" -> controller.openUrl(args.optString("url", ""))
                    else -> GeminiMinisAccessibilityService.instance?.performUiAction(args, controller)
                        ?: JSONObject().put("ok", false).put("error", "Accessibility Service disabled on phone")
                }
            }
            "contacts" -> controller.searchContacts(args.optString("query", ""), args.optInt("limit", 20))
            "call" -> controller.placeCall(args.optString("number", ""), args.optBoolean("direct", false))
            "sms_list" -> controller.listSms(args.optInt("limit", 20))
            "sms_send" -> controller.sendSms(args.optString("to", ""), args.optString("body", ""))
            "device_control" -> controller.deviceControl(args)
            "apps" -> controller.listLaunchableApps()
            "notifications" -> JSONObject()
                .put("ok", true)
                .put("listener_connected", CompanionNotificationListener.isConnected())
                .put("notifications", NotificationRingBuffer.snapshotJson(25))
            else -> JSONObject().put("ok", false).put("error", "Unknown phone operation '$op'")
        }
    }

    private fun submitCommandResult(
        base: String,
        jwt: String,
        cmdId: String,
        status: String,
        result: JSONObject?,
        errorMsg: String?,
    ) {
        val body = JSONObject().put("status", status)
        if (result != null) body.put("result", result)
        if (!errorMsg.isNullOrBlank()) body.put("error_message", errorMsg)
        try {
            httpJson("POST", "$base/v1/devices/commands/$cmdId/result", jwt, body, 10_000)
        } catch (_: Throwable) {
        }
    }

    fun listOnlineDesktops(): List<JSONObject> {
        val jwt = tokenStore.getCloudJwt()
        if (jwt.isEmpty()) return emptyList()
        val base = tokenStore.getCloudBaseUrl()
        val res = httpJson("GET", "$base/v1/devices", jwt, null, 12_000)
        val arr = res.optJSONArray("devices") ?: return emptyList()
        val desktops = ArrayList<JSONObject>()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optString("device_type") == "desktop") {
                desktops.add(item)
            }
        }
        return desktops
    }

    fun sendDesktopCommand(
        desktopId: String,
        commandType: String,
        payload: JSONObject,
        waitMs: Long = 25_000L,
    ): JSONObject {
        val jwt = tokenStore.getCloudJwt()
        if (jwt.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "Cloud JWT not set in Android app")
        }
        val base = tokenStore.getCloudBaseUrl()
        val body = JSONObject()
            .put("from_device_id", tokenStore.getOrCreateCloudDeviceId())
            .put("command_type", commandType)
            .put("payload", payload)
            .put("wait_ms", waitMs.coerceIn(1_000L, 25_000L))
        val res = httpJson("POST", "$base/v1/devices/$desktopId/commands", jwt, body, 30_000)
        var cmd = res.optJSONObject("command") ?: return JSONObject().put("ok", false).put("error", "Missing command envelope")
        var status = cmd.optString("status", "")
        val cmdId = cmd.optString("id", "")
        var attempts = 0
        while (status != "completed" && status != "failed" && cmdId.isNotEmpty() && attempts < 18) {
            sleepQuietly(1_500L)
            attempts += 1
            val polled = httpJson("GET", "$base/v1/devices/commands/$cmdId", jwt, null, 10_000)
            cmd = polled.optJSONObject("command") ?: cmd
            status = cmd.optString("status", "")
        }
        return when (status) {
            "completed" -> cmd.optJSONObject("result") ?: JSONObject().put("ok", true)
            "failed" -> JSONObject().put("ok", false).put("error", cmd.optString("error_message", "Desktop command failed"))
            else -> JSONObject().put("ok", false).put("error", "Desktop PC timed out waiting for reply")
        }
    }

    private fun httpJson(
        method: String,
        urlStr: String,
        jwt: String,
        body: JSONObject?,
        timeoutMs: Int,
    ): JSONObject {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            setRequestProperty("Authorization", "Bearer $jwt")
            setRequestProperty("Accept", "application/json")
            connectTimeout = timeoutMs.coerceAtMost(15_000)
            readTimeout = timeoutMs
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        return try {
            if (body != null) {
                conn.outputStream.use { os ->
                    os.write(body.toString().toByteArray(StandardCharsets.UTF_8))
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            val parsed = try {
                if (text.trim().startsWith("{")) JSONObject(text) else JSONObject().put("raw", text)
            } catch (_: Throwable) {
                JSONObject().put("raw", text)
            }
            if (code !in 200..299) {
                val msg = parsed.optString("error", "HTTP $code")
                throw IllegalStateException(msg)
            }
            parsed
        } finally {
            conn.disconnect()
        }
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
        }
    }

    companion object {
        private const val HEARTBEAT_INTERVAL_MS = 25_000L
    }
}
