package uz.geminibots.companion

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.QRCodeWriter
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

data class DesktopQrPayload(
    val ips: List<String>,
    val lanPort: Int,
    val otk: String,
    val pcId: String,
    val pcName: String,
    val cloudUrl: String,
)

object QrPairingCodec {
    /** Parses `gminis://pair?v=1&ips=...&port=...&otk=...&pc_id=...&pc_name=...&cloud=...` QR URIs cleanly. */
    fun parseDesktopQrUri(raw: String?): DesktopQrPayload? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null

        if (trimmed.startsWith("{")) {
            return try {
                val j = JSONObject(trimmed)
                val otk = j.optString("otk", "").trim()
                if (otk.isEmpty()) return null
                val ipsArr = j.optJSONArray("ips")
                val ips = mutableListOf<String>()
                if (ipsArr != null) {
                    for (i in 0 until ipsArr.length()) {
                        val s = ipsArr.optString(i, "").trim()
                        if (s.isNotEmpty()) ips.add(s)
                    }
                }
                DesktopQrPayload(
                    ips = ips,
                    lanPort = j.optInt("lan_port", j.optInt("port", 43220)),
                    otk = otk,
                    pcId = j.optString("desktop_id", j.optString("pc_id", "")).trim(),
                    pcName = j.optString("desktop_name", j.optString("pc_name", "Windows PC")).trim(),
                    cloudUrl = BridgeTokenStore.sanitizeCloudUrl(j.optString("cloud_base_url", j.optString("cloud", ""))),
                )
            } catch (_: Throwable) {
                null
            }
        }

        if (!trimmed.startsWith("gminis://", ignoreCase = true)) {
            return null
        }

        return try {
            val uri = URI(trimmed)
            val query = uri.rawQuery ?: return null
            val params = LinkedHashMap<String, String>()
            for (pair in query.split('&')) {
                val idx = pair.indexOf('=')
                if (idx <= 0) continue
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                params[k] = v
            }
            val otk = params["otk"]?.trim().orEmpty()
            if (otk.isEmpty()) return null
            val ips = params["ips"]
                ?.split(',')
                ?.map { it.trim() }
                ?.filter { it.isNotEmpty() }
                .orEmpty()
            val port = params["port"]?.toIntOrNull()?.takeIf { it in 1..65535 } ?: 43220
            DesktopQrPayload(
                ips = ips,
                lanPort = port,
                otk = otk,
                pcId = params["pc_id"]?.trim().orEmpty(),
                pcName = params["pc_name"]?.trim()?.ifEmpty { "Windows PC" } ?: "Windows PC",
                cloudUrl = BridgeTokenStore.sanitizeCloudUrl(params["cloud"]),
            )
        } catch (_: Throwable) {
            null
        }
    }

    /** Generates a compact grayscale QR matrix for unit testing or rendering. */
    fun encodeQrMatrix(content: String, size: Int = 128): Pair<Int, BooleanArray> {
        val bitMatrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
        val w = bitMatrix.width
        val h = bitMatrix.height
        val arr = BooleanArray(w * h)
        for (y in 0 until h) {
            for (x in 0 until w) {
                arr[y * w + x] = bitMatrix.get(x, y)
            }
        }
        return w to arr
    }

    /** Decodes raw camera grayscale/Y-plane bytes into a QR string if detected. */
    fun decodeLuminance(yPlane: ByteArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || yPlane.size < width * height) return null
        return try {
            val source = PlanarYUVLuminanceSource(
                yPlane,
                width,
                height,
                0,
                0,
                width,
                height,
                false,
            )
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            val hints = mapOf(DecodeHintType.TRY_HARDER to true)
            QRCodeReader().decode(bitmap, hints)?.text?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Connects to the Windows PC LAN listener over all candidate IPs concurrently to claim a QR token
     * in milliseconds, receiving desktop LAN bearer token, Cloud JWT, and AI provider bootstrap.
     */
    fun claimDesktopQrHandshake(
        payload: DesktopQrPayload,
        tokenStore: BridgeTokenStore,
        controller: PhoneController,
    ): JSONObject {
        if (payload.ips.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "Desktop QR code has no reachable LAN IP addresses")
        }

        val telem = controller.getTelemetryJson()
        val reqBody = JSONObject()
            .put("otk", payload.otk)
            .put("phone_id", tokenStore.getOrCreateCloudDeviceId())
            .put("name", telem.optString("model", "Android Phone"))
            .put("model", telem.optString("model", "Android"))
            .put("android_version", telem.optString("android_version", ""))
            .put("app_version", telem.optString("app_version", BuildConfig.VERSION_NAME))
            .put("local_ip", telem.optString("local_ip", ""))
            .put("lan_port", LocalBridgeServer.DEFAULT_PORT)
            .put("phone_token", tokenStore.getOrCreateAuthToken())
            .put("cloud_device_id", tokenStore.getOrCreateCloudDeviceId())
            .put("charging", telem.optBoolean("charging", false))
            .put("accessibility_enabled", telem.optBoolean("accessibility_enabled", false))
        if (telem.has("battery_pct")) {
            reqBody.put("battery_pct", telem.getInt("battery_pct"))
        }

        val pool = Executors.newFixedThreadPool(payload.ips.size.coerceAtMost(4))
        val winner = AtomicReference<Pair<String, JSONObject>?>(null)
        val latch = CountDownLatch(payload.ips.size)
        val lastErr = AtomicReference("Desktop unreachable on Wi-Fi LAN (${payload.ips.joinToString()})")

        for (ip in payload.ips) {
            pool.execute {
                try {
                    val conn = (URL("http://$ip:${payload.lanPort}/v1/lan/qr-claim").openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        setRequestProperty("Content-Type", "application/json; charset=utf-8")
                        connectTimeout = 2_000
                        readTimeout = 4_000
                        doOutput = true
                    }
                    try {
                        val bytes = reqBody.toString().toByteArray(StandardCharsets.UTF_8)
                        conn.outputStream.use { it.write(bytes) }
                        val code = conn.responseCode
                        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                        val txt = stream?.let { BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).readText() }.orEmpty()
                        val resJson = if (txt.trim().startsWith("{")) JSONObject(txt) else JSONObject()
                        if (code in 200..299 && resJson.optBoolean("ok", false)) {
                            winner.compareAndSet(null, ip to resJson)
                        } else {
                            val err = resJson.optString("error", "HTTP $code from $ip")
                            lastErr.set(err)
                        }
                    } finally {
                        conn.disconnect()
                    }
                } catch (t: Throwable) {
                    lastErr.set("${t.message ?: t.javaClass.simpleName} ($ip)")
                } finally {
                    latch.countDown()
                }
            }
        }

        try {
            latch.await(5_500, TimeUnit.MILLISECONDS)
        } finally {
            pool.shutdownNow()
        }

        val won = winner.get()
            ?: return JSONObject().put("ok", false).put("error", lastErr.get())
        val matchedIp = won.first
        val resp = won.second
        resp.put("matched_lan_ip", matchedIp)
        return resp
    }
}
