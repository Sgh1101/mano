package io.github.sgh1101.sonbal.agent

import android.annotation.SuppressLint
import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.WindowManager
import kotlinx.coroutines.delay

/**
 * Turns the screen on before acting, dismisses a swipe-only lock screen, and keeps the screen on
 * for a few minutes after the last command. A PIN/pattern lock cannot (and must not) be bypassed.
 */
class ScreenWaker(private val context: Context, private val gestures: Gestures) {
    private val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    private val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
    private var screenLock: PowerManager.WakeLock? = null
    private var cpuLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    val isScreenOn: Boolean get() = power.isInteractive
    val isLocked: Boolean get() = keyguard.isKeyguardLocked
    val isSecure: Boolean get() = keyguard.isDeviceSecure

    /** Returns null when the screen is on and unlocked, otherwise an error code and message. */
    suspend fun ensureAwake(): Pair<String, String>? {
        keepScreenOn()
        if (!power.isInteractive) {
            launchWake()
            waitFor(2_000) { power.isInteractive }
        }
        if (!power.isInteractive) return "LOCKED" to "Could not turn the screen on."
        if (keyguard.isKeyguardLocked) {
            if (keyguard.isDeviceSecure) {
                return "LOCKED" to "The phone has a PIN/pattern/password lock, so the AI cannot unlock it. " +
                    "Ask the owner to set the spare phone's screen lock to None or Swipe."
            }
            launchWake()
            if (!waitFor(2_500) { !keyguard.isKeyguardLocked }) {
                // Some launchers ignore the dismiss request; a swipe up clears a swipe-only lock screen.
                val m = context.resources.displayMetrics
                gestures.swipe(m.widthPixels / 2f, m.heightPixels * 0.85f, m.widthPixels / 2f, m.heightPixels * 0.25f, 250)
                waitFor(1_500) { !keyguard.isKeyguardLocked }
            }
            if (keyguard.isKeyguardLocked) return "LOCKED" to "The lock screen did not go away. The owner should check the phone."
            delay(300)
        }
        return null
    }

    /** Keeps the screen on for three minutes after the latest command. */
    @SuppressLint("WakelockTimeout")
    fun keepScreenOn() {
        val lock = screenLock ?: run {
            @Suppress("DEPRECATION")
            power.newWakeLock(
                PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
                "sonbal:screen",
            ).apply { setReferenceCounted(false) }
        }.also { screenLock = it }
        lock.acquire(SCREEN_ON_MS)
    }

    /** While charging, keep the CPU and Wi-Fi awake so the connection never sleeps. */
    @SuppressLint("WakelockTimeout")
    fun setStayAwake(on: Boolean) {
        if (on) {
            if (cpuLock?.isHeld != true) {
                cpuLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sonbal:cpu").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
            if (wifiLock?.isHeld != true) {
                val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                @Suppress("DEPRECATION")
                val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
                wifiLock = runCatching { wifi?.createWifiLock(mode, "sonbal:wifi")?.apply { setReferenceCounted(false); acquire() } }.getOrNull()
            }
        } else {
            runCatching { cpuLock?.takeIf { it.isHeld }?.release() }
            runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
            cpuLock = null
            wifiLock = null
        }
    }

    fun release() {
        setStayAwake(false)
        runCatching { screenLock?.takeIf { it.isHeld }?.release() }
        screenLock = null
    }

    private fun launchWake() {
        val i = Intent(context, WakeActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION or Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
        runCatching { context.startActivity(i) }
    }

    private suspend fun waitFor(ms: Long, cond: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            if (cond()) return true
            delay(100)
        }
        return cond()
    }

    companion object {
        const val SCREEN_ON_MS = 3 * 60 * 1000L
    }
}

/** An invisible activity that turns the screen on and asks the system to drop a swipe-only lock screen. */
class WakeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD,
            )
        }
        val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (Build.VERSION.SDK_INT >= 26 && km.isKeyguardLocked && !km.isDeviceSecure) {
            km.requestDismissKeyguard(
                this,
                object : KeyguardManager.KeyguardDismissCallback() {
                    override fun onDismissSucceeded() = finishQuietly()
                    override fun onDismissCancelled() = finishQuietly()
                    override fun onDismissError() = finishQuietly()
                },
            )
        }
        Handler(Looper.getMainLooper()).postDelayed({ finishQuietly() }, 1_200)
    }

    private fun finishQuietly() {
        if (isFinishing) return
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}
