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
import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.core.ActivityLog
import io.github.sgh1101.sonbal.core.Settings
import kotlinx.coroutines.delay

/**
 * Turns the screen on before acting, dismisses a swipe-only lock screen, and keeps the screen on
 * for a few minutes after the last command. A PIN/pattern lock is never bypassed in the published app.
 *
 * Owner build only (BuildConfig.OWNER_UNLOCK): if the owner saved the phone's PIN in the app and allowed it,
 * the phone itself types that PIN on the lock screen (the AI never sees it), locks the screen again after
 * five idle minutes, and gives up for good after two wrong attempts.
 */
class ScreenWaker(private val context: Context, private val gestures: Gestures) {
    private val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    private val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
    private var screenLock: PowerManager.WakeLock? = null
    private var cpuLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val settings by lazy { Settings.get(context) }
    private val main = Handler(Looper.getMainLooper())
    /** True while the screen is open because this app typed the PIN; it locks it again when idle. */
    @Volatile private var unlockedByUs = false
    private val relock = Runnable {
        if (unlockedByUs && Build.VERSION.SDK_INT >= 28 && !keyguard.isKeyguardLocked) {
            (context as? AccessibilityService)?.performGlobalAction(AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN)
            ActivityLog.add(context, "폰", "AI 작업이 끝나 화면을 다시 잠갔어요")
        }
        unlockedByUs = false
    }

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
                val pin = if (BuildConfig.OWNER_UNLOCK) settings.unlockPinIfAllowed() else null
                if (pin != null) return unlockWithPin(pin)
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
        if (BuildConfig.OWNER_UNLOCK && unlockedByUs) {
            main.removeCallbacks(relock)
            main.postDelayed(relock, RELOCK_AFTER_MS)
        }
    }

    // ------------------------------------------------------------------ owner build: type the PIN

    private suspend fun unlockWithPin(pin: String): Pair<String, String>? {
        val service = context as? AccessibilityService ?: return "LOCKED" to "Unlock needs the accessibility service."
        launchWake()
        var keys = waitForKeypad(service, 1_200)
        if (keys == null) {
            // Show the PIN pad: swipe up on the lock screen.
            val m = context.resources.displayMetrics
            gestures.swipe(m.widthPixels / 2f, m.heightPixels * 0.85f, m.widthPixels / 2f, m.heightPixels * 0.3f, 250)
            keys = waitForKeypad(service, 2_500)
        }
        if (keys == null) {
            return "LOCKED" to "The lock screen's number pad was not found (only a numeric PIN lock is supported). The owner should unlock the phone."
        }
        for (ch in pin) {
            val node = keys[ch] ?: return failUnlock("The lock screen has no key '$ch'.")
            if (!clickNode(node)) tapCenter(node)
            delay(140)
        }
        if (!waitFor(900) { !keyguard.isKeyguardLocked }) {
            // Phones without auto-confirm need the enter / OK key.
            findNode(service) { CONFIRM.matches(labelOf(it)) }?.let { if (!clickNode(it)) tapCenter(it) }
        }
        if (!waitFor(3_000) { !keyguard.isKeyguardLocked }) return failUnlock("The PIN did not unlock the phone.")
        settings.unlockFailures = 0
        unlockedByUs = true
        main.removeCallbacks(relock)
        main.postDelayed(relock, RELOCK_AFTER_MS)
        ActivityLog.add(context, "폰", "AI 명령을 위해 저장된 PIN으로 잠금을 풀었어요")
        delay(400)
        return null
    }

    private fun failUnlock(why: String): Pair<String, String> {
        val fails = settings.unlockFailures + 1
        settings.unlockFailures = fails
        if (fails >= Settings.MAX_UNLOCK_FAILS) {
            settings.allowAiUnlock = false
            settings.unlockFailures = fails
            ActivityLog.add(context, "폰", "잠금 해제에 연속 실패해서 자동 해제를 껐어요. 앱에서 PIN을 확인하세요.")
        } else {
            ActivityLog.add(context, "폰", "잠금 해제 실패 ($fails/${Settings.MAX_UNLOCK_FAILS})")
        }
        return "LOCKED" to "$why Automatic unlock attempt $fails/${Settings.MAX_UNLOCK_FAILS}; the owner should check the phone."
    }

    /** The lock screen's digit keys, or null when no full 0-9 pad is on screen. */
    private suspend fun waitForKeypad(service: AccessibilityService, ms: Long): Map<Char, AccessibilityNodeInfo>? {
        val end = System.currentTimeMillis() + ms
        while (true) {
            val keys = HashMap<Char, AccessibilityNodeInfo>()
            forEachNode(service) { n ->
                val label = labelOf(n)
                val m = DIGIT.find(label)
                if (m != null && n.isVisibleToUser) keys.putIfAbsent(m.groupValues[1][0], n)
                false
            }
            if (keys.size == 10) return keys
            if (System.currentTimeMillis() > end) return null
            delay(150)
        }
    }

    private fun findNode(service: AccessibilityService, pred: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        var hit: AccessibilityNodeInfo? = null
        forEachNode(service) { n -> if (n.isVisibleToUser && pred(n)) { hit = n; true } else false }
        return hit
    }

    /** Walks every window (the lock screen is a system window); stops when [visit] returns true. */
    private fun forEachNode(service: AccessibilityService, visit: (AccessibilityNodeInfo) -> Boolean) {
        val roots = runCatching { service.windows.mapNotNull { it.root } }.getOrNull().orEmpty()
            .ifEmpty { listOfNotNull(service.rootInActiveWindow) }
        for (root in roots) {
            val stack = ArrayDeque<AccessibilityNodeInfo>().apply { add(root) }
            var seen = 0
            while (stack.isNotEmpty() && seen < 600) {
                val n = stack.removeLast()
                seen++
                if (visit(n)) return
                for (i in n.childCount - 1 downTo 0) n.getChild(i)?.let { stack.add(it) }
            }
        }
    }

    private fun labelOf(n: AccessibilityNodeInfo): String =
        (n.text?.toString()?.takeIf { it.isNotBlank() } ?: n.contentDescription?.toString().orEmpty()).trim()

    private fun clickNode(n: AccessibilityNodeInfo): Boolean {
        var cur: AccessibilityNodeInfo? = n
        repeat(3) {
            val c = cur ?: return false
            if (c.isClickable) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            cur = c.parent
        }
        return false
    }

    private suspend fun tapCenter(n: AccessibilityNodeInfo) {
        val r = Rect().also { n.getBoundsInScreen(it) }
        gestures.tap(r.exactCenterX(), r.exactCenterY())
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
        const val RELOCK_AFTER_MS = 5 * 60 * 1000L
        /** A digit key: "1", or "1 ABC"-style labels on number pads. */
        private val DIGIT = Regex("^([0-9])(?:\\s|$)")
        private val CONFIRM = Regex("^(확인|OK|Enter|입력|완료|done)$", RegexOption.IGNORE_CASE)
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
