package uz.geminibots.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

class BridgeForegroundService : Service() {
    private lateinit var tokenStore: BridgeTokenStore
    private lateinit var controller: PhoneController
    private lateinit var store: AndroidStudioStore
    private lateinit var localServer: LocalBridgeServer
    private lateinit var cloudClient: CloudMeshClient
    private lateinit var agentEngine: AndroidAgentEngine
    private lateinit var runtimeServer: AndroidLocalRuntimeServer

    override fun onCreate() {
        super.onCreate()
        tokenStore = BridgeTokenStore(this)
        controller = PhoneController(this, tokenStore)
        store = AndroidStudioStore(this, tokenStore)
        localServer = LocalBridgeServer(tokenStore, controller)
        cloudClient = CloudMeshClient(tokenStore, controller)
        agentEngine = AndroidAgentEngine(store, tokenStore, controller, cloudClient)
        runtimeServer = AndroidLocalRuntimeServer(
            context = this,
            store = store,
            tokenStore = tokenStore,
            controller = controller,
            agentEngine = agentEngine,
            cloudClient = cloudClient,
            ttsCallback = { text, lang -> ttsSpeakerCallback?.invoke(text, lang) },
        )

        activeController = controller
        activeCloudClient = cloudClient
        activeTokenStore = tokenStore
        activeStore = store
        activeAgentEngine = agentEngine
        activeRuntimeServer = runtimeServer

        createNotificationChannel()
        startForegroundCompat()

        localServer.start()
        runtimeServer.start()
        cloudClient.start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_EMERGENCY_STOP -> {
                GeminiMinisAccessibilityService.triggerEmergencyStop()
                updateNotification("Automation paused (Emergency Stop)")
            }
            ACTION_RECONNECT_CLOUD -> {
                cloudClient.triggerImmediateReconnect()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        if (activeController === controller) activeController = null
        if (activeCloudClient === cloudClient) activeCloudClient = null
        if (activeTokenStore === tokenStore) activeTokenStore = null
        if (activeStore === store) activeStore = null
        if (activeAgentEngine === agentEngine) activeAgentEngine = null
        if (activeRuntimeServer === runtimeServer) activeRuntimeServer = null
        localServer.stop()
        runtimeServer.stop()
        cloudClient.stop()
        store.close()
        controller.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startForegroundCompat() {
        val notif = buildNotification(
            "Studio :${AndroidLocalRuntimeHelpers.RUNTIME_PORT} & Phone :${LocalBridgeServer.DEFAULT_PORT}",
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun updateNotification(statusText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.notify(NOTIF_ID, buildNotification(statusText))
    }

    private fun buildNotification(contentText: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val stopIntent = Intent(this, BridgeForegroundService::class.java).apply {
            action = ACTION_EMERGENCY_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("Gemini Minis Companion")
            .setContentText(contentText)
            .setContentIntent(openPending)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_media_pause, "Emergency Stop", stopPending)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.bridge_notification_channel),
                NotificationManager.IMPORTANCE_LOW,
            )
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.createNotificationChannel(channel)
        }
    }

    companion object {
        private const val CHANNEL_ID = "gemini_minis_bridge_channel"
        private const val NOTIF_ID = 14401
        const val ACTION_EMERGENCY_STOP = "uz.geminibots.companion.ACTION_EMERGENCY_STOP"
        const val ACTION_RECONNECT_CLOUD = "uz.geminibots.companion.ACTION_RECONNECT_CLOUD"

        @Volatile
        var activeController: PhoneController? = null

        @Volatile
        var activeCloudClient: CloudMeshClient? = null

        @Volatile
        var activeTokenStore: BridgeTokenStore? = null

        @Volatile
        var activeStore: AndroidStudioStore? = null

        @Volatile
        var activeAgentEngine: AndroidAgentEngine? = null

        @Volatile
        var activeRuntimeServer: AndroidLocalRuntimeServer? = null

        @Volatile
        var ttsSpeakerCallback: ((String, String) -> Unit)? = null

        fun start(context: Context) {
            val intent = Intent(context, BridgeForegroundService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun reconnectCloud(context: Context) {
            val intent = Intent(context, BridgeForegroundService::class.java).apply {
                action = ACTION_RECONNECT_CLOUD
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }
}
