package uz.geminibots.companion

import android.content.Context
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object CloudProofSigner {
    const val CLIENT_HEADER = "gemini-bots-android/${BuildConfig.VERSION_NAME}"

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format("%02x", b.toInt() and 0xff))
        }
        return sb.toString()
    }

    fun hmacSha256Hex(secret: String, data: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(StandardCharsets.UTF_8), "HmacSHA256"))
        val raw = mac.doFinal(data.toByteArray(StandardCharsets.UTF_8))
        val sb = StringBuilder(raw.size * 2)
        for (b in raw) {
            sb.append(String.format("%02x", b.toInt() and 0xff))
        }
        return sb.toString()
    }

    fun buildProofHeaders(
        method: String,
        pathAndQuery: String,
        bodyBytes: ByteArray,
        deviceId: String,
        secret: String,
        timestampSec: Long,
        nonce: String,
        clientHeader: String = CLIENT_HEADER,
    ): Map<String, String> {
        val headers = LinkedHashMap<String, String>()
        headers["X-Studio-Client"] = clientHeader
        if (deviceId.isBlank() || secret.isBlank()) return headers
        val bodySha = sha256Hex(bodyBytes)
        val canonical = listOf(
            method.uppercase(),
            pathAndQuery,
            timestampSec.toString(),
            nonce,
            bodySha,
            clientHeader,
            deviceId,
        ).joinToString("\n")
        val sig = hmacSha256Hex(secret, canonical)
        headers["X-Studio-Device"] = deviceId
        headers["X-Studio-Timestamp"] = timestampSec.toString()
        headers["X-Studio-Nonce"] = nonce
        headers["X-Studio-Proof"] = sig
        return headers
    }
}

object BridgeTokenVerifier {
    const val MAX_FAILED_PIN_ATTEMPTS = 5
    const val LOCKOUT_WINDOW_MS = 60_000L

    fun constantTimeEquals(a: String?, b: String?): Boolean {
        if (a.isNullOrEmpty() || b.isNullOrEmpty()) return false
        val aBytes = a.toByteArray(StandardCharsets.UTF_8)
        val bBytes = b.toByteArray(StandardCharsets.UTF_8)
        return MessageDigest.isEqual(aBytes, bBytes)
    }

    fun extractBearerToken(authHeader: String?): String? {
        if (authHeader.isNullOrBlank()) return null
        val trimmed = authHeader.trim()
        if (!trimmed.regionMatches(0, "Bearer ", 0, 7, ignoreCase = true)) {
            return null
        }
        val token = trimmed.substring(7).trim()
        return if (token.isEmpty()) null else token
    }

    fun verifyBearerHeader(authHeader: String?, acceptedTokens: List<String>): Boolean {
        val supplied = extractBearerToken(authHeader) ?: return false
        var matched = false
        for (candidate in acceptedTokens) {
            if (candidate.isNotBlank() && constantTimeEquals(supplied, candidate.trim())) {
                matched = true
            }
        }
        return matched
    }

    fun verifyPin(submittedPin: String?, expectedPin: String?): Boolean {
        val cleanSub = submittedPin?.trim().orEmpty()
        val cleanExp = expectedPin?.trim().orEmpty()
        if (cleanSub.length != 6 || cleanExp.length != 6) return false
        return constantTimeEquals(cleanSub, cleanExp)
    }

    class FailedPinTracker(private val nowMs: () -> Long = { System.currentTimeMillis() }) {
        private var consecutiveFailures = 0
        private var lockedUntilMs = 0L

        @Synchronized
        fun isLockedOut(): Boolean {
            val now = nowMs()
            if (lockedUntilMs > now) return true
            if (lockedUntilMs != 0L) {
                lockedUntilMs = 0L
                consecutiveFailures = 0
            }
            return false
        }

        @Synchronized
        fun recordFailure(): Boolean {
            consecutiveFailures += 1
            if (consecutiveFailures >= MAX_FAILED_PIN_ATTEMPTS) {
                lockedUntilMs = nowMs() + LOCKOUT_WINDOW_MS
                return true
            }
            return false
        }

        @Synchronized
        fun recordSuccess() {
            consecutiveFailures = 0
            lockedUntilMs = 0L
        }
    }
}

class BridgeTokenStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val rng = SecureRandom()
    val pinTracker = BridgeTokenVerifier.FailedPinTracker()

    fun getOrCreateAuthToken(): String {
        val existing = prefs.getString(KEY_AUTH_TOKEN, null)?.trim().orEmpty()
        if (existing.length >= 16) return existing
        val generated = "gmbp_" + randomHex(16)
        prefs.edit().putString(KEY_AUTH_TOKEN, generated).apply()
        return generated
    }

    fun rotateAuthToken(): String {
        val generated = "gmbp_" + randomHex(16)
        prefs.edit().putString(KEY_AUTH_TOKEN, generated).apply()
        return generated
    }

    fun getOrCreatePin(): String {
        val existing = prefs.getString(KEY_PAIRING_PIN, null)?.trim().orEmpty()
        if (existing.length == 6 && existing.all { it.isDigit() }) return existing
        return rotatePin()
    }

    fun rotatePin(): String {
        val code = (100_000 + rng.nextInt(900_000)).toString()
        prefs.edit().putString(KEY_PAIRING_PIN, code).apply()
        return code
    }

    fun getOrCreateCloudDeviceId(): String {
        val existing = prefs.getString(KEY_CLOUD_DEVICE_ID, null)?.trim().orEmpty()
        if (existing.startsWith("android_") && existing.length >= 16) return existing
        val generated = "android_" + randomHex(6)
        prefs.edit().putString(KEY_CLOUD_DEVICE_ID, generated).apply()
        return generated
    }

    fun getCloudJwt(): String = prefs.getString(KEY_CLOUD_JWT, null)?.trim().orEmpty()

    fun setCloudJwt(jwt: String) {
        prefs.edit().putString(KEY_CLOUD_JWT, jwt.trim()).apply()
    }

    fun getCloudBaseUrl(): String {
        val raw = prefs.getString(KEY_CLOUD_BASE_URL, null)?.trim().orEmpty()
        return sanitizeCloudUrl(raw)
    }

    fun setCloudBaseUrl(url: String) {
        prefs.edit().putString(KEY_CLOUD_BASE_URL, sanitizeCloudUrl(url)).apply()
    }

    fun getCloudProofDeviceId(): String =
        prefs.getString(KEY_CLOUD_PROOF_DEVICE_ID, null)?.trim().orEmpty()

    fun getCloudClientSecret(): String =
        prefs.getString(KEY_CLOUD_CLIENT_SECRET, null)?.trim().orEmpty()

    fun setCloudProof(deviceId: String?, secret: String?) {
        val ed = prefs.edit()
        deviceId?.trim()?.takeIf { it.isNotEmpty() }?.let { ed.putString(KEY_CLOUD_PROOF_DEVICE_ID, it) }
        secret?.trim()?.takeIf { it.isNotEmpty() }?.let { ed.putString(KEY_CLOUD_CLIENT_SECRET, it) }
        ed.apply()
    }

    fun buildCloudProofHeaders(
        method: String,
        pathAndQuery: String,
        bodyBytes: ByteArray = ByteArray(0),
    ): Map<String, String> {
        val devId = getCloudProofDeviceId()
        val secret = getCloudClientSecret()
        return CloudProofSigner.buildProofHeaders(
            method = method,
            pathAndQuery = pathAndQuery,
            bodyBytes = bodyBytes,
            deviceId = devId,
            secret = secret,
            timestampSec = System.currentTimeMillis() / 1000L,
            nonce = randomHex(16),
        )
    }

    fun readUsbPairToken(): String? {
        return try {
            val baseDir = appContext.getExternalFilesDir(null) ?: return null
            val tokenFile = File(baseDir, USB_PAIR_FILENAME)
            if (!tokenFile.exists() || !tokenFile.isFile) return null
            val text = tokenFile.readText(StandardCharsets.UTF_8).trim()
            if (text.length >= 8) text else null
        } catch (_: Throwable) {
            null
        }
    }

    fun getAcceptedTokens(): List<String> {
        val tokens = mutableListOf(getOrCreateAuthToken())
        val usbToken = readUsbPairToken()
        if (!usbToken.isNullOrBlank()) {
            tokens.add(usbToken)
        }
        return tokens
    }

    fun authorizeHeader(authHeader: String?): Boolean {
        return BridgeTokenVerifier.verifyBearerHeader(authHeader, getAcceptedTokens())
    }

    private fun randomHex(byteLen: Int): String {
        val bytes = ByteArray(byteLen)
        rng.nextBytes(bytes)
        val sb = StringBuilder(byteLen * 2)
        for (b in bytes) {
            sb.append(String.format("%02x", b.toInt() and 0xff))
        }
        return sb.toString()
    }

    companion object {
        private const val PREFS_NAME = "gemini_minis_bridge"
        private const val KEY_AUTH_TOKEN = "auth_token"
        private const val KEY_PAIRING_PIN = "pairing_pin"
        private const val KEY_CLOUD_DEVICE_ID = "cloud_device_id"
        private const val KEY_CLOUD_JWT = "cloud_jwt"
        private const val KEY_CLOUD_BASE_URL = "cloud_base_url"
        private const val KEY_CLOUD_PROOF_DEVICE_ID = "cloud_proof_device_id"
        private const val KEY_CLOUD_CLIENT_SECRET = "cloud_client_secret"
        private const val USB_PAIR_FILENAME = "usb_pair.token"
        const val DEFAULT_CLOUD_URL = "https://gemini-bots-api.onrender.com"

        fun sanitizeCloudUrl(raw: String?): String {
            val trimmed = raw?.trim()?.trimEnd('/').orEmpty()
            if (trimmed.isEmpty()) return DEFAULT_CLOUD_URL
            return if (trimmed.startsWith("https://", ignoreCase = true)) {
                trimmed
            } else {
                DEFAULT_CLOUD_URL
            }
        }
    }
}
