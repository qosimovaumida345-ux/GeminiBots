package uz.geminibots.companion

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets

class AndroidRuntimeFixesTest {
    @Test
    fun sseEventNamesMatchDesktopFrontendContract() {
        assertEquals("token_delta", AndroidLocalRuntimeHelpers.mapAgentEventKind("token_delta"))
        assertEquals("tool_started", AndroidLocalRuntimeHelpers.mapAgentEventKind("tool_started"))
        assertEquals("tool_completed", AndroidLocalRuntimeHelpers.mapAgentEventKind("tool_finished"))
        assertEquals("turn_thinking", AndroidLocalRuntimeHelpers.mapAgentEventKind("turn_started"))
        assertEquals("run_completed", AndroidLocalRuntimeHelpers.mapAgentEventKind("turn_completed"))
        assertEquals("run_failed", AndroidLocalRuntimeHelpers.mapAgentEventKind("turn_error"))
        assertEquals("custom_event", AndroidLocalRuntimeHelpers.mapAgentEventKind("custom_event"))
    }

    @Test
    fun computerOverlaySseStaysOpenAndEmitsKeepaliveHeartbeats() {
        val out = ByteArrayOutputStream()
        var ticks = 0
        var active = true
        val initial = AndroidLocalRuntimeHelpers.offlineFallbackJson("/api/computer/overlay-state")

        AndroidLocalRuntimeHelpers.streamComputerOverlaySse(
            output = out,
            initialPayload = initial,
            isRunning = { active },
            awaitNextHeartbeat = {
                ticks += 1
                if (ticks >= 3) {
                    active = false
                    false
                } else {
                    true
                }
            },
        )

        val raw = out.toString(StandardCharsets.UTF_8.name())
        assertTrue(raw.startsWith("HTTP/1.1 200 OK\r\n"))
        assertTrue(raw.contains("Content-Type: text/event-stream; charset=utf-8\r\n"))
        assertTrue(raw.contains("Connection: keep-alive\r\n"))
        assertFalse(raw.contains("Connection: close\r\n"))
        assertTrue(raw.contains("event: overlay\n"))
        val keepaliveCount = Regex(": keepalive\n\n").findAll(raw).count()
        assertEquals(2, keepaliveCount)
        assertTrue(raw.endsWith("0\r\n\r\n"))
    }

    @Test
    fun steeringQueueValidatesCapsAndDrainsInOrder() {
        val reg = AndroidRunControlRegistry { "2026-12-20T00:00:00Z" }
        val sess = AndroidRunControlRegistry.RunSession("run_1", "conv_1", "direct_model", "gemini_studio", "gemini-4-kripton")
        reg.registerSession(sess)

        val blankRes = reg.pushSteeringNote("run_1", "   ")
        assertEquals(400, blankRes.first)
        assertFalse(blankRes.third.getBoolean("ok"))

        val missingRes = reg.pushSteeringNote("run_missing", "switch to Uzbek")
        assertEquals(409, missingRes.first)
        assertFalse(missingRes.third.getBoolean("ok"))

        val first = reg.pushSteeringNote("run_1", "focus on battery")
        assertEquals(200, first.first)
        assertTrue(first.third.getBoolean("ok"))
        assertTrue(first.third.getBoolean("queued"))
        assertEquals(1, first.third.getInt("steering_count"))

        val second = reg.pushSteeringNote("run_1", "keep reply short")
        assertEquals(200, second.first)
        assertEquals(2, second.third.getInt("steering_count"))

        assertEquals(2, sess.events.size)
        val evJson = JSONObject(sess.events.last().jsonLine)
        assertEquals("run_steered", evJson.getString("kind"))

        val drained = reg.drainSteeringNotes("run_1")
        assertEquals(listOf("focus on battery", "keep reply short"), drained)
        assertTrue(reg.drainSteeringNotes("run_1").isEmpty())

        val prompt = AndroidLocalRuntimeHelpers.buildSteerContinuationPrompt(drained)
        assertTrue(prompt.contains("<live_operator_steering>"))
        assertTrue(prompt.contains("- focus on battery"))
        assertTrue(prompt.contains("- keep reply short"))

        // Verify queue cap keeps latest MAX_STEERING_NOTES entries
        for (i in 1..25) {
            assertEquals(200, reg.pushSteeringNote("run_1", "note-$i").first)
        }
        val capped = reg.drainSteeringNotes("run_1")
        assertEquals(AndroidLocalRuntimeHelpers.MAX_STEERING_NOTES, capped.size)
        assertEquals("note-6", capped.first())
        assertEquals("note-25", capped.last())

        // Completed run refuses steering
        sess.done.set(true)
        assertEquals(409, reg.pushSteeringNote("run_1", "too late").first)
    }

    @Test
    fun queuePolicyAndChoiceLifecycleBehaveHonestly() {
        val reg = AndroidRunControlRegistry { "2026-12-20T00:00:00Z" }
        val s1 = AndroidRunControlRegistry.RunSession("run_a", "conv_a", "direct_model", "gemini_studio", "gemini-4-kripton")
        val s2 = AndroidRunControlRegistry.RunSession("run_b", "conv_b", "direct_model", "gemini_studio", "gemini-4-kripton")
        val pos1 = reg.enqueueRun(
            AndroidRunControlRegistry.QueuedRunRecord("run_a", "conv_a", "direct_model", "gemini_studio", "gemini-4-kripton", "task A", JSONObject(), "auto", "2026-12-20T00:00:00Z"),
            s1,
        )
        val pos2 = reg.enqueueRun(
            AndroidRunControlRegistry.QueuedRunRecord("run_b", "conv_b", "direct_model", "gemini_studio", "gemini-4-kripton", "task B", JSONObject(), "auto", "2026-12-20T00:00:01Z"),
            s2,
        )
        assertEquals(1, pos1)
        assertEquals(2, pos2)
        assertEquals(2, reg.listQueuedRuns().length())
        assertEquals(1, reg.listQueuedRuns("conv_b").length())

        // Steering works on a queued run too
        assertEquals(200, reg.pushSteeringNote("run_a", "start with summary").first)

        // Cancel removes from queue and marks session done
        assertTrue(reg.cancelQueuedRun("run_a"))
        assertTrue(s1.done.get())
        assertFalse(reg.cancelQueuedRun("run_a"))
        val popped = reg.popNextQueuedRun()
        assertNotNull(popped)
        assertEquals("run_b", popped!!.runId)

        // Policy validation & event emission
        assertEquals(404, reg.updateRunPolicy("run_missing", "plan_only", null).first)
        assertEquals(400, reg.updateRunPolicy("run_b", "invalid_mode", null).first)
        assertEquals(400, reg.updateRunPolicy("run_b", null, "invalid_profile").first)
        val polOk = reg.updateRunPolicy("run_b", "plan_only", "ask_every_time")
        assertEquals(200, polOk.first)
        assertEquals("plan_only", polOk.third.getString("execution_mode"))
        assertEquals("ask_every_time", polOk.third.getString("permission_profile"))
        assertEquals("policy_updated", JSONObject(s2.events.last().jsonLine).getString("kind"))

        // Choice requires an actual pending choice
        assertEquals(400, reg.submitChoice("run_b", JSONObject()).first)
        assertEquals(404, reg.submitChoice("run_b", JSONObject().put("choice_id", "ch_1")).first)
        assertTrue(reg.registerPendingChoice("run_b", "ch_1"))
        val choiceOk = reg.submitChoice(
            "run_b",
            JSONObject()
                .put("choice_id", "ch_1")
                .put("selected_ids", JSONArray().put("opt_a"))
                .put("custom_text", "proceed"),
        )
        assertEquals(200, choiceOk.first)
        assertTrue(choiceOk.third.getBoolean("ok"))
        assertEquals("user_choice_resolved", JSONObject(s2.events.last().jsonLine).getString("kind"))
        // Resubmitting resolved choice returns 404
        assertEquals(404, reg.submitChoice("run_b", JSONObject().put("choice_id", "ch_1")).first)
    }

    @Test
    fun voiceTranscribeHelpersFormatSuccessAndNeverFakeOfflineOk() {
        val (badReq, badErr) = AndroidLocalRuntimeHelpers.buildVoiceTranscribeRequestPayload(JSONObject().put("format", "wav"))
        assertNull(badReq)
        assertNotNull(badErr)
        assertFalse(badErr!!.getBoolean("ok"))
        assertEquals("invalid_audio", badErr.getString("code"))

        val (goodReq, goodErr) = AndroidLocalRuntimeHelpers.buildVoiceTranscribeRequestPayload(
            JSONObject()
                .put("audio_base64", "UklGRg==")
                .put("format", "webm")
                .put("hint_lang", "uz"),
        )
        assertNull(goodErr)
        assertNotNull(goodReq)
        assertEquals("UklGRg==", goodReq!!.getString("audio_base64"))
        assertEquals("webm", goodReq.getString("format"))
        assertEquals("uz", goodReq.getString("hint_lang"))

        val uncfg = AndroidLocalRuntimeHelpers.buildVoiceTranscribeUnconfiguredError()
        assertFalse(uncfg.getBoolean("ok"))
        assertTrue(uncfg.getBoolean("offline"))
        assertEquals("stt_unconfigured", uncfg.getString("code"))

        val okResp = AndroidLocalRuntimeHelpers.formatVoiceTranscribeSuccess(
            JSONObject()
                .put("text", "Salom dunyo")
                .put("model_used", "@cf/openai/whisper-large-v3-turbo")
                .put("provider", "cloudflare-whisper"),
        )
        assertNotNull(okResp)
        assertTrue(okResp!!.getBoolean("ok"))
        assertEquals("Salom dunyo", okResp.getString("text"))
        assertEquals("Salom dunyo", okResp.getJSONObject("transcript").getString("text"))
        assertEquals("cloudflare-whisper", okResp.getString("upstream"))

        assertNull(AndroidLocalRuntimeHelpers.formatVoiceTranscribeSuccess(JSONObject().put("text", "   ")))
    }

    @Test
    fun nativeEventPayloadAndStatusPushThrottleEmitOnChangeOr30sHeartbeat() {
        val ev = NativeEventHelper.buildNativeEventObject(
            "voice_transcript",
            JSONObject().put("text", "hello").put("isFinal", true),
        )
        assertEquals("voice_transcript", ev.getString("type"))
        assertEquals("hello", ev.getString("text"))
        assertTrue(ev.getBoolean("isFinal"))

        val partial = NativeEventHelper.buildNativeEventObject(
            "voice_transcript",
            JSONObject().put("text", "hel").put("isFinal", false),
        )
        assertEquals("voice_transcript", partial.getString("type"))
        assertFalse(partial.getBoolean("isFinal"))

        val throttle = StatusPushThrottle(heartbeatIntervalMs = 30_000L)
        val t1 = JSONObject().put("battery_pct", 80).put("charging", false).put("torch_on", false)
        val t1Same = JSONObject().put("torch_on", false).put("battery_pct", 80).put("charging", false)
        val t2 = JSONObject().put("battery_pct", 79).put("charging", false).put("torch_on", false)

        assertTrue(throttle.shouldEmit(t1, 1_000L))
        assertFalse(throttle.shouldEmit(t1Same, 7_000L))
        assertFalse(throttle.shouldEmit(t1Same, 25_000L))
        assertTrue(throttle.shouldEmit(t1Same, 31_000L))
        assertFalse(throttle.shouldEmit(t1Same, 37_000L))
        assertTrue(throttle.shouldEmit(t2, 38_000L))
        assertFalse(throttle.shouldEmit(t2, 44_000L))
    }
}
