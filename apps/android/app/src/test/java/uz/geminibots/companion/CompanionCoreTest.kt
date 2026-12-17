package uz.geminibots.companion

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CompanionCoreTest {
    @Test
    fun bearerAndPinVerificationRespectsConstantTimeAndLockout() {
        val tokens = listOf("gmbp_primary_12345678", "gmbp_usb_98765432")
        assertTrue(BridgeTokenVerifier.verifyBearerHeader("Bearer gmbp_primary_12345678", tokens))
        assertTrue(BridgeTokenVerifier.verifyBearerHeader("bearer gmbp_usb_98765432", tokens))
        assertFalse(BridgeTokenVerifier.verifyBearerHeader("Bearer wrong_token", tokens))
        assertFalse(BridgeTokenVerifier.verifyBearerHeader("Basic abc", tokens))
        assertFalse(BridgeTokenVerifier.verifyBearerHeader(null, tokens))

        assertTrue(BridgeTokenVerifier.verifyPin("482910", "482910"))
        assertFalse(BridgeTokenVerifier.verifyPin("48291", "482910"))
        assertFalse(BridgeTokenVerifier.verifyPin("482911", "482910"))

        var now = 10_000L
        val tracker = BridgeTokenVerifier.FailedPinTracker { now }
        assertFalse(tracker.isLockedOut())
        repeat(4) { assertFalse(tracker.recordFailure()) }
        assertTrue(tracker.recordFailure())
        assertTrue(tracker.isLockedOut())
        now += BridgeTokenVerifier.LOCKOUT_WINDOW_MS + 1
        assertFalse(tracker.isLockedOut())
    }

    @Test
    fun httpParserParsesRequestLineHeadersAndBuildsJsonResponse() {
        val parsed = LocalBridgeHttpParser.parseRequestLine("POST /v1/action?fast=1 HTTP/1.1")
        assertNotNull(parsed)
        assertEquals("POST", parsed!!.first)
        assertEquals("/v1/action", parsed.second)
        assertEquals("fast=1", parsed.third)

        val (headers, len) = LocalBridgeHttpParser.parseHeadersAndContentLength(
            listOf("Authorization: Bearer tok123", "Content-Length: 42")
        )
        assertEquals("Bearer tok123", headers["authorization"])
        assertEquals(42, len)

        val (_, cappedLen) = LocalBridgeHttpParser.parseHeadersAndContentLength(
            listOf("Content-Length: 999999999")
        )
        assertEquals(LocalBridgeHttpParser.MAX_BODY_BYTES, cappedLen)

        val rawResp = String(LocalBridgeHttpParser.buildHttpResponse(200, "OK", """{"ok":true}"""))
        assertTrue(rawResp.startsWith("HTTP/1.1 200 OK\r\n"))
        assertTrue(rawResp.contains("\r\n\r\n{\"ok\":true}"))
    }

    @Test
    fun accessibilityTreeMapperCreatesCompactRefsAndSkipsInvisibleNodes() {
        val nodes = listOf(
            MappedUiNode(
                text = "Turn On Flashlight",
                contentDesc = "",
                resourceId = "uz.geminibots.companion:id/btn_torch",
                className = "android.widget.Button",
                clickable = true,
                editable = false,
                scrollable = false,
                checked = false,
                enabled = true,
                left = 100,
                top = 200,
                right = 500,
                bottom = 320,
            ),
            MappedUiNode(
                text = "Hidden",
                contentDesc = "",
                resourceId = "",
                className = "android.view.View",
                clickable = true,
                editable = false,
                scrollable = false,
                checked = false,
                enabled = false,
                left = 0,
                top = 0,
                right = 100,
                bottom = 100,
            ),
            MappedUiNode(
                text = "",
                contentDesc = "Phone search box",
                resourceId = "com.android:id/search_src_text",
                className = "android.widget.EditText",
                clickable = true,
                editable = true,
                scrollable = false,
                checked = false,
                enabled = true,
                left = 40,
                top = 80,
                right = 1040,
                bottom = 180,
            ),
        )

        val refs = AccessibilityTreeMapper.toCompactRefs(nodes, 40)
        assertEquals(2, refs.length())
        val first = refs.getJSONObject(0)
        assertEquals("@p1", first.getString("ref_id"))
        assertEquals("btn_torch", first.getString("resource_id"))
        assertEquals("Button", first.getString("class_name"))
        assertEquals(300, first.getInt("cx"))
        assertEquals(260, first.getInt("cy"))
        val second = refs.getJSONObject(1)
        assertEquals("@p2", second.getString("ref_id"))
        assertTrue(second.getBoolean("editable"))
    }

    @Test
    fun phoneProtocolHelpersAndCloudRouterValidateCleanly() {
        assertEquals("+998901234567", PhoneProtocolHelpers.sanitizePhoneNumber("+998 (90) 123-45-67"))
        assertEquals("100", PhoneProtocolHelpers.sanitizePhoneNumber("*100#abc").replace("*", "").replace("#", ""))
        assertEquals("*100#", PhoneProtocolHelpers.sanitizePhoneNumber("*100#;rm"))
        assertEquals(100, PhoneProtocolHelpers.clampVolumePercent(145))
        assertEquals(0, PhoneProtocolHelpers.clampVolumePercent(-5))
        assertEquals(8, PhoneProtocolHelpers.computeStreamVolumeIndex(50, 16))
        assertEquals(85, PhoneProtocolHelpers.computeBatteryPct(85, 100))
        assertNull(PhoneProtocolHelpers.computeBatteryPct(-1, 100))
        assertTrue(PhoneProtocolHelpers.isSafeWebUrl("https://gemini-bots-api.onrender.com"))
        assertFalse(PhoneProtocolHelpers.isSafeWebUrl("javascript:alert(1)"))
        assertEquals("https://gemini-bots-api.onrender.com", BridgeTokenStore.sanitizeCloudUrl("http://insecure.example.com"))

        assertTrue(CloudMeshCommandRouter.supportsOperation("device_control"))
        assertTrue(CloudMeshCommandRouter.supportsOperation("sms_send"))
        assertFalse(CloudMeshCommandRouter.supportsOperation("drop_database"))

        val reg = CloudMeshCommandRouter.buildRegisterPayload(
            deviceId = "android_abc123",
            model = "Pixel 8",
            androidVersion = "14",
            telemetry = JSONObject().put("battery_pct", 78).put("local_ip", "192.168.1.55"),
        )
        assertEquals("android", reg.getString("device_type"))
        assertEquals("192.168.1.55", reg.getString("local_ip"))
        assertEquals(43219, reg.getInt("lan_port"))
    }

    @Test
    fun qrPairingCodecParsesAndRoundTripsMatrixAndAgentToolSchema() {
        val sampleUri = "gminis://pair?v=1&ips=192.168.1.25%2C10.0.0.5&port=43220&otk=gmotk_abc123def456&pc_id=dev_pc_001&pc_name=Kai-PC&cloud=https%3A%2F%2Fgemini-bots-api.onrender.com"
        val parsed = QrPairingCodec.parseDesktopQrUri(sampleUri)
        assertNotNull(parsed)
        assertEquals(listOf("192.168.1.25", "10.0.0.5"), parsed!!.ips)
        assertEquals(43220, parsed.lanPort)
        assertEquals("gmotk_abc123def456", parsed.otk)
        assertEquals("dev_pc_001", parsed.pcId)
        assertEquals("Kai-PC", parsed.pcName)
        assertEquals("https://gemini-bots-api.onrender.com", parsed.cloudUrl)

        // Encode QR matrix via ZXing -> convert to grayscale Y-plane -> decode via ZXing PlanarYUV
        val size = 192
        val (dim, matrix) = QrPairingCodec.encodeQrMatrix(sampleUri, size)
        val yPlane = ByteArray(dim * dim) { idx -> if (matrix[idx]) 16 else 240.toByte() }
        val decoded = QrPairingCodec.decodeLuminance(yPlane, dim, dim)
        assertEquals(sampleUri, decoded)

        assertNull(QrPairingCodec.parseDesktopQrUri("https://example.com/not-gminis"))

        // Verify all 14 Phone + PC Skydive agent tools exist in schema
        val schema = AndroidAgentToolSchema.buildToolsJsonArray()
        assertEquals(14, schema.length())
        val names = (0 until schema.length()).map {
            schema.getJSONObject(it).getJSONObject("function").getString("name")
        }
        assertTrue(names.contains("phone_screen"))
        assertTrue(names.contains("phone_call"))
        assertTrue(names.contains("phone_sms_send"))
        assertTrue(names.contains("pc_status"))
        assertTrue(names.contains("pc_live_screen"))
        assertTrue(names.contains("pc_skydive_run"))
    }
}
