package uz.geminibots.companion

import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Vibrator
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class QrScannerDialog(
    private val ctx: Context,
    private val lifecycleOwner: LifecycleOwner,
    private val onQrScanned: (String) -> Unit,
) : Dialog(ctx, android.R.style.Theme_Black_NoTitleBar_Fullscreen) {

    private val analyzerExec = Executors.newSingleThreadExecutor()
    private val handled = AtomicBoolean(false)
    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var torchEnabled = false
    private lateinit var previewView: PreviewView

    override fun onStart() {
        super.onStart()
        buildLayout()
        startCamera()
    }

    override fun onStop() {
        try {
            cameraProvider?.unbindAll()
        } catch (_: Throwable) {
        }
        analyzerExec.shutdownNow()
        super.onStop()
    }

    private fun buildLayout() {
        val root = FrameLayout(ctx).apply {
            setBackgroundColor(Color.parseColor("#090A0F"))
        }

        previewView = PreviewView(ctx).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
        root.addView(
            previewView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        // Centered cyan reticle frame
        val frameSize = dp(240)
        val reticle = LinearLayout(ctx).apply {
            background = GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                cornerRadius = dp(18).toFloat()
                setStroke(dp(3), Color.parseColor("#00F0FF"))
            }
        }
        root.addView(
            reticle,
            FrameLayout.LayoutParams(frameSize, frameSize, Gravity.CENTER),
        )

        // Top HUD bar
        val topHud = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#AA090A0F"))
            setPadding(dp(16), dp(28), dp(16), dp(14))
        }
        val title = TextView(ctx).apply {
            text = "Scan Gemini Minis Desktop QR"
            textSize = 18f
            setTextColor(Color.parseColor("#F8FAFC"))
            gravity = Gravity.CENTER
        }
        val subtitle = TextView(ctx).apply {
            text = "Desktop Studio -> Topbar Phone -> Pair via QR"
            textSize = 13f
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            setPadding(0, dp(4), 0, 0)
        }
        topHud.addView(title)
        topHud.addView(subtitle)
        root.addView(
            topHud,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            ),
        )

        // Bottom controls (Torch + Paste URI + Close)
        val bottomBar = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#CC090A0F"))
            setPadding(dp(16), dp(12), dp(16), dp(24))
        }
        val pasteInput = EditText(ctx).apply {
            hint = "Or paste gminis://pair?... URI"
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.parseColor("#F8FAFC"))
            textSize = 12.5f
            setBackgroundColor(Color.parseColor("#141926"))
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }
        val btnRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(10), 0, 0)
        }
        val torchBtn = makeBtn("Flash", "#1E293B", "#F59E0B") {
            torchEnabled = !torchEnabled
            camera?.cameraControl?.enableTorch(torchEnabled)
        }
        val connectUriBtn = makeBtn("Connect URI", "#00F0FF", "#090A0F") {
            val raw = pasteInput.text.toString().trim()
            if (raw.isEmpty()) {
                Toast.makeText(ctx, "Paste a gminis://pair link or point camera at QR", Toast.LENGTH_SHORT).show()
            } else {
                finishWithPayload(raw)
            }
        }
        val closeBtn = makeBtn("Close", "#EF4444", "#FFFFFF") {
            dismiss()
        }
        btnRow.addView(torchBtn, weightLp())
        btnRow.addView(connectUriBtn, weightLp())
        btnRow.addView(closeBtn, weightLp())
        bottomBar.addView(pasteInput)
        bottomBar.addView(btnRow)
        root.addView(
            bottomBar,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            ),
        )

        setContentView(root)
    }

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(ctx)
        future.addListener({
            try {
                val provider = future.get()
                cameraProvider = provider
                val preview = Preview.Builder().build().also {
                    it.setSurfaceProvider(previewView.surfaceProvider)
                }
                val analysis = ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()
                analysis.setAnalyzer(analyzerExec) { proxy ->
                    analyzeFrame(proxy)
                }
                provider.unbindAll()
                camera = provider.bindToLifecycle(
                    lifecycleOwner,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    preview,
                    analysis,
                )
            } catch (t: Throwable) {
                Toast.makeText(ctx, "Camera unavailable: ${t.message}", Toast.LENGTH_SHORT).show()
            }
        }, ContextCompat.getMainExecutor(ctx))
    }

    private fun analyzeFrame(proxy: ImageProxy) {
        try {
            if (handled.get() || proxy.planes.isEmpty()) return
            val yPlane = proxy.planes[0]
            val buf = yPlane.buffer
            val rowStride = yPlane.rowStride
            val w = proxy.width
            val h = proxy.height
            val bytes = ByteArray(w * h)
            if (rowStride == w && buf.remaining() >= bytes.size) {
                buf.get(bytes)
            } else {
                val row = ByteArray(rowStride)
                for (r in 0 until h) {
                    val toRead = rowStride.coerceAtMost(buf.remaining())
                    if (toRead <= 0) break
                    buf.get(row, 0, toRead)
                    System.arraycopy(row, 0, bytes, r * w, w.coerceAtMost(toRead))
                }
            }
            val decoded = QrPairingCodec.decodeLuminance(bytes, w, h)
            if (decoded != null && QrPairingCodec.parseDesktopQrUri(decoded) != null) {
                finishWithPayload(decoded)
            }
        } catch (_: Throwable) {
        } finally {
            proxy.close()
        }
    }

    private fun finishWithPayload(raw: String) {
        if (!handled.compareAndSet(false, true)) return
        previewView.post {
            try {
                @Suppress("DEPRECATION")
                val vib = ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                @Suppress("DEPRECATION")
                vib?.vibrate(45)
            } catch (_: Throwable) {
            }
            dismiss()
            onQrScanned(raw)
        }
    }

    private fun makeBtn(label: String, bg: String, fg: String, onClick: () -> Unit): Button {
        return Button(ctx).apply {
            text = label
            isAllCaps = false
            setTextColor(Color.parseColor(fg))
            background = GradientDrawable().apply {
                setColor(Color.parseColor(bg))
                cornerRadius = dp(10).toFloat()
            }
            setOnClickListener { onClick() }
        }
    }

    private fun weightLp(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
            setMargins(dp(4), 0, dp(4), 0)
        }

    private fun dp(v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()
}
