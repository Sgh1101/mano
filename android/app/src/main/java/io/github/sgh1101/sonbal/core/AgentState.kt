package io.github.sgh1101.sonbal.core

import android.content.Context
import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Live status shared between the accessibility service, the notification and the app screen. */
object AgentState {
    const val TAG = "Sonbal"

    enum class Link { NOT_PAIRED, SERVICE_OFF, CONNECTING, CONNECTED, RETRYING, REJECTED }

    data class Status(
        val link: Link = Link.SERVICE_OFF,
        val detail: String = "",
        /** The owner paused AI control from the web console. */
        val consolePaused: Boolean = false,
        /** The owner paused AI control on this phone (app or notification). */
        val localPaused: Boolean = false,
        val lastAction: String = "",
    )

    private val _status = MutableStateFlow(Status())
    val status: StateFlow<Status> = _status.asStateFlow()

    fun setLink(link: Link, detail: String = "") {
        val before = _status.value
        _status.update { it.copy(link = link, detail = detail) }
        // One line per change, for `adb logcat -s Sonbal` (no secrets: the detail is a host or a reason).
        if (before.link != link || before.detail != detail) runCatching { Log.i(TAG, "link $link $detail".trim()) }
    }
    fun setConsolePaused(paused: Boolean) = _status.update { it.copy(consolePaused = paused) }
    fun setLocalPaused(paused: Boolean) = _status.update { it.copy(localPaused = paused) }
    fun setLastAction(text: String) = _status.update { it.copy(lastAction = text) }
}

/** The phone's own record of what the AI and the owner did, newest first. Kept on the phone only. */
object ActivityLog {
    data class Entry(val ts: Long, val who: String, val text: String, val ok: Boolean)

    private const val MAX = 150
    private const val KEY = "log.v1"
    private val _entries = MutableStateFlow<List<Entry>>(emptyList())
    val entries: StateFlow<List<Entry>> = _entries.asStateFlow()
    @Volatile private var loaded = false
    private val timeFmt = SimpleDateFormat("MM/dd HH:mm:ss", Locale.KOREA)

    fun load(context: Context) {
        if (loaded) return
        synchronized(this) {
            if (loaded) return
            val raw = context.getSharedPreferences("sonbal.log", Context.MODE_PRIVATE).getString(KEY, null)
            val list = mutableListOf<Entry>()
            if (raw != null) {
                runCatching {
                    val arr = JSONArray(raw)
                    for (i in 0 until arr.length()) {
                        val o = arr.getJSONObject(i)
                        list += Entry(o.getLong("ts"), o.getString("who"), o.getString("text"), o.optBoolean("ok", true))
                    }
                }
            }
            _entries.value = list
            loaded = true
        }
    }

    fun add(context: Context, who: String, text: String, ok: Boolean = true) {
        load(context)
        val next = (listOf(Entry(System.currentTimeMillis(), who, text, ok)) + _entries.value).take(MAX)
        _entries.value = next
        val arr = JSONArray()
        next.forEach { arr.put(JSONObject().put("ts", it.ts).put("who", it.who).put("text", it.text).put("ok", it.ok)) }
        context.getSharedPreferences("sonbal.log", Context.MODE_PRIVATE).edit().putString(KEY, arr.toString()).apply()
    }

    fun clear(context: Context) {
        _entries.value = emptyList()
        context.getSharedPreferences("sonbal.log", Context.MODE_PRIVATE).edit().clear().apply()
    }

    fun format(e: Entry): String = "${timeFmt.format(Date(e.ts))}  ${e.who} · ${e.text}${if (e.ok) "" else " ✕"}"
}
