package uz.geminibots.companion

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

data class CapturedNotification(
    val key: String,
    val packageName: String,
    val title: String,
    val text: String,
    val postedAt: String,
)

object NotificationRingBuffer {
    private const val MAX_ITEMS = 40
    private val items = ArrayDeque<CapturedNotification>(MAX_ITEMS + 4)

    @Synchronized
    fun push(entry: CapturedNotification) {
        items.removeAll { it.key == entry.key }
        items.addFirst(entry)
        while (items.size > MAX_ITEMS) {
            items.removeLast()
        }
    }

    @Synchronized
    fun snapshotJson(limit: Int = 25): JSONArray {
        val cap = limit.coerceIn(1, MAX_ITEMS)
        val arr = JSONArray()
        var count = 0
        for (item in items) {
            if (count >= cap) break
            arr.put(
                JSONObject()
                    .put("package", item.packageName)
                    .put("title", item.title)
                    .put("text", item.text)
                    .put("posted_at", item.postedAt)
            )
            count += 1
        }
        return arr
    }

    @Synchronized
    fun clear() {
        items.clear()
    }
}

class CompanionNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        instance = this
        try {
            val active = activeNotifications ?: return
            for (sbn in active) {
                recordSbn(sbn)
            }
        } catch (_: Throwable) {
        }
    }

    override fun onListenerDisconnected() {
        if (instance === this) {
            instance = null
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn != null) {
            recordSbn(sbn)
        }
    }

    private fun recordSbn(sbn: StatusBarNotification) {
        val extras = sbn.notification?.extras ?: return
        val title = extras.getCharSequence("android.title")?.toString()?.trim().orEmpty()
        val text = (
            extras.getCharSequence("android.bigText")
                ?: extras.getCharSequence("android.text")
            )?.toString()?.trim().orEmpty()
        if (title.isEmpty() && text.isEmpty()) return
        NotificationRingBuffer.push(
            CapturedNotification(
                key = sbn.key ?: "${sbn.packageName}:${sbn.id}",
                packageName = sbn.packageName ?: "",
                title = title.take(120),
                text = text.take(400),
                postedAt = Instant.ofEpochMilli(sbn.postTime).toString(),
            )
        )
    }

    companion object {
        @Volatile
        var instance: CompanionNotificationListener? = null

        fun isConnected(): Boolean = instance != null
    }
}
