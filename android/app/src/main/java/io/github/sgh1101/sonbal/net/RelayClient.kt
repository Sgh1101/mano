package io.github.sgh1101.sonbal.net

import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.core.AgentState.Link
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.random.Random

/**
 * Keeps one WebSocket open to the relay (`<server>/device/ws`), reconnecting with backoff.
 * Callbacks from an old socket are ignored, so a late close can never tear down a newer connection.
 */
class RelayClient(private val listener: Listener) {
    interface Listener {
        /** The relay accepted us; send the hello message now. */
        fun onWelcome(consolePaused: Boolean)
        fun onCommand(id: String, origin: String, action: String, args: JSONObject)
        fun onApproval(id: String, approve: Boolean)
        fun onConsolePaused(paused: Boolean)
        /** The pairing is gone (owner unpaired, or another phone was paired). Stop and forget the token. */
        fun onUnpaired(message: String)
    }

    private val client: OkHttpClient = Http.client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS) // liveness is checked with app-level pings instead
        .pingInterval(0, TimeUnit.MILLISECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lock = Any()

    private var server = ""
    private var token = ""
    private var running = false
    private var generation = 0
    private var socket: WebSocket? = null
    private var attempt = 0
    private var reconnectJob: Job? = null
    private var pingJob: Job? = null
    @Volatile private var lastHeard = 0L
    @Volatile var connected = false
        private set

    fun start(server: String, token: String) = synchronized(lock) {
        this.server = server.trimEnd('/')
        this.token = token
        running = true
        attempt = 0
        connectLocked()
    }

    fun stop() = synchronized(lock) {
        running = false
        generation++
        reconnectJob?.cancel()
        pingJob?.cancel()
        socket?.close(1000, "bye")
        socket = null
        connected = false
    }

    fun shutdown() {
        stop()
        scope.cancel()
    }

    /** Network came back: skip the backoff wait. */
    fun nudge() = synchronized(lock) {
        if (running && !connected) {
            attempt = 0
            connectLocked()
        }
    }

    fun send(json: JSONObject): Boolean = send(json.toString())

    fun send(text: String): Boolean = synchronized(lock) { socket }?.send(text) ?: false

    private fun connectLocked() {
        reconnectJob?.cancel()
        pingJob?.cancel()
        socket?.cancel()
        connected = false
        val gen = ++generation
        AgentState.setLink(if (attempt == 0) Link.CONNECTING else Link.RETRYING, hostOf(server))
        val req = Request.Builder()
            .url("$server/device/ws")
            .header("Authorization", "Bearer $token")
            .header("User-Agent", Http.userAgent)
            .build()
        socket = client.newWebSocket(req, Callback(gen))
    }

    private fun scheduleReconnect(why: String, minDelayMs: Long = 0) = synchronized(lock) {
        if (!running) return@synchronized
        generation++
        pingJob?.cancel()
        socket?.cancel()
        socket = null
        connected = false
        val base = min(60_000L, 1_000L shl min(attempt, 6))
        attempt++
        val wait = maxOf(minDelayMs, base + Random.nextLong(0, base / 3 + 1))
        AgentState.setLink(Link.RETRYING, "$why · ${wait / 1000}초 후 다시 연결")
        reconnectJob = scope.launch {
            delay(wait)
            synchronized(lock) { if (running) connectLocked() }
        }
    }

    private fun startPings(gen: Int) {
        pingJob?.cancel()
        pingJob = scope.launch {
            while (isActive) {
                delay(PING_EVERY_MS)
                if (gen != generation) return@launch
                if (System.currentTimeMillis() - lastHeard > DEAD_AFTER_MS) {
                    scheduleReconnect("응답 없음")
                    return@launch
                }
                send(PING)
            }
        }
    }

    private fun unpaired(message: String) {
        synchronized(lock) {
            running = false
            generation++
            reconnectJob?.cancel()
            pingJob?.cancel()
            socket?.cancel()
            socket = null
            connected = false
        }
        AgentState.setLink(Link.REJECTED, message)
        listener.onUnpaired(message)
    }

    private fun handle(text: String) {
        lastHeard = System.currentTimeMillis()
        val m = runCatching { JSONObject(text) }.getOrNull() ?: return
        when (m.optString("t")) {
            "pong" -> Unit
            "welcome" -> {
                connected = true
                attempt = 0
                AgentState.setLink(Link.CONNECTED, hostOf(server))
                listener.onWelcome(m.optBoolean("paused", false))
            }
            "cmd" -> listener.onCommand(
                m.optString("id"),
                m.optString("origin", "agent"),
                m.optString("action"),
                m.optJSONObject("args") ?: JSONObject(),
            )
            "approval" -> listener.onApproval(m.optString("id"), m.optBoolean("approve", false))
            "set" -> if (m.has("paused")) listener.onConsolePaused(m.optBoolean("paused"))
            "bye" -> if (m.optString("reason") == "unpaired") unpaired("관리 페이지에서 연결을 해제했어요.")
        }
    }

    private inner class Callback(private val gen: Int) : WebSocketListener() {
        private fun current() = synchronized(lock) { running && gen == generation }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (!current()) {
                webSocket.cancel()
                return
            }
            lastHeard = System.currentTimeMillis()
            startPings(gen)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (current()) handle(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            if (!current()) return
            when (code) {
                4001 -> unpaired("이 폰의 연결이 해제됐어요 (${reason.ifBlank { "unpaired" }}).")
                4002 -> scheduleReconnect("다른 연결이 대신 붙었어요", minDelayMs = 30_000)
                else -> scheduleReconnect("연결 끊김 ($code)")
            }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            if (current()) scheduleReconnect("연결 끊김 ($code)")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            if (!current()) return
            when (response?.code) {
                401 -> unpaired("서버가 이 폰을 모른다고 해요. 관리 페이지에서 QR로 다시 연결해 주세요.")
                404 -> scheduleReconnect("서버 주소를 확인해 주세요 (404)", minDelayMs = 60_000)
                else -> scheduleReconnect(t.message?.take(60) ?: "네트워크 오류")
            }
        }
    }

    private fun hostOf(url: String) = url.substringAfter("://").substringBefore('/')

    companion object {
        private const val PING = "{\"t\":\"ping\"}"
        private const val PING_EVERY_MS = 25_000L
        private const val DEAD_AFTER_MS = 70_000L
    }
}
