package io.github.sgh1101.sonbal.agent

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.util.Base64
import android.view.Display
import android.annotation.TargetApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import kotlin.coroutines.resume

/**
 * Screenshots through the accessibility API (Android 11+), scaled to the AI's [Viewport],
 * with password fields blacked out and, for approvals, the target outlined in red.
 */
class Screenshotter(private val service: AccessibilityService) {
    val supported: Boolean get() = Build.VERSION.SDK_INT >= 30
    @Volatile private var lastShotAt = 0L

    sealed interface Shot {
        data class Ok(val base64: String) : Shot
        data class Failed(val reason: String) : Shot
    }

    suspend fun capture(vp: Viewport, masks: List<Rect>, highlight: Rect? = null): Shot {
        if (!supported) return Shot.Failed("screenshots need Android 11 or newer; use the element list")
        repeat(4) {
            val wait = MIN_INTERVAL_MS - (System.currentTimeMillis() - lastShotAt)
            if (wait > 0) delay(wait)
            val r = takeOnce()
            lastShotAt = System.currentTimeMillis()
            when {
                r.bitmap != null -> return encode(r.bitmap, vp, masks, highlight)
                r.error == ERROR_INTERVAL_TOO_SHORT -> delay(MIN_INTERVAL_MS)
                else -> return Shot.Failed(errorName(r.error))
            }
        }
        return Shot.Failed("the phone is busy taking screenshots; try again")
    }

    private class Raw(val bitmap: Bitmap?, val error: Int)

    private suspend fun takeOnce(): Raw {
        if (Build.VERSION.SDK_INT < 30) return Raw(null, -1)
        return withTimeoutOrNull(5_000) { takeApi30() } ?: Raw(null, -2)
    }

    @TargetApi(30)
    private suspend fun takeApi30(): Raw = suspendCancellableCoroutine { cont ->
        service.takeScreenshot(
            Display.DEFAULT_DISPLAY,
            service.mainExecutor,
            object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                    val buffer = result.hardwareBuffer
                    val bmp = try {
                        Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)?.let { hw ->
                            hw.copy(Bitmap.Config.ARGB_8888, true).also { hw.recycle() }
                        }
                    } catch (e: Exception) {
                        null
                    } finally {
                        buffer.close()
                    }
                    if (cont.isActive) cont.resume(Raw(bmp, if (bmp == null) -3 else 0))
                }

                override fun onFailure(errorCode: Int) {
                    if (cont.isActive) cont.resume(Raw(null, errorCode))
                }
            },
        )
    }

    private fun encode(src: Bitmap, vp: Viewport, masks: List<Rect>, highlight: Rect?): Shot {
        val scaled = if (src.width == vp.w && src.height == vp.h) src else Bitmap.createScaledBitmap(src, vp.w, vp.h, true)
        if (scaled !== src) src.recycle()
        val out = if (scaled.isMutable) scaled else scaled.copy(Bitmap.Config.ARGB_8888, true).also { scaled.recycle() }
        val canvas = Canvas(out)
        if (masks.isNotEmpty()) {
            val black = Paint().apply { color = Color.BLACK; style = Paint.Style.FILL }
            for (m in masks) canvas.drawRect(vp.toVirtual(m), black)
        }
        if (highlight != null) {
            val r = RectF(vp.toVirtual(highlight))
            r.inset(-4f, -4f)
            val stroke = Paint().apply {
                color = Color.rgb(239, 68, 68)
                style = Paint.Style.STROKE
                strokeWidth = 6f
                isAntiAlias = true
            }
            canvas.drawRoundRect(r, 10f, 10f, stroke)
        }
        val bytes = ByteArrayOutputStream(256 * 1024)
        out.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bytes)
        out.recycle()
        return Shot.Ok(Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
    }

    private fun errorName(code: Int): String = when (code) {
        1 -> "internal error while taking the screenshot"
        2 -> "screenshot permission missing (turn the accessibility service off and on again)"
        3 -> "screenshots requested too quickly"
        4 -> "invalid display"
        5 -> "the app on screen blocks screenshots (secure window)"
        -2 -> "screenshot timed out"
        -3 -> "could not decode the screenshot"
        else -> "screenshot failed ($code)"
    }

    companion object {
        private const val ERROR_INTERVAL_TOO_SHORT = 3
        private const val MIN_INTERVAL_MS = 350L
        private const val JPEG_QUALITY = 70
    }
}
