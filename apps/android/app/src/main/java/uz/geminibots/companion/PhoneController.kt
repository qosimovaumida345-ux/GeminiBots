package uz.geminibots.companion

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.provider.Settings
import android.provider.Telephony
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

object PhoneProtocolHelpers {
    fun sanitizePhoneNumber(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val trimmed = raw.trim()
        val sb = StringBuilder()
        for ((idx, ch) in trimmed.withIndex()) {
            when {
                ch == '+' && idx == 0 -> sb.append(ch)
                ch.isDigit() || ch == '*' || ch == '#' -> sb.append(ch)
                ch == ' ' || ch == '-' || ch == '(' || ch == ')' -> Unit
            }
        }
        return sb.toString()
    }

    fun clampVolumePercent(percent: Int): Int = percent.coerceIn(0, 100)

    fun computeStreamVolumeIndex(percent: Int, maxIndex: Int): Int {
        if (maxIndex <= 0) return 0
        val clamped = clampVolumePercent(percent)
        return ((clamped / 100.0) * maxIndex).toInt().coerceIn(0, maxIndex)
    }

    fun isSafeWebUrl(raw: String?): Boolean {
        val clean = raw?.trim().orEmpty()
        return clean.startsWith("https://", ignoreCase = true) ||
            clean.startsWith("http://", ignoreCase = true)
    }

    fun computeBatteryPct(level: Int, scale: Int): Int? {
        if (level < 0 || scale <= 0) return null
        return ((level * 100.0) / scale).toInt().coerceIn(0, 100)
    }
}

class PhoneController(context: Context, private val tokenStore: BridgeTokenStore) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val cameraManager = appContext.getSystemService(Context.CAMERA_SERVICE) as? CameraManager

    @Volatile
    var torchOn: Boolean = false
        private set

    private val torchCallback = object : CameraManager.TorchCallback() {
        override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
            if (cameraId == backFlashCameraId) {
                torchOn = enabled
            }
        }
    }

    private val backFlashCameraId: String? by lazy {
        findBackFlashCameraId()
    }

    init {
        try {
            cameraManager?.registerTorchCallback(torchCallback, mainHandler)
        } catch (_: Throwable) {
        }
    }

    fun shutdown() {
        try {
            cameraManager?.unregisterTorchCallback(torchCallback)
        } catch (_: Throwable) {
        }
    }

    private fun findBackFlashCameraId(): String? {
        val cm = cameraManager ?: return null
        return try {
            val ids = cm.cameraIdList
            var anyFlash: String? = null
            for (id in ids) {
                val chars = cm.getCameraCharacteristics(id)
                val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                if (!hasFlash) continue
                if (anyFlash == null) anyFlash = id
                val facing = chars.get(CameraCharacteristics.LENS_FACING)
                if (facing == CameraCharacteristics.LENS_FACING_BACK) {
                    return id
                }
            }
            anyFlash
        } catch (_: Throwable) {
            null
        }
    }

    fun setTorch(enabled: Boolean): JSONObject {
        val cm = cameraManager
            ?: return JSONObject().put("ok", false).put("error", "CameraManager unavailable on device")
        val camId = backFlashCameraId
            ?: return JSONObject().put("ok", false).put("error", "No camera flashlight hardware found")
        return try {
            cm.setTorchMode(camId, enabled)
            torchOn = enabled
            JSONObject()
                .put("ok", true)
                .put("torch_on", torchOn)
                .put("camera_id", camId)
        } catch (t: Throwable) {
            JSONObject()
                .put("ok", false)
                .put("error", "Flashlight control failed: ${t.message ?: t.javaClass.simpleName}")
        }
    }

    fun readBatteryInfo(): JSONObject {
        val intent = appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val tempTenths = intent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, -1) ?: -1
        val pct = PhoneProtocolHelpers.computeBatteryPct(level, scale)
        val charging = plugged > 0 || status == BatteryManager.BATTERY_STATUS_CHARGING
        val res = JSONObject()
            .put("charging", charging)
            .put("plugged", plugged)
        if (pct != null) res.put("battery_pct", pct)
        if (tempTenths > 0) res.put("temperature_c", tempTenths / 10.0)
        return res
    }

    fun getLocalWifiIp(): String? {
        return try {
            for (iface in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in Collections.list(iface.inetAddresses)) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val host = addr.hostAddress ?: continue
                        if (host.startsWith("192.168.") || host.startsWith("10.") || host.startsWith("172.")) {
                            return host
                        }
                    }
                }
            }
            null
        } catch (_: Throwable) {
            null
        }
    }

    fun hasPermission(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED
    }

    fun getTelemetryJson(): JSONObject {
        val batt = readBatteryInfo()
        val obj = JSONObject()
            .put("ok", true)
            .put("app_version", BuildConfig.VERSION_NAME)
            .put("model", Build.MODEL ?: "Android")
            .put("manufacturer", Build.MANUFACTURER ?: "")
            .put("android_version", Build.VERSION.RELEASE ?: "")
            .put("charging", batt.optBoolean("charging", false))
            .put("torch_on", torchOn)
            .put("accessibility_enabled", GeminiMinisAccessibilityService.isEnabled())
            .put("notifications_enabled", CompanionNotificationListener.isConnected())
            .put("cloud_device_id", tokenStore.getOrCreateCloudDeviceId())
            .put("foreground_app", GeminiMinisAccessibilityService.instance?.currentPackageName ?: "")
        if (batt.has("battery_pct")) {
            obj.put("battery_pct", batt.getInt("battery_pct"))
        }
        if (batt.has("temperature_c")) {
            obj.put("temperature_c", batt.getDouble("temperature_c"))
        }
        getLocalWifiIp()?.let { obj.put("local_ip", it) }
        return obj
    }

    fun searchContacts(query: String, limit: Int = 20): JSONObject {
        if (!hasPermission(Manifest.permission.READ_CONTACTS)) {
            return JSONObject()
                .put("ok", false)
                .put("error", "READ_CONTACTS permission not granted on phone")
                .put("permission_needed", Manifest.permission.READ_CONTACTS)
        }
        val cap = limit.coerceIn(1, 50)
        val cleanQuery = query.trim().lowercase()
        val contacts = JSONArray()
        val seen = HashSet<String>()
        val projection = arrayOf(
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER,
        )
        try {
            appContext.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                projection,
                null,
                null,
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC",
            )?.use { cursor ->
                val nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
                val numIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
                while (cursor.moveToNext() && contacts.length() < cap) {
                    val name = if (nameIdx >= 0) cursor.getString(nameIdx).orEmpty() else ""
                    val num = if (numIdx >= 0) cursor.getString(numIdx).orEmpty() else ""
                    if (cleanQuery.isNotEmpty()) {
                        val hay = "$name $num".lowercase()
                        if (!hay.contains(cleanQuery)) continue
                    }
                    val dedupKey = "${name.lowercase()}|$num"
                    if (!seen.add(dedupKey)) continue
                    contacts.put(
                        JSONObject()
                            .put("name", name)
                            .put("number", num)
                    )
                }
            }
        } catch (t: Throwable) {
            return JSONObject().put("ok", false).put("error", "Contact query failed: ${t.message}")
        }
        return JSONObject()
            .put("ok", true)
            .put("count", contacts.length())
            .put("contacts", contacts)
    }

    fun placeCall(rawNumber: String, direct: Boolean): JSONObject {
        val number = PhoneProtocolHelpers.sanitizePhoneNumber(rawNumber)
        if (number.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "Valid phone number is required")
        }
        val useDirect = direct && hasPermission(Manifest.permission.CALL_PHONE)
        val action = if (useDirect) Intent.ACTION_CALL else Intent.ACTION_DIAL
        return try {
            val intent = Intent(action, Uri.parse("tel:${Uri.encode(number)}")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            appContext.startActivity(intent)
            JSONObject()
                .put("ok", true)
                .put("mode", if (useDirect) "direct_call" else "dialer_opened")
                .put("number", number)
        } catch (t: Throwable) {
            JSONObject().put("ok", false).put("error", "Failed to start call: ${t.message}")
        }
    }

    fun listSms(limit: Int = 20): JSONObject {
        if (!hasPermission(Manifest.permission.READ_SMS)) {
            return JSONObject()
                .put("ok", false)
                .put("error", "READ_SMS permission not granted on phone")
                .put("permission_needed", Manifest.permission.READ_SMS)
        }
        val cap = limit.coerceIn(1, 50)
        val arr = JSONArray()
        val projection = arrayOf("_id", "address", "body", "date", "type")
        try {
            appContext.contentResolver.query(
                Telephony.Sms.CONTENT_URI,
                projection,
                null,
                null,
                "date DESC",
            )?.use { cursor ->
                val idIdx = cursor.getColumnIndex("_id")
                val addrIdx = cursor.getColumnIndex("address")
                val bodyIdx = cursor.getColumnIndex("body")
                val dateIdx = cursor.getColumnIndex("date")
                val typeIdx = cursor.getColumnIndex("type")
                while (cursor.moveToNext() && arr.length() < cap) {
                    val smsType = if (typeIdx >= 0) cursor.getInt(typeIdx) else 1
                    arr.put(
                        JSONObject()
                            .put("id", if (idIdx >= 0) cursor.getString(idIdx) else "")
                            .put("address", if (addrIdx >= 0) cursor.getString(addrIdx).orEmpty() else "")
                            .put("body", if (bodyIdx >= 0) cursor.getString(bodyIdx).orEmpty().take(500) else "")
                            .put("date_ms", if (dateIdx >= 0) cursor.getLong(dateIdx) else 0L)
                            .put("direction", if (smsType == 2) "sent" else "inbox")
                    )
                }
            }
        } catch (t: Throwable) {
            return JSONObject().put("ok", false).put("error", "SMS query failed: ${t.message}")
        }
        return JSONObject()
            .put("ok", true)
            .put("count", arr.length())
            .put("messages", arr)
    }

    fun sendSms(rawTo: String, body: String): JSONObject {
        if (!hasPermission(Manifest.permission.SEND_SMS)) {
            return JSONObject()
                .put("ok", false)
                .put("error", "SEND_SMS permission not granted on phone")
                .put("permission_needed", Manifest.permission.SEND_SMS)
        }
        val to = PhoneProtocolHelpers.sanitizePhoneNumber(rawTo)
        val msg = body.trim()
        if (to.isEmpty() || msg.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "Both 'to' phone number and 'body' text are required")
        }
        return try {
            val smsManager: SmsManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                appContext.getSystemService(SmsManager::class.java)
            } else {
                @Suppress("DEPRECATION")
                SmsManager.getDefault()
            }
            val parts = smsManager.divideMessage(msg)
            if (parts != null && parts.size > 1) {
                smsManager.sendMultipartTextMessage(to, null, parts, null, null)
            } else {
                smsManager.sendTextMessage(to, null, msg, null, null)
            }
            JSONObject()
                .put("ok", true)
                .put("to", to)
                .put("parts", parts?.size ?: 1)
                .put("status", "dispatched")
        } catch (t: Throwable) {
            JSONObject().put("ok", false).put("error", "SMS send failed: ${t.message}")
        }
    }

    fun deviceControl(args: JSONObject): JSONObject {
        val action = args.optString("action", "").trim().lowercase()
        return when (action) {
            "torch", "flashlight" -> {
                val target = if (args.has("enabled")) args.optBoolean("enabled") else !torchOn
                setTorch(target)
            }
            "volume" -> {
                val audio = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                    ?: return JSONObject().put("ok", false).put("error", "AudioManager unavailable")
                val streamName = args.optString("stream", "music").lowercase()
                val stream = when (streamName) {
                    "ring" -> AudioManager.STREAM_RING
                    "alarm" -> AudioManager.STREAM_ALARM
                    "voice", "call" -> AudioManager.STREAM_VOICE_CALL
                    else -> AudioManager.STREAM_MUSIC
                }
                val level = args.optInt("level", 50)
                val maxVol = audio.getStreamMaxVolume(stream)
                val targetIdx = PhoneProtocolHelpers.computeStreamVolumeIndex(level, maxVol)
                audio.setStreamVolume(stream, targetIdx, AudioManager.FLAG_SHOW_UI)
                JSONObject()
                    .put("ok", true)
                    .put("stream", streamName)
                    .put("level_pct", PhoneProtocolHelpers.clampVolumePercent(level))
                    .put("index", targetIdx)
                    .put("max_index", maxVol)
            }
            "clipboard_get" -> {
                var clipText = ""
                val latch = CountDownLatch(1)
                mainHandler.post {
                    try {
                        val cm = appContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        val clip = cm?.primaryClip
                        if (clip != null && clip.itemCount > 0) {
                            clipText = clip.getItemAt(0).coerceToText(appContext)?.toString().orEmpty()
                        }
                    } catch (_: Throwable) {
                    } finally {
                        latch.countDown()
                    }
                }
                latch.await(2, TimeUnit.SECONDS)
                JSONObject().put("ok", true).put("text", clipText)
            }
            "clipboard_set" -> {
                val text = args.optString("text", "")
                val latch = CountDownLatch(1)
                var copied = false
                mainHandler.post {
                    try {
                        val cm = appContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText("Gemini Minis", text))
                        copied = cm != null
                    } catch (_: Throwable) {
                    } finally {
                        latch.countDown()
                    }
                }
                latch.await(2, TimeUnit.SECONDS)
                JSONObject().put("ok", copied)
            }
            "alarm" -> {
                val hour = args.optInt("hour", 7).coerceIn(0, 23)
                val minute = args.optInt("minute", 0).coerceIn(0, 59)
                val label = args.optString("label", "Gemini Minis Alarm")
                val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                    putExtra(AlarmClock.EXTRA_HOUR, hour)
                    putExtra(AlarmClock.EXTRA_MINUTES, minute)
                    putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                appContext.startActivity(intent)
                JSONObject().put("ok", true).put("hour", hour).put("minute", minute).put("label", label)
            }
            "open_settings" -> {
                val target = args.optString("target", "").trim().lowercase()
                val intent = when (target) {
                    "accessibility" -> Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                    "notifications", "notification_listener" -> Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                    "wifi" -> Intent(Settings.ACTION_WIFI_SETTINGS)
                    "developer", "adb" -> Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
                    else -> Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:${appContext.packageName}")
                    )
                }.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                appContext.startActivity(intent)
                JSONObject().put("ok", true).put("opened_settings", target.ifEmpty { "app_details" })
            }
            else -> JSONObject().put("ok", false).put("error", "Unknown device action '$action'")
        }
    }

    fun listLaunchableApps(): JSONObject {
        val pm = appContext.packageManager
        val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = pm.queryIntentActivities(mainIntent, 0)
        val entries = resolved.mapNotNull { ri ->
            val pkg = ri.activityInfo?.packageName ?: return@mapNotNull null
            val label = ri.loadLabel(pm)?.toString()?.trim().orEmpty().ifEmpty { pkg }
            label to pkg
        }.distinctBy { it.second }.sortedBy { it.first.lowercase() }

        val arr = JSONArray()
        for ((label, pkg) in entries.take(120)) {
            arr.put(JSONObject().put("label", label).put("package", pkg))
        }
        return JSONObject().put("ok", true).put("count", arr.length()).put("apps", arr)
    }

    fun openApp(pkgOrName: String): JSONObject {
        val clean = pkgOrName.trim()
        if (clean.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "App package or label is required")
        }
        val pm = appContext.packageManager
        var launchIntent = pm.getLaunchIntentForPackage(clean)
        var resolvedPkg = clean
        if (launchIntent == null) {
            val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val resolved = pm.queryIntentActivities(mainIntent, 0)
            val query = clean.lowercase()
            val match = resolved.firstOrNull { ri ->
                val label = ri.loadLabel(pm)?.toString()?.trim()?.lowercase().orEmpty()
                val pkg = ri.activityInfo?.packageName?.lowercase().orEmpty()
                label == query || label.contains(query) || pkg.contains(query)
            }
            if (match != null) {
                resolvedPkg = match.activityInfo.packageName
                launchIntent = pm.getLaunchIntentForPackage(resolvedPkg)
            }
        }
        if (launchIntent == null) {
            return JSONObject().put("ok", false).put("error", "App '$clean' not found or not launchable")
        }
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        appContext.startActivity(launchIntent)
        return JSONObject().put("ok", true).put("opened", resolvedPkg)
    }

    fun openUrl(url: String): JSONObject {
        if (!PhoneProtocolHelpers.isSafeWebUrl(url)) {
            return JSONObject().put("ok", false).put("error", "Only http:// or https:// URLs are allowed")
        }
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url.trim())).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            appContext.startActivity(intent)
            JSONObject().put("ok", true).put("opened_url", url.trim())
        } catch (t: Throwable) {
            JSONObject().put("ok", false).put("error", "Failed to open URL: ${t.message}")
        }
    }
}
