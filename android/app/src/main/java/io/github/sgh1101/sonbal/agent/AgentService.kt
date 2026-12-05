package io.github.sgh1101.sonbal.agent

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.os.BatteryManager
import android.os.Build
import android.view.accessibility.AccessibilityEvent
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.core.ActivityLog
import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.core.AgentState.Link
import io.github.sgh1101.sonbal.core.Settings
import io.github.sgh1101.sonbal.net.RelayClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * The accessibility service: reads the screen and performs gestures. It owns the relay
 * connection, so the phone is reachable exactly while the owner has the service switched on.
 */
class AgentService : AccessibilityService(), RelayClient.Listener {
    /** Time of the latest UI event; used to wait until the screen settles after an action. */
    @Volatile var lastEventAt: Long = 0L
        private set

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var settings: Settings
    private lateinit var executor: CommandExecutor
    private lateinit var relay: RelayClient
    private lateinit var notifier: StatusNotifier
    private var started = false
    private var stateJob: Job? = null
    private var lastPkg = ""
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var systemReceiver: BroadcastReceiver? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        settings = Settings.get(this)
        ActivityLog.load(this)
        notifier = StatusNotifier(this)
        executor = CommandExecutor(this)
        relay = RelayClient(this)
        started = true
        instance = this
        scope.launch { AgentState.status.collect { notifier.show(it) } }
        registerSystemEvents()
        updateStayAwake()
        ActivityLog.add(this, "폰", "접근성 서비스 켜짐")
        connect()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        lastEventAt = System.currentTimeMillis()
        if (event == null || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName || pkg == lastPkg || pkg == "com.android.systemui") return
        lastPkg = pkg
        scheduleState()
    }

    override fun onInterrupt() = Unit

    override fun onUnbind(intent: Intent?): Boolean {
        shutdown()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ connection

    private fun connect() {
        if (!settings.accessibilityConsent) {
            relay.stop()
            AgentState.setLink(Link.NOT_PAIRED, "마노 앱을 열어 접근성 사용 안내에 동의해 주세요.")
            return
        }
        val token = settings.token
        if (settings.serverUrl.isEmpty() || token == null) {
            relay.stop()
            AgentState.setLink(Link.NOT_PAIRED, "마노 앱에서 QR 연결을 먼저 해 주세요.")
            return
        }
        relay.start(settings.serverUrl, token)
    }

    /** Called by the app screen after pairing or unpairing. */
    fun onPairingChanged() {
        if (!started) return
        relay.stop()
        connect()
    }

    /** Called when the phone-side pause switch changes. */
    fun onLocalPauseChanged() {
        if (!started) return
        sendState()
        notifier.show(AgentState.status.value)
    }

    fun onSettingsChanged() {
        if (!started) return
        updateStayAwake()
    }

    override fun onWelcome(consolePaused: Boolean) {
        AgentState.setConsolePaused(consolePaused)
        relay.send(hello())
    }

    override fun onCommand(id: String, origin: String, action: String, args: JSONObject) {
        scope.launch {
            val res = executor.handle(origin, action, args)
            relay.send(res.put("t", "res").put("id", id))
        }
    }

    override fun onApproval(id: String, approve: Boolean) {
        scope.launch {
            val (ok, message) = executor.onApproval(id, approve) ?: return@launch
            relay.send(JSONObject().put("t", "approval_done").put("id", id).put("ok", ok).put("message", message))
        }
    }

    override fun onConsolePaused(paused: Boolean) {
        AgentState.setConsolePaused(paused)
        ActivityLog.add(this, "주인", if (paused) "관리 페이지에서 AI 일시정지" else "관리 페이지에서 AI 다시 허용")
    }

    override fun onUnpaired(message: String) {
        settings.clearPairing()
        ActivityLog.add(this, "서버", message, false)
    }

    private fun hello(): JSONObject = state("hello").put(
        "device",
        JSONObject()
            .put("model", Build.MODEL ?: "")
            .put("manufacturer", Build.MANUFACTURER ?: "")
            .put("android", Build.VERSION.RELEASE ?: "")
            .put("sdk", Build.VERSION.SDK_INT)
            .put("app", BuildConfig.VERSION_NAME)
            .put("screenshot", if (Build.VERSION.SDK_INT >= 30) "accessibility" else "none"),
    )

    private fun state(type: String = "state"): JSONObject {
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val pkg = executor.foregroundPackage().ifEmpty { lastPkg }
        return JSONObject()
            .put("t", type)
            .put("paused", settings.paused)
            .put("app", JSONObject().put("pkg", pkg).put("label", executor.appLabel(pkg)))
            .put("battery", bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
            .put("charging", bm.isCharging)
            .put("screenOn", executor.waker.isScreenOn)
    }

    private fun sendState() {
        if (relay.connected) runCatching { relay.send(state()) }
    }

    /** App switches come in bursts; report the one that sticks. */
    private fun scheduleState() {
        stateJob?.cancel()
        stateJob = scope.launch {
            delay(1_500)
            sendState()
        }
    }

    // ------------------------------------------------------------------ system events

    private fun registerSystemEvents() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                relay.nudge()
            }
        }
        runCatching { cm.registerDefaultNetworkCallback(cb) }.onSuccess { networkCallback = cb }

        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                when (intent.action) {
                    Intent.ACTION_POWER_CONNECTED, Intent.ACTION_POWER_DISCONNECTED -> {
                        updateStayAwake()
                        scheduleState()
                    }
                    Intent.ACTION_SCREEN_ON, Intent.ACTION_SCREEN_OFF -> scheduleState()
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED) else registerReceiver(receiver, filter)
        systemReceiver = receiver
    }

    private fun updateStayAwake() {
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        executor.waker.setStayAwake(settings.stayAwakeCharging && bm.isCharging)
    }

    private fun shutdown() {
        if (!started) return
        started = false
        if (instance === this) instance = null
        relay.shutdown()
        executor.waker.release()
        networkCallback?.let { cb -> runCatching { (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(cb) } }
        networkCallback = null
        systemReceiver?.let { runCatching { unregisterReceiver(it) } }
        systemReceiver = null
        scope.cancel()
        notifier.cancel()
        AgentState.setLink(Link.SERVICE_OFF, "")
        ActivityLog.add(this, "폰", "접근성 서비스 꺼짐", false)
    }

    companion object {
        @Volatile var instance: AgentService? = null
            private set
    }
}
