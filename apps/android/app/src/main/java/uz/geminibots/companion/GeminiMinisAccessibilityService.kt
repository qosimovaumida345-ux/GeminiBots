package uz.geminibots.companion

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.annotation.RequiresApi
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class MappedUiNode(
    val text: String,
    val contentDesc: String,
    val resourceId: String,
    val className: String,
    val clickable: Boolean,
    val editable: Boolean,
    val scrollable: Boolean,
    val checked: Boolean,
    val enabled: Boolean,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
)

object AccessibilityTreeMapper {
    const val MAX_BFS_NODES = 160
    const val MAX_REFS = 80

    fun toCompactRefs(nodes: List<MappedUiNode>, maxRefs: Int = MAX_REFS): JSONArray {
        val arr = JSONArray()
        var idx = 1
        val cap = maxRefs.coerceIn(1, MAX_BFS_NODES)
        for (n in nodes) {
            if (!n.enabled) continue
            if (n.right <= n.left || n.bottom <= n.top) continue
            val hasLabel = n.text.isNotBlank() || n.contentDesc.isNotBlank()
            if (!(n.clickable || n.editable || n.scrollable || hasLabel)) continue
            val shortRes = n.resourceId.substringAfterLast('/')
            val shortCls = n.className.substringAfterLast('.')
            val cx = (n.left + n.right) / 2
            val cy = (n.top + n.bottom) / 2
            val bounds = JSONArray()
                .put(n.left)
                .put(n.top)
                .put(n.right)
                .put(n.bottom)
            arr.put(
                JSONObject()
                    .put("ref_id", "@p$idx")
                    .put("text", n.text.take(120))
                    .put("content_desc", n.contentDesc.take(120))
                    .put("resource_id", shortRes)
                    .put("class_name", shortCls)
                    .put("clickable", n.clickable)
                    .put("editable", n.editable)
                    .put("scrollable", n.scrollable)
                    .put("checked", n.checked)
                    .put("bounds", bounds)
                    .put("cx", cx)
                    .put("cy", cy)
            )
            idx += 1
            if (arr.length() >= cap) break
        }
        return arr
    }
}

class GeminiMinisAccessibilityService : AccessibilityService() {
    @Volatile
    var currentPackageName: String = ""
        private set

    @Volatile
    private var lastRefCenters: Map<String, Pair<Int, Int>> = emptyMap()

    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }
    private val lastScreenshotMs = AtomicLong(0L)

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        emergencyStopped.set(false)
    }

    override fun onDestroy() {
        if (instance === this) {
            instance = null
        }
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val pkg = event?.packageName?.toString()?.trim()
        if (!pkg.isNullOrEmpty() && pkg != packageName) {
            currentPackageName = pkg
        }
    }

    override fun onInterrupt() {
        // Ignored cleanly
    }

    fun dumpUiTree(maxRefs: Int = AccessibilityTreeMapper.MAX_REFS): JSONArray {
        val root = rootInActiveWindow ?: return JSONArray()
        val collected = ArrayList<MappedUiNode>(AccessibilityTreeMapper.MAX_BFS_NODES)
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.addLast(root)
        var visited = 0
        try {
            while (queue.isNotEmpty() && visited < AccessibilityTreeMapper.MAX_BFS_NODES) {
                val node = queue.removeFirst()
                visited += 1
                try {
                    val rect = Rect()
                    node.getBoundsInScreen(rect)
                    val cls = node.className?.toString().orEmpty()
                    val isEditable = node.isEditable ||
                        cls.contains("EditText", ignoreCase = true) ||
                        cls.contains("AutoComplete", ignoreCase = true)
                    collected.add(
                        MappedUiNode(
                            text = node.text?.toString()?.trim().orEmpty(),
                            contentDesc = node.contentDescription?.toString()?.trim().orEmpty(),
                            resourceId = node.viewIdResourceName.orEmpty(),
                            className = cls,
                            clickable = node.isClickable,
                            editable = isEditable,
                            scrollable = node.isScrollable,
                            checked = node.isChecked,
                            enabled = node.isEnabled && node.isVisibleToUser,
                            left = rect.left,
                            top = rect.top,
                            right = rect.right,
                            bottom = rect.bottom,
                        )
                    )
                    val childCount = node.childCount
                    for (i in 0 until childCount) {
                        val child = node.getChild(i)
                        if (child != null) {
                            queue.addLast(child)
                        }
                    }
                } finally {
                    if (node !== root) {
                        @Suppress("DEPRECATION")
                        node.recycle()
                    }
                }
            }
        } finally {
            while (queue.isNotEmpty()) {
                val rem = queue.removeFirst()
                if (rem !== root) {
                    @Suppress("DEPRECATION")
                    rem.recycle()
                }
            }
            @Suppress("DEPRECATION")
            root.recycle()
        }

        val refs = AccessibilityTreeMapper.toCompactRefs(collected, maxRefs)
        val nextMap = HashMap<String, Pair<Int, Int>>(refs.length())
        for (i in 0 until refs.length()) {
            val item = refs.optJSONObject(i) ?: continue
            val rid = item.optString("ref_id", "")
            if (rid.isNotEmpty()) {
                nextMap[rid] = item.optInt("cx", 0) to item.optInt("cy", 0)
            }
        }
        lastRefCenters = nextMap
        return refs
    }

    fun resolveRefCenter(refId: String): Pair<Int, Int>? {
        val clean = refId.trim()
        lastRefCenters[clean]?.let { return it }
        dumpUiTree()
        return lastRefCenters[clean]
    }

    fun captureScreenWithRefs(): JSONObject {
        if (emergencyStopped.get()) {
            return JSONObject().put("ok", false).put("error", "Phone automation is paused by Emergency Stop")
        }
        val refs = dumpUiTree()
        val result = JSONObject()
            .put("ok", true)
            .put("transport", "companion_accessibility")
            .put("foreground_app", currentPackageName)
            .put("ui_refs", refs)

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            result.put("screenshot_note", "Screen capture via Accessibility requires Android 11+ (API 30); UI refs provided.")
            return result
        }

        val now = System.currentTimeMillis()
        val prev = lastScreenshotMs.get()
        val delta = now - prev
        if (delta in 0 until SCREENSHOT_MIN_INTERVAL_MS) {
            try {
                Thread.sleep(SCREENSHOT_MIN_INTERVAL_MS - delta)
            } catch (_: InterruptedException) {
            }
        }

        val cap = captureScreenshotApi30()
        lastScreenshotMs.set(System.currentTimeMillis())
        if (cap.has("screenshot_data_url")) {
            result.put("screenshot_data_url", cap.getString("screenshot_data_url"))
            result.put("width", cap.optInt("width"))
            result.put("height", cap.optInt("height"))
        } else {
            if (cap.optBoolean("secure_screen", false)) {
                result.put("secure_screen", true)
            }
            if (cap.has("error")) {
                result.put("screenshot_warning", cap.getString("error"))
            }
        }
        return result
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun captureScreenshotApi30(): JSONObject {
        val out = JSONObject()
        val latch = CountDownLatch(1)
        try {
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                mainExecutor,
                object : TakeScreenshotCallback {
                    override fun onSuccess(screenshot: ScreenshotResult) {
                        var hwBitmap: Bitmap? = null
                        var softBitmap: Bitmap? = null
                        var scaled: Bitmap? = null
                        try {
                            val buffer = screenshot.hardwareBuffer
                            val colorSpace = screenshot.colorSpace
                            hwBitmap = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
                            buffer.close()
                            if (hwBitmap != null) {
                                softBitmap = hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
                                val src = softBitmap ?: hwBitmap
                                val maxWidth = 1080
                                val target = if (src.width > maxWidth) {
                                    val targetH = ((src.height.toDouble() / src.width.toDouble()) * maxWidth).toInt().coerceAtLeast(1)
                                    scaled = Bitmap.createScaledBitmap(src, maxWidth, targetH, true)
                                    scaled
                                } else {
                                    src
                                }
                                val baos = ByteArrayOutputStream()
                                target.compress(Bitmap.CompressFormat.JPEG, 82, baos)
                                val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                                out.put("screenshot_data_url", "data:image/jpeg;base64,$b64")
                                out.put("width", src.width)
                                out.put("height", src.height)
                            } else {
                                out.put("error", "Screenshot hardwareBuffer returned null")
                            }
                        } catch (t: Throwable) {
                            out.put("error", t.message ?: "Screenshot decode error")
                        } finally {
                            try {
                                scaled?.recycle()
                            } catch (_: Throwable) {
                            }
                            try {
                                if (softBitmap !== hwBitmap) softBitmap?.recycle()
                            } catch (_: Throwable) {
                            }
                            try {
                                hwBitmap?.recycle()
                            } catch (_: Throwable) {
                            }
                            latch.countDown()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        if (errorCode == 5) {
                            out.put("secure_screen", true)
                            out.put("error", "Protected app window (FLAG_SECURE) blocked screenshot capture")
                        } else {
                            out.put("error", "takeScreenshot failed (code=$errorCode)")
                        }
                        latch.countDown()
                    }
                }
            )
            if (!latch.await(4, TimeUnit.SECONDS)) {
                out.put("error", "takeScreenshot timed out")
            }
        } catch (t: Throwable) {
            out.put("error", t.message ?: "takeScreenshot exception")
        }
        return out
    }

    fun performUiAction(args: JSONObject, controller: PhoneController): JSONObject {
        if (emergencyStopped.get()) {
            return JSONObject().put("ok", false).put("error", "Phone automation is paused by Emergency Stop")
        }
        val kind = args.optString("action", "tap").trim().lowercase()
        return when (kind) {
            "tap", "click", "long_press" -> {
                var x = args.optInt("x", -1)
                var y = args.optInt("y", -1)
                val refId = args.optString("ref_id", "").trim()
                if (refId.isNotEmpty()) {
                    val center = resolveRefCenter(refId)
                        ?: return JSONObject().put("ok", false).put("error", "UI element '$refId' not found on current phone screen")
                    x = center.first
                    y = center.second
                }
                if (x < 0 || y < 0) {
                    return JSONObject().put("ok", false).put("error", "Provide either ref_id or valid x/y coordinates")
                }
                val duration = if (kind == "long_press") 750L else 60L
                val ok = dispatchStroke(x.toFloat(), y.toFloat(), x.toFloat(), y.toFloat(), duration)
                JSONObject().put("ok", ok).put("action", kind).put("x", x).put("y", y)
            }
            "swipe" -> {
                val x1 = args.optInt("x1", 540).toFloat()
                val y1 = args.optInt("y1", 1500).toFloat()
                val x2 = args.optInt("x2", 540).toFloat()
                val y2 = args.optInt("y2", 500).toFloat()
                val dur = args.optLong("duration_ms", 320L).coerceIn(80L, 2500L)
                val ok = dispatchStroke(x1, y1, x2, y2, dur)
                JSONObject().put("ok", ok).put("action", "swipe")
            }
            "scroll_down" -> {
                val dm = resources.displayMetrics
                val cx = (dm.widthPixels / 2f).coerceAtLeast(100f)
                val ok = dispatchStroke(cx, dm.heightPixels * 0.72f, cx, dm.heightPixels * 0.28f, 320L)
                JSONObject().put("ok", ok).put("action", "scroll_down")
            }
            "scroll_up" -> {
                val dm = resources.displayMetrics
                val cx = (dm.widthPixels / 2f).coerceAtLeast(100f)
                val ok = dispatchStroke(cx, dm.heightPixels * 0.28f, cx, dm.heightPixels * 0.72f, 320L)
                JSONObject().put("ok", ok).put("action", "scroll_up")
            }
            "type", "type_text", "set_text" -> {
                val text = args.optString("text", "")
                val refId = args.optString("ref_id", "").trim()
                if (refId.isNotEmpty()) {
                    resolveRefCenter(refId)?.let { (cx, cy) ->
                        dispatchStroke(cx.toFloat(), cy.toFloat(), cx.toFloat(), cy.toFloat(), 55L)
                        try {
                            Thread.sleep(160)
                        } catch (_: InterruptedException) {
                        }
                    }
                }
                val typed = setTextOnFocusedNode(text)
                JSONObject().put("ok", typed).put("action", "type").put("length", text.length)
            }
            "back" -> JSONObject().put("ok", performGlobalAction(GLOBAL_ACTION_BACK)).put("action", "back")
            "home" -> JSONObject().put("ok", performGlobalAction(GLOBAL_ACTION_HOME)).put("action", "home")
            "recents" -> JSONObject().put("ok", performGlobalAction(GLOBAL_ACTION_RECENTS)).put("action", "recents")
            "notifications" -> JSONObject().put("ok", performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)).put("action", "notifications")
            "open_app" -> {
                val app = args.optString("package", "").ifBlank { args.optString("app", "") }
                controller.openApp(app)
            }
            "open_url" -> controller.openUrl(args.optString("url", ""))
            else -> JSONObject().put("ok", false).put("error", "Unknown phone action '$kind'")
        }
    }

    private fun dispatchStroke(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
        val path = Path().apply {
            moveTo(x1, y1)
            if (x2 != x1 || y2 != y1) {
                lineTo(x2, y2)
            }
        }
        val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceAtLeast(40L))
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val latch = CountDownLatch(1)
        val completed = AtomicBoolean(false)
        val dispatched = dispatchGesture(
            gesture,
            object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    completed.set(true)
                    latch.countDown()
                }

                override fun onCancelled(gestureDescription: GestureDescription?) {
                    completed.set(false)
                    latch.countDown()
                }
            },
            mainHandler
        )
        if (!dispatched) return false
        latch.await(4, TimeUnit.SECONDS)
        return completed.get()
    }

    private fun findEditableNode(root: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (root == null) return null
        root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.let { return it }
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.addLast(root)
        var scanned = 0
        while (queue.isNotEmpty() && scanned < AccessibilityTreeMapper.MAX_BFS_NODES) {
            val node = queue.removeFirst()
            scanned += 1
            val cls = node.className?.toString().orEmpty()
            if ((node.isEditable || cls.contains("EditText", ignoreCase = true)) && node.isVisibleToUser) {
                while (queue.isNotEmpty()) {
                    val rem = queue.removeFirst()
                    if (rem !== root) {
                        @Suppress("DEPRECATION")
                        rem.recycle()
                    }
                }
                return node
            }
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.addLast(it) }
            }
            if (node !== root) {
                @Suppress("DEPRECATION")
                node.recycle()
            }
        }
        return null
    }

    private fun setTextOnFocusedNode(text: String): Boolean {
        val root = rootInActiveWindow ?: return false
        val target = findEditableNode(root)
        return try {
            if (target != null) {
                val bundle = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
                }
                if (target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, bundle)) {
                    return true
                }
                // Fallback via clipboard paste
                val latch = CountDownLatch(1)
                var pasted = false
                mainHandler.post {
                    try {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText("Gemini Minis", text))
                        pasted = target.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                    } catch (_: Throwable) {
                    } finally {
                        latch.countDown()
                    }
                }
                latch.await(2, TimeUnit.SECONDS)
                pasted
            } else {
                false
            }
        } finally {
            try {
                if (target != null && target !== root) {
                    @Suppress("DEPRECATION")
                    target.recycle()
                }
                @Suppress("DEPRECATION")
                root.recycle()
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        const val SCREENSHOT_MIN_INTERVAL_MS = 350L

        @Volatile
        var instance: GeminiMinisAccessibilityService? = null

        val emergencyStopped = AtomicBoolean(false)

        fun isEnabled(): Boolean = instance != null

        fun triggerEmergencyStop() {
            emergencyStopped.set(true)
        }

        fun clearEmergencyStop() {
            emergencyStopped.set(false)
        }
    }
}
