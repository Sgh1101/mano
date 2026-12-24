package io.github.sgh1101.sonbal.agent

import android.accessibilityservice.AccessibilityService
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.PointF
import android.graphics.Rect
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.view.accessibility.AccessibilityWindowInfo
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.core.ActivityLog
import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.core.Settings
import io.github.sgh1101.sonbal.policy.Action
import io.github.sgh1101.sonbal.policy.Kind
import io.github.sgh1101.sonbal.policy.Redactor
import io.github.sgh1101.sonbal.policy.SafetyPolicy
import io.github.sgh1101.sonbal.policy.ScreenContext
import io.github.sgh1101.sonbal.policy.Target
import io.github.sgh1101.sonbal.policy.Text
import io.github.sgh1101.sonbal.policy.Verdict
import io.github.sgh1101.sonbal.policy.isTapLikeSwipe
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.hypot

/**
 * Runs the relay's commands on the phone, one at a time. Every AI command passes the
 * [SafetyPolicy] first; actions that need the owner are parked until an approval arrives,
 * then re-checked against the live screen before they run.
 */
class CommandExecutor(private val service: AgentService) {
    private val settings = Settings.get(service)
    private val apps = AppCatalog(service)
    private val reader = ScreenReader(service) { apps.label(it) }
    private val shots = Screenshotter(service)
    private val gestures = Gestures(service)
    val waker = ScreenWaker(service, gestures)

    private val mutex = Mutex()
    /** The latest element list each side (AI / owner console) was shown; element numbers refer to it. */
    private val snapshots = ConcurrentHashMap<String, ScreenSnapshot>()
    private val pending = ConcurrentHashMap<String, Pending>()
    /** AI actions that ran so far. A parked action is dropped if this moved on after the owner was asked. */
    private val agentActs = AtomicInteger()
    private val random = SecureRandom()
    private val clock = SimpleDateFormat("HH:mm", Locale.KOREA)

    private data class Fingerprint(
        val pkg: String, val kind: Kind, val label: String, val hint: String, val viewId: String, val cx: Int, val cy: Int,
    )

    private class Pending(
        val id: String,
        val action: String,
        val args: JSONObject,
        val target: Fingerprint?,
        val point: PointF?,
        val pkg: String,
        val title: String,
        val actsBefore: Int,
        val createdAt: Long = System.currentTimeMillis(),
    )

    // ------------------------------------------------------------------ entry points

    suspend fun handle(origin: String, action: String, args: JSONObject): JSONObject {
        if (action == "status") return ok(status())
        if (origin == AGENT && settings.paused) {
            return fail("PAUSED", "The owner paused AI control on the phone itself (Mano notification). Ask them to resume it.")
        }
        val budget = if (action == "open" || action == "wait") 22_000L else 17_000L
        return try {
            withTimeout(budget) { mutex.withLock { run(origin, action, args) } }
        } catch (e: TimeoutCancellationException) {
            fail("TIMEOUT", "The phone took too long to finish '$action'.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(AgentState.TAG, "command $action failed", e)
            fail("FAILED", "Phone error during '$action': ${e.javaClass.simpleName} ${e.message.orEmpty()}".trim())
        }
    }

    /** The owner decided on a parked action. Returns (ok, message) for the relay, or null if nothing to report. */
    suspend fun onApproval(id: String, approve: Boolean): Pair<Boolean, String>? {
        prune()
        val p = pending.remove(id)
        if (p == null) {
            return if (approve) false to "The phone has no waiting action with this id (it may have restarted). Nothing was done." else null
        }
        if (!approve) {
            record(OWNER, "거절 · ${p.title}", false)
            return null
        }
        if (System.currentTimeMillis() - p.createdAt > PENDING_TTL_MS) return false to "The approval arrived too late. Nothing was done."
        val result: Pair<Boolean, String> = try {
            withTimeout(20_000) { mutex.withLock { runApproved(p) } }
        } catch (e: TimeoutCancellationException) {
            false to "The phone timed out running the approved action."
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            false to "Phone error: ${e.javaClass.simpleName} ${e.message.orEmpty()}".trim()
        }
        record(OWNER, "승인 → ${if (result.first) "실행" else "실패"} · ${p.title}", result.first, result.second)
        return result
    }

    fun status(): JSONObject {
        val bm = service.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val pkg = reader.foregroundPackage()
        return JSONObject()
            .put("battery", bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
            .put("charging", bm.isCharging)
            .put("screenOn", waker.isScreenOn)
            .put("locked", waker.isLocked)
            .put("secureLock", waker.isSecure)
            .put("app", JSONObject().put("pkg", pkg).put("label", apps.label(pkg)))
            .put("paused", settings.paused)
            .put("consolePaused", AgentState.status.value.consolePaused)
            .put("screenshots", shots.supported)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("model", Build.MODEL)
            .put("appVersion", BuildConfig.VERSION_NAME)
    }

    fun appLabel(pkg: String): String = apps.label(pkg)

    fun foregroundPackage(): String = reader.foregroundPackage()

    // ------------------------------------------------------------------ commands

    private suspend fun run(origin: String, action: String, args: JSONObject): JSONObject = when (action) {
        "screen" -> screen(origin, args.optBoolean("screenshot", true))
        "wait" -> {
            delay(args.optLong("ms", 2_000).coerceIn(0, 10_000))
            settle()
            screen(origin, args.optBoolean("screenshot", false))
        }
        "apps" -> listApps(args.optString("query"))
        "tap" -> tap(origin, args)
        "type" -> type(origin, args)
        "scroll" -> scroll(origin, args)
        "swipe" -> swipe(origin, args)
        "key" -> key(origin, args)
        "open" -> open(origin, args)
        else -> fail("INVALID", "Unknown action '$action'.")
    }

    private suspend fun screen(origin: String, withShot: Boolean): JSONObject {
        awake()?.let { return it }
        val snap = capture(origin)
        val (shot, err) = if (withShot) shoot(snap, null) else null to null
        return ok(snap.toJson(shot, err))
    }

    private fun listApps(query: String): JSONObject {
        val arr = JSONArray()
        apps.search(query).take(150).forEach { arr.put(JSONObject().put("label", it.label).put("pkg", it.pkg)) }
        return ok(JSONObject().put("apps", arr))
    }

    private suspend fun tap(origin: String, args: JSONObject): JSONObject {
        awake()?.let { return it }
        val long = args.optBoolean("long", false)
        val fresh = capture(null)
        val el: UiElement?
        val point: PointF
        when {
            args.hasValue("element") -> {
                el = resolve(origin, args.optInt("element")).let { (e, err) -> err?.let { return it }; e!! }
                point = visibleCenter(el, fresh.viewport)
            }
            args.hasValue("x") && args.hasValue("y") -> {
                point = PointF(fresh.viewport.toRealX(args.optDouble("x")), fresh.viewport.toRealY(args.optDouble("y")))
                el = fresh.elementAt(point.x, point.y)
            }
            else -> return fail("INVALID", "Give `element` or both `x` and `y`.")
        }
        val what = describe(el, point, fresh.viewport)
        val verb = if (long) "길게 누르기" else "누르기"
        if (origin == AGENT) {
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.Tap(el?.let(::targetOf), long), contextOf(fresh)),
                "tap", args, fresh, el, point, "${appOf(fresh)}‘${el?.shownLabel?.ifBlank { null } ?: what}’ $verb")?.let { return it }
        }
        val since = System.currentTimeMillis()
        val done = performTap(el, point, long)
        record(origin, "${if (long) "길게 탭" else "탭"} $what", done)
        if (!done) return fail("FAILED", "The tap on $what was not delivered.")
        settle(since = since, reactMs = TAP_REACT_MS)
        return okWithScreen(origin, "${if (long) "Long-pressed" else "Tapped"} $what.")
    }

    private suspend fun type(origin: String, args: JSONObject): JSONObject {
        awake()?.let { return it }
        val text = args.optString("text")
        val append = args.optBoolean("append", false)
        val submit = args.optBoolean("submit", false)
        val fresh = capture(null)
        val field: AccessibilityNodeInfo
        var el: UiElement? = null
        if (args.hasValue("element")) {
            el = resolve(origin, args.optInt("element")).let { (e, err) -> err?.let { return it }; e!! }
            if (!el.isEditable) {
                return fail("NOT_INPUT", "Element ${el.index} is not a text field. Tap it first, then call type without `element`.")
            }
            field = el.node
        } else {
            field = focusedInput() ?: return fail("NO_FOCUS", "No text field is focused. Tap an input first or pass `element`.")
        }
        val target = Target(
            label = if (field.isPassword) "" else reader.labelOf(field),
            hint = hintOf(field),
            viewId = field.viewIdResourceName.orEmpty(),
            kind = Kind.INPUT,
            isPassword = field.isPassword,
        )
        val fieldName = Text.clip(Text.tidy(target.hint.ifBlank { target.label }.ifBlank { target.viewId.substringAfterLast('/') }), 40).ifBlank { "입력칸" }
        if (origin == AGENT) {
            val shown = Text.clip(Redactor.redact(text), 40)
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.TypeText(target, text, submit), contextOf(fresh)),
                "type", args, fresh, el ?: fresh.elements.firstOrNull { it.node == field }, null,
                "${appOf(fresh)}‘$fieldName’ 칸에 “$shown” 입력${if (submit) " 후 엔터" else ""}")?.let { return it }
        }
        val result = enterText(field, text, append, submit)
        record(origin, "입력 ‘$fieldName’ (${text.length}자)${if (submit) " + 엔터" else ""}", result.first)
        if (!result.first) return fail("FAILED", result.second)
        settle()
        return okWithScreen(origin, result.second)
    }

    private suspend fun scroll(origin: String, args: JSONObject): JSONObject {
        awake()?.let { return it }
        val dir = args.optString("direction")
        if (dir !in setOf("up", "down", "left", "right")) return fail("INVALID", "direction must be up, down, left or right.")
        val fresh = capture(null)
        val target: UiElement? = if (args.hasValue("element")) {
            resolve(origin, args.optInt("element")).let { (e, err) -> err?.let { return it }; e!! }
        } else {
            val cx = fresh.viewport.realW / 2
            val cy = fresh.viewport.realH / 2
            val scrollers = fresh.elements.filter { it.kind == Kind.SCROLL }
            scrollers.filter { it.bounds.contains(cx, cy) }.maxByOrNull { it.area } ?: scrollers.maxByOrNull { it.area }
        }
        if (origin == AGENT) {
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.Scroll(target?.let(::targetOf)), contextOf(fresh)),
                "scroll", args, fresh, target, null, "${appOf(fresh)}화면 스크롤")?.let { return it }
        }
        val before = fresh.signature()
        var used = false
        if (target != null && target.kind == Kind.SCROLL) {
            val id = when (dir) {
                "up" -> AccessibilityAction.ACTION_SCROLL_UP.id
                "down" -> AccessibilityAction.ACTION_SCROLL_DOWN.id
                "left" -> AccessibilityAction.ACTION_SCROLL_LEFT.id
                else -> AccessibilityAction.ACTION_SCROLL_RIGHT.id
            }
            if (target.node.actionList?.any { it.id == id } == true) used = target.node.performAction(id)
        }
        if (!used) {
            val vp = fresh.viewport
            val area = target?.let { Rect(reader.boundsOf(it)).apply { intersect(0, 0, vp.realW, vp.realH) } }
                ?.takeIf { it.width() > 40 && it.height() > 40 }
                ?: Rect(0, (vp.realH * 0.2).toInt(), vp.realW, (vp.realH * 0.85).toInt())
            val cx = area.exactCenterX()
            val cy = area.exactCenterY()
            val dx = area.width() * 0.3f
            val dy = area.height() * 0.3f
            used = when (dir) {
                "down" -> gestures.swipe(cx, cy + dy, cx, cy - dy, 350)
                "up" -> gestures.swipe(cx, cy - dy, cx, cy + dy, 350)
                "right" -> gestures.swipe(cx + dx, cy, cx - dx, cy, 300)
                else -> gestures.swipe(cx - dx, cy, cx + dx, cy, 300)
            }
        }
        record(origin, "스크롤 $dir", used)
        if (!used) return fail("FAILED", "Could not scroll $dir.")
        settle()
        val after = capture(origin)
        val moved = after.signature() != before
        return ok(
            JSONObject()
                .put("message", if (moved) "Scrolled $dir." else "Scrolled $dir but nothing moved — probably the end of the list.")
                .put("screen", after.toJson(null, null)),
        )
    }

    private suspend fun swipe(origin: String, args: JSONObject): JSONObject {
        awake()?.let { return it }
        val fresh = capture(null)
        val vp = fresh.viewport
        val x1 = vp.toRealX(args.optDouble("x1"))
        val y1 = vp.toRealY(args.optDouble("y1"))
        val x2 = vp.toRealX(args.optDouble("x2"))
        val y2 = vp.toRealY(args.optDouble("y2"))
        val el = fresh.elementAt(x1, y1)
        if (origin == AGENT) {
            val slop = SWIPE_SLOP_DP * service.resources.displayMetrics.density
            val b = el?.takeIf { it.isClickable || it.isLongClickable }?.bounds
            val tapLike = isTapLikeSwipe(x1, y1, x2, y2, slop, b?.left, b?.top ?: 0, b?.right ?: 0, b?.bottom ?: 0)
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.Swipe(el?.let(::targetOf), tapLike), contextOf(fresh)),
                "swipe", args, fresh, el, PointF(x1, y1), "${appOf(fresh)}화면 밀기${el?.let { " (‘${it.shownLabel}’)" }.orEmpty()}")?.let { return it }
        }
        val done = gestures.swipe(x1, y1, x2, y2, args.optLong("duration", 350))
        record(origin, "스와이프", done)
        if (!done) return fail("FAILED", "The swipe was not delivered.")
        settle()
        return okWithScreen(origin, "Swiped.")
    }

    private suspend fun key(origin: String, args: JSONObject): JSONObject {
        val key = args.optString("key")
        val global = when (key) {
            "back" -> AccessibilityService.GLOBAL_ACTION_BACK
            "home" -> AccessibilityService.GLOBAL_ACTION_HOME
            "recents" -> AccessibilityService.GLOBAL_ACTION_RECENTS
            "notifications" -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
            "enter" -> null
            else -> return fail("INVALID", "Unknown key '$key'.")
        }
        awake()?.let { return it }
        if (global != null) {
            val before = reader.foregroundPackage()
            val home = if (global == AccessibilityService.GLOBAL_ACTION_HOME) {
                resolveHandler(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME))
            } else null
            val since = System.currentTimeMillis()
            if (origin == AGENT) agentActs.incrementAndGet()
            val done = service.performGlobalAction(global)
            record(origin, "키 $key", done)
            if (!done) return fail("FAILED", "The $key key did not work.")
            if (global == AccessibilityService.GLOBAL_ACTION_HOME && before != home) {
                // The home screen can take a moment to come forward on slow phones.
                waitUntil(2_500) { reader.foregroundPackage().let { it.isNotEmpty() && it != before } }
            }
            settle(since = since, reactMs = KEY_REACT_MS)
            return okWithScreen(origin, "Pressed $key.")
        }
        if (Build.VERSION.SDK_INT < 30) {
            return fail("UNSUPPORTED", "The enter key needs Android 11+. Tap the on-screen search/submit button instead.")
        }
        val field = focusedInput() ?: return fail("NO_FOCUS", "No text field is focused, so there is nothing to submit.")
        if (origin == AGENT) {
            val fresh = capture(null)
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.PressKey("enter"), contextOf(fresh)),
                "key", args, fresh, fresh.elements.firstOrNull { it.node == field }, null, "${appOf(fresh)}엔터(제출)")?.let { return it }
        }
        val done = field.performAction(AccessibilityAction.ACTION_IME_ENTER.id)
        record(origin, "엔터", done)
        if (!done) return fail("FAILED", "This field does not accept enter. Tap the on-screen button instead.")
        settle()
        return okWithScreen(origin, "Pressed enter.")
    }

    private suspend fun open(origin: String, args: JSONObject): JSONObject {
        awake()?.let { return it }
        val fresh = capture(null)
        val appQuery = args.optString("app").trim()
        if (appQuery.isNotEmpty()) {
            val (app, others) = apps.find(appQuery)
            if (app == null) {
                val similar = if (others.isEmpty()) "" else " Similar: ${others.joinToString { "${it.label} (${it.pkg})" }}."
                return fail("NOT_FOUND", "No installed app matches “$appQuery”.$similar Use phone_list_apps to see what is installed.")
            }
            if (origin == AGENT) {
                gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.OpenApp(app.pkg, app.label), contextOf(fresh)),
                    "open", args, fresh, null, null, "‘${app.label}’ 앱 열기")?.let { return it }
            }
            val err = launchApp(app.pkg)
            record(origin, "앱 열기 ${app.label}", err == null)
            if (err != null) return fail("FAILED", err)
            waitForPackage(app.pkg)
            val more = if (others.isNotEmpty()) " Other matches: ${others.joinToString { "${it.label} (${it.pkg})" }}." else ""
            return okWithScreen(origin, "Opened ${app.label} (${app.pkg}).$more")
        }
        val url = args.optString("url").trim()
        if (url.isEmpty()) return fail("INVALID", "Give `app` or `url`.")
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val handler = resolveHandler(intent)
        if (origin == AGENT) {
            gate(SafetyPolicy(settings.policyConfig()).evaluate(Action.OpenUrl(url, handler, handler?.let(apps::label).orEmpty()), contextOf(fresh)),
                "open", args, fresh, null, null, "링크 열기: ${Text.clip(url, 60)}")?.let { return it }
        }
        val err = launchUrl(intent)
        record(origin, "링크 열기 ${Text.clip(url, 50)}", err == null)
        if (err != null) return fail("FAILED", err)
        settle(maxMs = 5_000, quietMs = 600)
        return okWithScreen(origin, "Opened $url.")
    }

    // ------------------------------------------------------------------ approvals

    private suspend fun gate(
        verdict: Verdict, action: String, args: JSONObject, snap: ScreenSnapshot, el: UiElement?, point: PointF?, title: String,
    ): JSONObject? = when (verdict) {
        Verdict.Allow -> {
            agentActs.incrementAndGet() // the caller runs it now
            null
        }
        is Verdict.Blocked -> {
            record(AGENT, "차단 · $title", false, verdict.reason)
            fail("BLOCKED", verdict.reason)
        }
        is Verdict.NeedsApproval -> {
            prune()
            val id = newId()
            pending[id] = Pending(
                id = id, action = action, args = args,
                target = el?.let { Fingerprint(it.pkg.ifEmpty { snap.pkg }, it.kind, it.label, it.hint, it.viewId, it.centerX, it.centerY) },
                point = point, pkg = snap.pkg, title = title, actsBefore = agentActs.get(),
            )
            snapshots[AGENT] = snap
            val highlight = el?.bounds ?: point?.let { Rect(it.x.toInt() - 48, it.y.toInt() - 48, it.x.toInt() + 48, it.y.toInt() + 48) }
            val (shot, err) = shoot(snap, highlight)
            record(AGENT, "승인 요청 (${verdict.category.korean}) · $title", true)
            JSONObject()
                .put("ok", false)
                .put("code", "APPROVAL_REQUIRED")
                .put("error", "The owner must approve this (${verdict.category.wire}): ${verdict.reason}")
                .put("approval", JSONObject().put("id", id).put("category", verdict.category.wire).put("reason", verdict.reason).put("title", title))
                .put("data", JSONObject().put("screen", snap.toJson(shot, err)))
        }
    }

    private suspend fun runApproved(p: Pending): Pair<Boolean, String> {
        // The owner approved what the screenshot showed. If the AI kept working meanwhile (quantity, address,
        // recipient…), the same button may now mean something else. Opening an app or link does not depend on it.
        if (p.action != "open" && agentActs.get() != p.actsBefore) {
            return false to "The AI did something else on the phone after asking, so the approved action was cancelled. " +
                "Nothing was done; ask again from the current screen."
        }
        waker.ensureAwake()?.let { return false to it.second }
        val snap = capture(null)
        val sameApp = p.pkg.isEmpty() || snap.pkg == p.pkg
        when (p.action) {
            "tap" -> {
                val long = p.args.optBoolean("long", false)
                val el = p.target?.let { findAgain(snap, it) }
                if (p.target != null && el == null) return false to "‘${Text.clip(p.target.label, 40)}’ is no longer on screen. Nothing was done."
                if (p.target == null && !sameApp) return false to "Another app is on screen now. Nothing was done."
                val point = el?.let { visibleCenter(it, snap.viewport) } ?: p.point ?: return false to "Nothing to tap."
                val since = System.currentTimeMillis()
                if (!performTap(el, point, long)) return false to "The tap was not delivered."
                settle(since = since, reactMs = TAP_REACT_MS)
                capture(AGENT)
                return true to "Tapped ${el?.let { "‘${it.shownLabel}’" } ?: "the approved spot"}."
            }
            "type" -> {
                val field = p.target?.let { findAgain(snap, it) }?.node ?: focusedInput()
                    ?: return false to "The text field is gone. Nothing was typed."
                if (field.isPassword) return false to "That is a password field; the AI never types passwords."
                val r = enterText(field, p.args.optString("text"), p.args.optBoolean("append"), p.args.optBoolean("submit"))
                settle()
                capture(AGENT)
                return r
            }
            "key" -> {
                if (Build.VERSION.SDK_INT < 30) return false to "Enter needs Android 11+."
                if (!sameApp) return false to "Another app is on screen now. Nothing was done."
                val field = focusedInput() ?: return false to "No text field is focused any more."
                val done = field.performAction(AccessibilityAction.ACTION_IME_ENTER.id)
                settle()
                capture(AGENT)
                return done to if (done) "Pressed enter." else "Enter did not work."
            }
            "swipe" -> {
                if (!sameApp) return false to "Another app is on screen now. Nothing was done."
                val vp = snap.viewport
                val a = p.args
                if (p.target != null) {
                    val el = findAgain(snap, p.target)
                    if (el == null || !el.bounds.contains(vp.toRealX(a.optDouble("x1")).toInt(), vp.toRealY(a.optDouble("y1")).toInt())) {
                        return false to "‘${Text.clip(p.target.label, 40)}’ is no longer in the same place. Nothing was done."
                    }
                }
                val done = gestures.swipe(
                    vp.toRealX(a.optDouble("x1")), vp.toRealY(a.optDouble("y1")),
                    vp.toRealX(a.optDouble("x2")), vp.toRealY(a.optDouble("y2")), a.optLong("duration", 350),
                )
                settle()
                capture(AGENT)
                return done to if (done) "Swiped." else "The swipe was not delivered."
            }
            "open" -> {
                val app = p.args.optString("app").trim()
                val err = if (app.isNotEmpty()) {
                    val found = apps.find(app).first ?: return false to "The app is not installed any more."
                    launchApp(found.pkg).also { if (it == null) waitForPackage(found.pkg) }
                } else {
                    launchUrl(Intent(Intent.ACTION_VIEW, Uri.parse(p.args.optString("url"))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        .also { settle(maxMs = 5_000, quietMs = 600) }
                }
                capture(AGENT)
                return (err == null) to (err ?: "Opened.")
            }
            "scroll" -> return false to "Scrolling never needs approval."
        }
        return false to "Unknown action."
    }

    /** Finds the element an approval was about in a new capture: same app, kind and text, nearest position. */
    private fun findAgain(snap: ScreenSnapshot, f: Fingerprint): UiElement? {
        val candidates = snap.elements.filter { e ->
            e.kind == f.kind && (f.pkg.isEmpty() || e.pkg.isEmpty() || e.pkg == f.pkg) &&
                (f.viewId.isEmpty() || e.viewId.isEmpty() || e.viewId == f.viewId) &&
                when {
                    f.kind == Kind.INPUT -> f.hint.isEmpty() || e.hint == f.hint
                    f.label.isNotEmpty() -> Text.compact(e.label) == Text.compact(f.label)
                    else -> f.viewId.isNotEmpty()
                }
        }
        val best = candidates.minByOrNull { hypot((it.centerX - f.cx).toDouble(), (it.centerY - f.cy).toDouble()) } ?: return null
        val dist = hypot((best.centerX - f.cx).toDouble(), (best.centerY - f.cy).toDouble())
        val limit = if (f.label.isEmpty() && f.kind != Kind.INPUT) 80.0 else snap.viewport.realH * 0.4
        return if (dist <= limit) best else null
    }

    private fun prune() {
        val now = System.currentTimeMillis()
        pending.values.removeAll { now - it.createdAt > PENDING_TTL_MS }
    }

    private fun newId(): String {
        val alphabet = "abcdefghijkmnpqrstuvwxyz23456789"
        return (1..12).map { alphabet[random.nextInt(alphabet.length)] }.joinToString("")
    }

    // ------------------------------------------------------------------ helpers

    private suspend fun awake(): JSONObject? = waker.ensureAwake()?.let { (code, msg) -> fail(code, msg) }

    private suspend fun capture(origin: String?): ScreenSnapshot {
        var snap = withContext(Dispatchers.Default) { reader.capture() }
        if (snap.elements.isEmpty() || (snap.truncated && snap.elements.size < 20)) {
            // Usually a window transition: the previous app is still listed on top, or the new one is
            // too busy drawing to answer in time (reads then take seconds instead of milliseconds).
            // Look once more and keep the fuller read. Big screens that are cut short by size are not retried.
            delay(600)
            val again = withContext(Dispatchers.Default) { reader.capture() }
            if (again.elements.size >= snap.elements.size) snap = again
        }
        if (origin != null) snapshots[origin] = snap
        return snap
    }

    private suspend fun shoot(snap: ScreenSnapshot, highlight: Rect?): Pair<String?, String?> =
        when (val s = shots.capture(snap.viewport, snap.masks, highlight)) {
            is Screenshotter.Shot.Ok -> s.base64 to null
            is Screenshotter.Shot.Failed -> null to s.reason
        }

    private suspend fun okWithScreen(origin: String, message: String): JSONObject {
        val after = capture(origin)
        return ok(JSONObject().put("message", message).put("screen", after.toJson(null, null)))
    }

    /** Element N from the list [origin] last received, re-checked against the live screen. */
    private fun resolve(origin: String, index: Int): Pair<UiElement?, JSONObject?> {
        val snap = snapshots[origin] ?: return null to fail("STALE", "No element list yet. Call phone_screen first.")
        val el = snap.elements.getOrNull(index - 1)
            ?: return null to fail("NOT_FOUND", "There is no element $index (the latest list has 1–${snap.elements.size}). Call phone_screen again.")
        reader.staleReason(el)?.let { why ->
            return null to fail("STALE", "Element $index ${why}. The screen changed; call phone_screen and use the new numbers.")
        }
        return el to null
    }

    private fun visibleCenter(el: UiElement, vp: Viewport): PointF {
        val b = Rect(reader.boundsOf(el))
        if (!b.intersect(0, 0, vp.realW, vp.realH)) b.set(el.bounds)
        return PointF(b.exactCenterX(), b.exactCenterY())
    }

    private suspend fun performTap(el: UiElement?, point: PointF, long: Boolean): Boolean {
        if (gestures.tap(point.x, point.y, long)) return true
        val node = el?.node ?: return false
        return node.performAction(if (long) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK)
    }

    private fun enterText(field: AccessibilityNodeInfo, text: String, append: Boolean, submit: Boolean): Pair<Boolean, String> {
        val showingHint = Build.VERSION.SDK_INT >= 26 && field.isShowingHintText
        val existing = if (field.isPassword || showingHint) "" else field.text?.toString().orEmpty()
        val wanted = if (append) existing + text else text
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, wanted) }
        var done = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        if (!done) done = paste(field, text, replace = !append)
        if (!done) return false to "This field did not accept text."
        var message = "Typed ${text.length} characters."
        if (submit) {
            message += if (Build.VERSION.SDK_INT >= 30 && field.performAction(AccessibilityAction.ACTION_IME_ENTER.id)) {
                " Pressed enter."
            } else {
                " (Enter is not available here; tap the search/submit button.)"
            }
        }
        if (!field.isPassword && runCatching { field.refresh() }.getOrDefault(false)) {
            val now = field.text?.toString().orEmpty()
            if (!submit && now != wanted && !(Build.VERSION.SDK_INT >= 26 && field.isShowingHintText)) {
                message += " The field now shows “${Text.clip(Redactor.redact(now), 60)}”."
            }
        }
        return true to message
    }

    private fun paste(field: AccessibilityNodeInfo, text: String, replace: Boolean): Boolean {
        val cm = service.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        cm.setPrimaryClip(ClipData.newPlainText("sonbal", text))
        field.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        if (replace) {
            val len = field.text?.length ?: 0
            val sel = Bundle().apply {
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, len)
            }
            field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
        }
        val done = field.performAction(AccessibilityNodeInfo.ACTION_PASTE)
        if (Build.VERSION.SDK_INT >= 28) runCatching { cm.clearPrimaryClip() }
        return done
    }

    private fun focusedInput(): AccessibilityNodeInfo? {
        val roots = runCatching {
            service.windows.filter { it.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD }.sortedByDescending { it.layer }.mapNotNull { it.root }
        }.getOrNull().orEmpty() + listOfNotNull(runCatching { service.rootInActiveWindow }.getOrNull())
        for (r in roots) {
            val f = runCatching { r.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull()
            if (f != null && f.isEditable) return f
        }
        return null
    }

    private fun hintOf(n: AccessibilityNodeInfo): String {
        if (Build.VERSION.SDK_INT < 26) return ""
        val h = n.hintText?.toString().orEmpty()
        if (h.isNotBlank()) return Text.tidy(h)
        return if (n.isShowingHintText) Text.tidy(n.text?.toString().orEmpty()) else ""
    }

    private fun launchApp(pkg: String): String? {
        val intent = service.packageManager.getLaunchIntentForPackage(pkg)
            ?: return "$pkg has no launcher screen."
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        return try {
            service.startActivity(intent)
            null
        } catch (e: Exception) {
            "Could not open $pkg: ${e.message}"
        }
    }

    private fun launchUrl(intent: Intent): String? = try {
        service.startActivity(intent)
        null
    } catch (e: ActivityNotFoundException) {
        "No app on the phone can open this link."
    } catch (e: Exception) {
        "Could not open the link: ${e.message}"
    }

    private fun resolveHandler(intent: Intent): String? {
        val pm = service.packageManager
        val ri = if (Build.VERSION.SDK_INT >= 33) {
            pm.resolveActivity(intent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
        }
        return ri?.activityInfo?.packageName?.takeIf { it != "android" }
    }

    private suspend fun waitUntil(maxMs: Long, condition: () -> Boolean) {
        val end = System.currentTimeMillis() + maxMs
        while (System.currentTimeMillis() < end && !condition()) delay(100)
    }

    private suspend fun waitForPackage(pkg: String) {
        val end = System.currentTimeMillis() + 6_000
        while (System.currentTimeMillis() < end && reader.foregroundPackage() != pkg) delay(150)
        settle(maxMs = 3_000, quietMs = 500)
    }

    /**
     * Waits until the screen stops changing (no accessibility events for [quietMs]), at most [maxMs].
     * With [since] (the moment of the action), first gives the UI up to [reactMs] to start reacting,
     * so a slow transition is not mistaken for a quiet screen.
     */
    private suspend fun settle(maxMs: Long = 2_500, quietMs: Long = 400, since: Long = 0L, reactMs: Long = 0L) {
        val start = System.currentTimeMillis()
        delay(250)
        while (service.lastEventAt <= since && System.currentTimeMillis() - start < reactMs) delay(50)
        while (System.currentTimeMillis() - start < maxMs) {
            if (System.currentTimeMillis() - service.lastEventAt >= quietMs) return
            delay(80)
        }
    }

    private fun targetOf(e: UiElement) = Target(label = e.label, hint = e.hint, viewId = e.viewId, kind = e.kind, isPassword = e.isPassword)

    private fun contextOf(s: ScreenSnapshot) = ScreenContext(s.pkg, s.appLabel, s.texts)

    private fun appOf(s: ScreenSnapshot) = if (s.appLabel.isNotBlank()) "${s.appLabel} · " else ""

    private fun describe(el: UiElement?, p: PointF, vp: Viewport): String {
        val pos = "(${vp.toVirtual(p.x.toInt())},${vp.toVirtual(p.y.toInt())})"
        if (el == null) return pos
        val label = el.shownLabel
        return if (label.isEmpty()) "#${el.index} $pos" else "#${el.index} “$label”"
    }

    private fun record(origin: String, text: String, ok: Boolean, detail: String? = null) {
        val who = if (origin == AGENT) "AI" else "주인"
        ActivityLog.add(service, who, text + (detail?.let { " — ${Text.clip(it, 80)}" } ?: ""), ok)
        AgentState.setLastAction("$who · $text · ${clock.format(Date())}")
    }

    private fun JSONObject.hasValue(key: String) = has(key) && !isNull(key)

    companion object {
        const val AGENT = "agent"
        const val OWNER = "owner"
        /** Moving less than this still clicks (Android's touch slop is 8dp; this leaves a margin). */
        private const val SWIPE_SLOP_DP = 24f
        private const val PENDING_TTL_MS = 6 * 60 * 1000L
        /** How long a tap or key may take before the screen starts to change (slow phones, page loads). */
        private const val TAP_REACT_MS = 900L
        private const val KEY_REACT_MS = 1_500L

        fun ok(data: JSONObject) = JSONObject().put("ok", true).put("data", data)

        fun fail(code: String, error: String) = JSONObject().put("ok", false).put("code", code).put("error", error)
    }
}
