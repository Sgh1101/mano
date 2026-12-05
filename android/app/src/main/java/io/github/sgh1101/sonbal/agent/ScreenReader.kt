package io.github.sgh1101.sonbal.agent

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import io.github.sgh1101.sonbal.BuildConfig
import io.github.sgh1101.sonbal.core.AgentState
import io.github.sgh1101.sonbal.policy.Kind
import io.github.sgh1101.sonbal.policy.Redactor
import io.github.sgh1101.sonbal.policy.Text
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * The coordinate space the AI sees: the real screen scaled so its long edge is at most 1280 px.
 * Element coordinates and screenshots both use it, so the AI can read positions off the image.
 */
data class Viewport(val realW: Int, val realH: Int) {
    val scale: Double = min(1.0, MAX_EDGE / max(realW, realH).toDouble())
    val w: Int = (realW * scale).roundToInt().coerceAtLeast(1)
    val h: Int = (realH * scale).roundToInt().coerceAtLeast(1)

    fun toVirtual(px: Int): Int = (px * scale).roundToInt()
    fun toRealX(x: Double): Float = (x / scale).coerceIn(0.0, (realW - 1).toDouble()).toFloat()
    fun toRealY(y: Double): Float = (y / scale).coerceIn(0.0, (realH - 1).toDouble()).toFloat()
    fun toVirtual(r: Rect): Rect = Rect(toVirtual(r.left), toVirtual(r.top), toVirtual(r.right), toVirtual(r.bottom))

    companion object {
        const val MAX_EDGE = 1280.0
    }
}

/** One numbered element in the list the AI receives. Bounds are real screen pixels. */
class UiElement(
    val index: Int,
    val kind: Kind,
    /** Own text plus text merged from plain-text children. Raw: redact before sending. */
    val label: String,
    /** The node's own text/description, without merged children. */
    val ownText: String,
    val hint: String,
    val viewId: String,
    val pkg: String,
    val bounds: Rect,
    val node: AccessibilityNodeInfo,
    val flags: String,
    val isPassword: Boolean,
    val isEditable: Boolean,
    val isClickable: Boolean,
    val isLongClickable: Boolean,
) {
    val centerX: Int get() = bounds.centerX()
    val centerY: Int get() = bounds.centerY()
    val area: Long get() = bounds.width().toLong() * bounds.height().toLong()
    val shownLabel: String get() = Text.clip(Text.tidy(Redactor.redact(label.ifBlank { hint })), 60)
}

class ScreenSnapshot(
    val pkg: String,
    val appLabel: String,
    val viewport: Viewport,
    val elements: List<UiElement>,
    val more: Int,
    /** Every text seen on screen (raw), for the safety policy. */
    val texts: List<String>,
    val keyboard: Boolean,
    /** Rects (real px) to black out in screenshots: password fields and redacted numbers. */
    val masks: List<Rect>,
    /** Reading stopped at the time or node budget, so elements may be missing. */
    val truncated: Boolean = false,
) {
    /** The smallest element containing a point (real px). Plain text counts, so the policy sees what was hit. */
    fun elementAt(x: Float, y: Float): UiElement? =
        elements.filter { it.kind != Kind.SCROLL && it.bounds.contains(x.toInt(), y.toInt()) }.minByOrNull { it.area }

    fun signature(): String = elements.joinToString("|") { "${it.kind}:${it.label}:${it.centerX / 8},${it.centerY / 8}" }

    fun toJson(shot: String?, shotErr: String?, note: String? = null): JSONObject {
        val els = JSONArray()
        for (e in elements) {
            val o = JSONObject()
                .put("i", e.index)
                .put("k", kindCode(e.kind))
                .put("x", viewport.toVirtual(e.centerX))
                .put("y", viewport.toVirtual(e.centerY))
            val text = if (e.isPassword) "" else Text.clip(Text.tidy(Redactor.redact(e.label)), 120)
            if (text.isNotEmpty()) o.put("t", text)
            if (e.kind == Kind.INPUT && e.hint.isNotBlank()) o.put("h", Text.clip(Text.tidy(e.hint), 80))
            if (e.kind == Kind.SCROLL) {
                o.put("w", viewport.toVirtual(e.bounds.width()))
                o.put("hh", viewport.toVirtual(e.bounds.height()))
            }
            if (e.flags.isNotEmpty()) o.put("f", e.flags)
            els.put(o)
        }
        val out = JSONObject()
            .put("app", JSONObject().put("pkg", pkg).put("label", appLabel))
            .put("w", viewport.w)
            .put("h", viewport.h)
            .put("kb", keyboard)
            .put("els", els)
        if (more > 0) out.put("more", more)
        if (shot != null) out.put("shot", shot)
        if (shotErr != null) out.put("shotErr", shotErr)
        val n = note ?: when {
            elements.isEmpty() && truncated -> "This screen is slow to read; nothing was read in time. Use the screenshot and x,y taps, or try again."
            elements.isEmpty() -> "No readable elements (a game, video or protected screen?). Use the screenshot and x,y taps."
            truncated -> "Only part of this screen could be read in time; some elements may be missing. Check the screenshot."
            else -> null
        }
        if (n != null) out.put("note", n)
        return out
    }

    companion object {
        fun kindCode(k: Kind): String = when (k) {
            Kind.BUTTON -> "btn"
            Kind.INPUT -> "in"
            Kind.CHECKBOX -> "chk"
            Kind.SWITCH -> "sw"
            Kind.RADIO -> "radio"
            Kind.IMAGE -> "img"
            Kind.ITEM -> "item"
            Kind.SCROLL -> "scroll"
            Kind.TEXT, Kind.NONE -> "text"
        }
    }
}

/**
 * Turns the accessibility tree into a short numbered list: buttons, inputs, toggles, scroll areas
 * and stray text, each with a centre point. Text inside a button is merged into the button.
 */
class ScreenReader(private val service: AccessibilityService, private val appLabel: (String) -> String) {

    fun viewport(): Viewport {
        val dm = service.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        val display = dm.getDisplay(Display.DEFAULT_DISPLAY)
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        display?.getRealMetrics(metrics)
        val w = if (metrics.widthPixels > 0) metrics.widthPixels else service.resources.displayMetrics.widthPixels
        val h = if (metrics.heightPixels > 0) metrics.heightPixels else service.resources.displayMetrics.heightPixels
        return Viewport(w, h)
    }

    /** The package of the window the user is looking at. */
    fun foregroundPackage(): String = runCatching { service.rootInActiveWindow?.packageName?.toString() }.getOrNull().orEmpty()

    fun capture(): ScreenSnapshot {
        val vp = viewport()
        val screen = Rect(0, 0, vp.realW, vp.realH)
        val windows = runCatching { service.windows }.getOrNull().orEmpty()
        val keyboardRects = windows.filter { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }.map { w -> Rect().also { w.getBoundsInScreen(it) } }
        val chosen = chooseWindows(windows, screen)

        val walk = Walk(screen, System.currentTimeMillis() + TIME_BUDGET_MS)
        var pkg = ""
        val covered = mutableListOf<Rect>()
        covered += keyboardRects
        if (chosen.isEmpty()) {
            service.rootInActiveWindow?.let { root ->
                pkg = root.packageName?.toString().orEmpty()
                walk.window(root, screen, covered.toList())
            }
        } else {
            for (w in chosen) { // top-most first
                val root = runCatching { w.root }.getOrNull() ?: continue
                val wb = Rect().also { w.getBoundsInScreen(it) }
                if (!wb.intersect(screen)) continue
                if (Build.VERSION.SDK_INT >= 24) w.title?.toString()?.takeIf { it.isNotBlank() }?.let { walk.texts += it }
                walk.window(root, wb, covered.toList())
                if (pkg.isEmpty() && w.type == AccessibilityWindowInfo.TYPE_APPLICATION) pkg = root.packageName?.toString().orEmpty()
                covered += wb
            }
            if (pkg.isEmpty()) pkg = foregroundPackage()
        }

        // Keep every actionable element before plain text, then restore on-screen order.
        val all = walk.out
        val keep = if (all.size <= MAX_ELEMENTS) all else {
            val actionable = all.filter { it.kind != Kind.TEXT }
            val text = all.filter { it.kind == Kind.TEXT }
            val chosenSet = (actionable.take(MAX_ELEMENTS) + text.take(max(0, MAX_ELEMENTS - actionable.size))).toHashSet()
            all.filter { it in chosenSet }
        }
        val elements = keep.mapIndexed { i, b -> b.build(i + 1) }
        val masks = elements.filter { it.isPassword || (it.label.isNotEmpty() && Redactor.redact(it.label) != it.label) }.map { Rect(it.bounds) }
        return ScreenSnapshot(
            pkg = pkg,
            appLabel = if (pkg.isEmpty()) "" else appLabel(pkg),
            viewport = vp,
            elements = elements,
            more = all.size - keep.size,
            texts = walk.texts.take(MAX_TEXTS),
            keyboard = keyboardRects.isNotEmpty(),
            masks = masks,
            truncated = walk.truncated,
        ).also {
            if (BuildConfig.DEBUG) {
                Log.d(AgentState.TAG, "capture $pkg windows=${chosen.size} nodes=${walk.visited} els=${elements.size} " +
                    "ms=${System.currentTimeMillis() - walk.started} truncated=${walk.truncated}")
            }
        }
    }

    /** The label a node would get in a fresh capture, used to check an element has not changed. */
    fun labelOf(node: AccessibilityNodeInfo): String {
        val b = Builder(node, Kind.BUTTON, Rect(), ownLabel(node), "")
        val walk = Walk(Rect(0, 0, Int.MAX_VALUE / 2, Int.MAX_VALUE / 2), System.currentTimeMillis() + 400)
        for (i in 0 until node.childCount) {
            val c = runCatching { node.getChild(i) }.getOrNull() ?: continue
            walk.mergeOnly(c, b, 1)
        }
        return b.label()
    }

    /**
     * Re-reads an element from an earlier list. Returns null if it still shows the same thing,
     * or a reason it can no longer be trusted (gone, hidden, or now showing different text).
     */
    fun staleReason(e: UiElement): String? {
        val n = e.node
        if (!runCatching { n.refresh() }.getOrDefault(false)) return "is no longer on screen"
        if (!n.isVisibleToUser) return "is no longer visible"
        if (e.isPassword) return null
        val own = ownLabel(n)
        if (own != e.ownText) return "changed from \"${Text.clip(e.ownText, 40)}\" to \"${Text.clip(own, 40)}\""
        if (e.ownText.isEmpty() && e.label.isNotEmpty()) {
            val now = Text.compact(labelOf(n))
            val was = Text.compact(e.label)
            if (now != was && !now.contains(was) && !was.contains(now)) return "now shows different text"
        }
        return null
    }

    /** Current on-screen bounds of an element (real px), refreshed. */
    fun boundsOf(e: UiElement): Rect = Rect().also { e.node.getBoundsInScreen(it) }

    private fun chooseWindows(windows: List<AccessibilityWindowInfo>, screen: Rect): List<AccessibilityWindowInfo> {
        val usable = windows.filter { w ->
            when (w.type) {
                AccessibilityWindowInfo.TYPE_APPLICATION -> true
                AccessibilityWindowInfo.TYPE_SYSTEM -> {
                    // Notification shade, permission dialogs; not the thin status or navigation bars.
                    val r = Rect().also { w.getBoundsInScreen(it) }
                    r.height() >= screen.height() / 4 && r.width() >= screen.width() / 2
                }
                else -> false
            }
        }
        if (usable.isEmpty()) return emptyList()
        val active = usable.firstOrNull { it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            ?: usable.firstOrNull { it.isFocused }
            ?: usable.maxByOrNull { it.layer }
        val floor = active?.layer ?: Int.MIN_VALUE
        return usable.filter { it.layer >= floor }.sortedByDescending { it.layer }
    }

    private fun ownLabel(n: AccessibilityNodeInfo): String {
        val text = n.text?.toString()?.let(Text::tidy).orEmpty()
        val desc = n.contentDescription?.toString()?.let(Text::tidy).orEmpty()
        val state = if (Build.VERSION.SDK_INT >= 30) n.stateDescription?.toString()?.let(Text::tidy).orEmpty() else ""
        val showingHint = Build.VERSION.SDK_INT >= 26 && n.isShowingHintText
        val parts = mutableListOf<String>()
        if (text.isNotEmpty() && !showingHint && !n.isPassword) parts += text
        if (desc.isNotEmpty() && !parts.any { it.contains(desc) || desc.contains(it) }) parts += desc
        if (state.isNotEmpty() && n.isCheckable.not()) parts += state
        return parts.joinToString(" ")
    }

    private fun hintOf(n: AccessibilityNodeInfo): String {
        val hint = if (Build.VERSION.SDK_INT >= 26) n.hintText?.toString().orEmpty() else ""
        if (hint.isNotBlank()) return Text.tidy(hint)
        if (Build.VERSION.SDK_INT >= 26 && n.isShowingHintText) return Text.tidy(n.text?.toString().orEmpty())
        return ""
    }

    private fun kindOf(n: AccessibilityNodeInfo): Kind? {
        val cls = n.className?.toString().orEmpty()
        val clickable = n.isClickable || hasClickAction(n)
        return when {
            n.isEditable -> Kind.INPUT
            n.isCheckable -> when {
                cls.contains("Switch") || cls.contains("Toggle") -> Kind.SWITCH
                cls.contains("Radio") -> Kind.RADIO
                else -> Kind.CHECKBOX
            }
            n.isScrollable && !clickable -> Kind.SCROLL
            clickable || n.isLongClickable -> when {
                cls.endsWith("ImageButton") || (cls.endsWith("ImageView") && n.text.isNullOrBlank()) -> Kind.IMAGE
                n.collectionItemInfo != null -> Kind.ITEM
                else -> Kind.BUTTON
            }
            else -> null
        }
    }

    private fun hasClickAction(n: AccessibilityNodeInfo): Boolean =
        n.actionList?.any { it.id == AccessibilityNodeInfo.ACTION_CLICK } == true

    private inner class Builder(
        val node: AccessibilityNodeInfo,
        val kind: Kind,
        val bounds: Rect,
        own: String,
        val hint: String,
    ) {
        private val ownText = own
        private val parts = mutableListOf<String>().apply { if (own.isNotEmpty()) add(own) }
        private var length = own.length

        fun merge(text: String) {
            if (length >= 160 || text.isEmpty() || parts.any { it == text }) return
            parts += text
            length += text.length + 1
        }

        fun label(): String = parts.joinToString(" ")

        fun build(index: Int): UiElement {
            val n = node
            val flags = buildString {
                if (n.isEditable && n.isFocused) append('F')
                if (n.isCheckable && n.isChecked) append('C')
                if (n.isSelected) append('S')
                if (!n.isEnabled) append('D')
                if (n.isPassword) append('P')
                if (n.isLongClickable && !n.isClickable && !hasClickAction(n)) append('L')
            }
            return UiElement(
                index = index,
                kind = kind,
                label = if (n.isPassword) "" else label(),
                ownText = if (n.isPassword) "" else ownText,
                hint = hint,
                viewId = n.viewIdResourceName.orEmpty(),
                pkg = n.packageName?.toString().orEmpty(),
                bounds = bounds,
                node = n,
                flags = flags,
                isPassword = n.isPassword,
                isEditable = n.isEditable,
                isClickable = n.isClickable || hasClickAction(n),
                isLongClickable = n.isLongClickable,
            )
        }
    }

    private inner class Walk(private val screen: Rect, private val deadline: Long) {
        val out = mutableListOf<Builder>()
        val texts = mutableListOf<String>()
        val started = System.currentTimeMillis()
        var visited = 0
            private set
        var truncated = false
            private set
        private var windowBounds = screen
        private var covered: List<Rect> = emptyList()

        fun window(root: AccessibilityNodeInfo, bounds: Rect, coveredByHigher: List<Rect>) {
            windowBounds = bounds
            covered = coveredByHigher
            visit(root, null, 0)
        }

        private fun budgetLeft(): Boolean {
            if (visited < MAX_NODES && System.currentTimeMillis() < deadline) return true
            truncated = true
            return false
        }

        private fun hidden(r: Rect) = covered.any { it.contains(r.centerX(), r.centerY()) }

        private fun visit(n: AccessibilityNodeInfo, parent: Builder?, depth: Int) {
            if (depth > MAX_DEPTH || !budgetLeft()) return
            visited++
            if (!n.isVisibleToUser) return
            val r = Rect().also { n.getBoundsInScreen(it) }
            val onScreen = r.intersect(windowBounds) && r.width() > 2 && r.height() > 2 && !hidden(r)

            val own = ownLabel(n)
            if (own.isNotEmpty() && texts.size < MAX_TEXTS) texts += own
            val hint = hintOf(n)
            if (hint.isNotEmpty() && texts.size < MAX_TEXTS) texts += hint

            val kind = kindOf(n)
            var nextParent = parent
            if (kind != null && onScreen) {
                val huge = r.width().toLong() * r.height() > screen.width().toLong() * screen.height() / 2
                when {
                    kind == Kind.SCROLL -> {
                        out += Builder(n, kind, r, own, "")
                        nextParent = null // children are listed on their own
                    }
                    huge && kind != Kind.INPUT -> {
                        if (own.isNotEmpty()) out += Builder(n, kind, r, own, "")
                        nextParent = null // a full-screen touch area: don't swallow everything inside it
                    }
                    else -> {
                        val b = Builder(n, kind, r, own, if (kind == Kind.INPUT) hint else "")
                        out += b
                        nextParent = b
                    }
                }
            } else if (own.isNotEmpty() && onScreen) {
                if (parent != null) parent.merge(own) else out += Builder(n, Kind.TEXT, r, own, "")
            }

            for (i in 0 until n.childCount) {
                val c = runCatching { n.getChild(i) }.getOrNull() ?: continue
                visit(c, nextParent, depth + 1)
            }
        }

        /** Collects plain text under [b] the same way [visit] would, without listing anything. */
        fun mergeOnly(n: AccessibilityNodeInfo, b: Builder, depth: Int) {
            if (depth > 12 || !budgetLeft()) return
            visited++
            if (!n.isVisibleToUser) return
            if (kindOf(n) != null) return // nested buttons keep their own text
            val own = ownLabel(n)
            if (own.isNotEmpty()) b.merge(own)
            for (i in 0 until n.childCount) {
                val c = runCatching { n.getChild(i) }.getOrNull() ?: continue
                mergeOnly(c, b, depth + 1)
            }
        }
    }

    companion object {
        const val MAX_ELEMENTS = 250
        const val MAX_TEXTS = 800
        const val MAX_NODES = 6000
        const val MAX_DEPTH = 80
        const val TIME_BUDGET_MS = 2500L
    }
}
