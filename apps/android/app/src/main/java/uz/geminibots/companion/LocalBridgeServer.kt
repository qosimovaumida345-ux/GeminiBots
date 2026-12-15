package uz.geminibots.companion

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class ParsedHttpRequest(
    val method: String,
    val path: String,
    val query: String,
    val headers: Map<String, String>,
    val body: String,
)

object LocalBridgeHttpParser {
    const val MAX_BODY_BYTES = 2 * 1024 * 1024

    fun parseRequestLine(line: String): Triple<String, String, String>? {
        val parts = line.trim().split(' ')
        if (parts.size < 2) return null
        val method = parts[0].trim().uppercase(Locale.US)
        val rawTarget = parts[1].trim()
        val qIdx = rawTarget.indexOf('?')
        val path = if (qIdx >= 0) rawTarget.substring(0, qIdx) else rawTarget
        val query = if (qIdx >= 0) rawTarget.substring(qIdx + 1) else ""
        return Triple(method, path, query)
    }

    fun parseHeadersAndContentLength(headerLines: List<String>): Pair<Map<String, String>, Int> {
        val map = LinkedHashMap<String, String>()
        for (line in headerLines) {
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val k = line.substring(0, colon).trim().lowercase(Locale.US)
            val v = line.substring(colon + 1).trim()
            map[k] = v
        }
        val contentLen = map["content-length"]?.toIntOrNull()?.coerceIn(0, MAX_BODY_BYTES) ?: 0
        return map to contentLen
    }

    fun buildHttpResponse(statusCode: Int, statusText: String, jsonBody: String): ByteArray {
        val bodyBytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
        val header = buildString {
            append("HTTP/1.1 ").append(statusCode).append(' ').append(statusText).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.US_ASCII)
        return header + bodyBytes
    }
}

class LocalBridgeServer(
    private val tokenStore: BridgeTokenStore,
    private val controller: PhoneController,
    private val port: Int = DEFAULT_PORT,
) {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val workers = Executors.newCachedThreadPool()

    fun start() {
        if (!running.compareAndSet(false, true)) return
        val acceptThread = Thread({
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress("0.0.0.0", port))
                serverSocket = ss
                while (running.get()) {
                    try {
                        val client = ss.accept()
                        workers.execute { handleClient(client) }
                    } catch (_: Throwable) {
                        if (!running.get()) break
                    }
                }
            } catch (_: Throwable) {
            }
        }, "GeminiMinisBridgeAccept")
        acceptThread.isDaemon = true
        acceptThread.start()
    }

    fun stop() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Throwable) {
        }
        serverSocket = null
        workers.shutdownNow()
    }

    private fun readHttpRequest(input: InputStream): ParsedHttpRequest? {
        val buf = BufferedInputStream(input)
        val headerLines = ArrayList<String>()
        while (true) {
            val line = readAsciiLine(buf) ?: return null
            if (line.isEmpty()) break
            headerLines.add(line)
            if (headerLines.size > 64) return null
        }
        if (headerLines.isEmpty()) return null
        val reqLine = LocalBridgeHttpParser.parseRequestLine(headerLines[0]) ?: return null
        val (headers, contentLen) = LocalBridgeHttpParser.parseHeadersAndContentLength(headerLines.drop(1))
        val bodyBytes = ByteArray(contentLen)
        var readSoFar = 0
        while (readSoFar < contentLen) {
            val n = buf.read(bodyBytes, readSoFar, contentLen - readSoFar)
            if (n <= 0) break
            readSoFar += n
        }
        val bodyStr = String(bodyBytes, 0, readSoFar, StandardCharsets.UTF_8)
        return ParsedHttpRequest(reqLine.first, reqLine.second, reqLine.third, headers, bodyStr)
    }

    private fun readAsciiLine(stream: BufferedInputStream): String? {
        val out = ByteArrayOutputStream(128)
        while (true) {
            val b = stream.read()
            if (b == -1) {
                return if (out.size() == 0) null else out.toString("US-ASCII")
            }
            if (b == '\n'.code) break
            if (b != '\r'.code) {
                out.write(b)
                if (out.size() > 8192) break
            }
        }
        return out.toString("US-ASCII")
    }

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            try {
                sock.soTimeout = 12_000
                val req = readHttpRequest(sock.getInputStream()) ?: return
                val (statusCode, statusText, responseJson) = routeRequest(req)
                val payload = LocalBridgeHttpParser.buildHttpResponse(statusCode, statusText, responseJson.toString())
                val out = sock.getOutputStream()
                out.write(payload)
                out.flush()
            } catch (_: Throwable) {
            }
        }
    }

    private fun routeRequest(req: ParsedHttpRequest): Triple<Int, String, JSONObject> {
        // 1. Public unauthenticated health probe (matches phone_bridge.rs /health)
        if (req.method == "GET" && req.path == "/health") {
            return Triple(200, "OK", controller.getTelemetryJson())
        }

        // 2. PIN pairing over LAN (rate-limited after 5 bad guesses)
        if (req.method == "POST" && req.path == "/v1/pair/pin") {
            if (tokenStore.pinTracker.isLockedOut()) {
                return Triple(429, "Too Many Requests", JSONObject().put("ok", false).put("error", "Too many wrong PIN attempts. Wait 60s and retry."))
            }
            val bodyJson = parseJsonObject(req.body)
            val submitted = bodyJson.optString("pin", "")
            val expected = tokenStore.getOrCreatePin()
            if (!BridgeTokenVerifier.verifyPin(submitted, expected)) {
                tokenStore.pinTracker.recordFailure()
                return Triple(403, "Forbidden", JSONObject().put("ok", false).put("error", "Invalid 6-digit pairing PIN"))
            }
            tokenStore.pinTracker.recordSuccess()
            val out = controller.getTelemetryJson()
            out.put("token", tokenStore.getOrCreateAuthToken())
            out.put("paired_client", bodyJson.optString("client_name", "Desktop"))
            return Triple(200, "OK", out)
        }

        // 3. Bearer auth gate for all remaining endpoints (accepts primary token OR ADB usb_pair.token)
        if (!tokenStore.authorizeHeader(req.headers["authorization"])) {
            return Triple(401, "Unauthorized", JSONObject().put("ok", false).put("error", "Missing or invalid Bearer token"))
        }

        val bodyJson = parseJsonObject(req.body)
        val res = when {
            req.method == "GET" && req.path == "/v1/screen" -> {
                val acc = GeminiMinisAccessibilityService.instance
                if (acc == null) {
                    JSONObject().put("ok", false).put("error", "Enable Gemini Minis Accessibility Service on the phone for screen automation.")
                } else {
                    acc.captureScreenWithRefs()
                }
            }
            req.method == "GET" && req.path == "/v1/ui-tree" -> {
                val acc = GeminiMinisAccessibilityService.instance
                if (acc == null) {
                    JSONObject().put("ok", false).put("error", "Enable Gemini Minis Accessibility Service on the phone for UI inspection.")
                } else {
                    JSONObject().put("ok", true).put("ui_refs", acc.dumpUiTree())
                }
            }
            req.method == "POST" && req.path == "/v1/action" -> {
                val actionName = bodyJson.optString("action", "tap").trim().lowercase()
                when (actionName) {
                    "open_app" -> controller.openApp(bodyJson.optString("package", "").ifBlank { bodyJson.optString("app", "") })
                    "open_url" -> controller.openUrl(bodyJson.optString("url", ""))
                    else -> {
                        val acc = GeminiMinisAccessibilityService.instance
                        if (acc == null) {
                            JSONObject().put("ok", false).put("error", "Enable Gemini Minis Accessibility Service on the phone to tap/swipe/type.")
                        } else {
                            acc.performUiAction(bodyJson, controller)
                        }
                    }
                }
            }
            req.method == "POST" && req.path == "/v1/contacts" -> {
                controller.searchContacts(bodyJson.optString("query", ""), bodyJson.optInt("limit", 20))
            }
            req.method == "POST" && req.path == "/v1/call" -> {
                controller.placeCall(bodyJson.optString("number", ""), bodyJson.optBoolean("direct", false))
            }
            req.method == "POST" && req.path == "/v1/sms" -> {
                controller.listSms(bodyJson.optInt("limit", 20))
            }
            req.method == "POST" && req.path == "/v1/sms/send" -> {
                controller.sendSms(bodyJson.optString("to", ""), bodyJson.optString("body", ""))
            }
            req.method == "POST" && req.path == "/v1/device" -> {
                controller.deviceControl(bodyJson)
            }
            req.method == "GET" && req.path == "/v1/apps" -> {
                controller.listLaunchableApps()
            }
            req.method == "GET" && req.path == "/v1/notifications" -> {
                JSONObject()
                    .put("ok", true)
                    .put("listener_connected", CompanionNotificationListener.isConnected())
                    .put("notifications", NotificationRingBuffer.snapshotJson(25))
            }
            else -> return Triple(404, "Not Found", JSONObject().put("ok", false).put("error", "Unknown endpoint ${req.method} ${req.path}"))
        }

        val code = if (res.optBoolean("ok", true)) 200 else 400
        val txt = if (code == 200) "OK" else "Bad Request"
        return Triple(code, txt, res)
    }

    private fun parseJsonObject(raw: String): JSONObject {
        val clean = raw.trim()
        if (clean.isEmpty()) return JSONObject()
        return try {
            JSONObject(clean)
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    companion object {
        const val DEFAULT_PORT = 43219
    }
}
