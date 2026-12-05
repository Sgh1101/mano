package io.github.sgh1101.sonbal.agent

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/** Real touch gestures, as if a finger did them. Coordinates are real screen pixels. */
class Gestures(private val service: AccessibilityService) {
    private val main = Handler(Looper.getMainLooper())

    suspend fun tap(x: Float, y: Float, long: Boolean = false): Boolean =
        stroke(Path().apply { moveTo(x, y) }, if (long) LONG_PRESS_MS else TAP_MS)

    suspend fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean =
        stroke(Path().apply { moveTo(x1, y1); lineTo(x2, y2) }, durationMs.coerceIn(50, 3000))

    private suspend fun stroke(path: Path, durationMs: Long): Boolean {
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
            .build()
        return withTimeoutOrNull(durationMs + 3_000) {
            suspendCancellableCoroutine { cont ->
                main.post {
                    val accepted = service.dispatchGesture(
                        gesture,
                        object : AccessibilityService.GestureResultCallback() {
                            override fun onCompleted(gestureDescription: GestureDescription?) {
                                if (cont.isActive) cont.resume(true)
                            }

                            override fun onCancelled(gestureDescription: GestureDescription?) {
                                if (cont.isActive) cont.resume(false)
                            }
                        },
                        main,
                    )
                    if (!accepted && cont.isActive) cont.resume(false)
                }
            }
        } ?: false
    }

    companion object {
        const val TAP_MS = 60L
        const val LONG_PRESS_MS = 800L
    }
}
