package io.github.sgh1101.sonbal.ui

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView

/**
 * Colours shared with the web console (server/public/assets/app.css), light and dark.
 * Call [Palette.apply] before building views.
 */
internal object Palette {
    var dark = false
        private set
    var bg = 0; var card = 0; var sunken = 0; var ink = 0; var muted = 0; var line = 0; var lineStrong = 0
    var primary = 0; var onPrimary = 0; var accent = 0; var green = 0; var amber = 0; var red = 0; var blue = 0; var gray = 0

    @Suppress("UNUSED_PARAMETER")
    fun apply(context: Context) {
        // Always dark, with Apple's dark system colours (matches the web console).
        dark = true
        fun c(hex: String) = Color.parseColor(hex)
        bg = c("#000000")
        card = c("#1C1C1E")
        sunken = c("#2C2C2E")
        ink = c("#F5F5F7")
        muted = c("#8E8E93")
        line = c("#2C2C2E")
        lineStrong = c("#3A3A3C")
        primary = c("#0091FF")
        onPrimary = c("#FFFFFF")
        accent = c("#0091FF")
        green = c("#30D158")
        amber = c("#FF9230")
        red = c("#FF4245")
        blue = accent
        gray = c("#636366")
    }

    /**
     * The page background, like a wallpaper: indigo, blue and purple light (iOS 26 system colours) under a
     * dimming layer, so the translucent cards on top stay legible (Apple HIG › Materials).
     */
    fun backdrop(): android.graphics.drawable.Drawable {
        fun glow(color: String, cx: Float, cy: Float, radius: Float) = GradientDrawable().apply {
            gradientType = GradientDrawable.RADIAL_GRADIENT
            setGradientCenter(cx, cy)
            gradientRadius = radius
            colors = intArrayOf(Color.parseColor(color), Color.TRANSPARENT)
        }
        return android.graphics.drawable.LayerDrawable(
            arrayOf(
                GradientDrawable().apply { setColor(Color.parseColor("#0B0D1F")) },
                glow("#B36D7CFF", 0.15f, 0.08f, 1100f),
                glow("#99FF375F", 0.95f, 0.02f, 800f),
                glow("#990091FF", 0.75f, 0.45f, 1200f),
                glow("#80DB34F2", 0.10f, 0.75f, 1100f),
                GradientDrawable().apply { setColor(Color.parseColor("#59000000")) }, // 35% dimming
            ),
        )
    }

    /** The colour at low opacity: badge and status-orb backgrounds. */
    fun soft(color: Int, alpha: Int = if (dark) 46 else 30): Int = Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
}

internal val BOLD: Typeface = Typeface.create("sans-serif", Typeface.BOLD)
internal val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

internal fun Context.dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

internal fun Context.rounded(color: Int, radiusDp: Int, strokeColor: Int? = null): GradientDrawable =
    GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radiusDp).toFloat()
        if (strokeColor != null) setStroke(dp(1), strokeColor)
    }

internal fun Context.column(padDp: Int = 0): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    setPadding(dp(padDp), dp(padDp), dp(padDp), dp(padDp))
}

internal fun Context.row(): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
}

internal fun Context.card(): LinearLayout = column(18).apply {
    // Translucent "material" card with a hairline rim light.
    background = rounded(Palette.soft(Palette.card, 150), 22, Color.parseColor("#29FFFFFF"))
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        bottomMargin = dp(14)
    }
}

internal fun Context.text(s: CharSequence, sizeSp: Float = 15f, color: Int = Palette.ink, bold: Boolean = false): TextView =
    TextView(this).apply {
        text = s
        textSize = sizeSp
        setTextColor(color)
        setLineSpacing(0f, 1.2f)
        if (bold) typeface = BOLD
    }

/** Card heading: an optional small label above a bold title. */
internal fun Context.title(s: String, eyebrow: String? = null): View {
    val t = text(s, 17f, Palette.ink, bold = true).apply { letterSpacing = -0.02f }
    if (eyebrow == null) return t.apply { setPadding(0, 0, 0, dp(10)) }
    return column().apply {
        setPadding(0, 0, 0, dp(10))
        addView(text(eyebrow, 12f, Palette.muted).apply { typeface = MEDIUM })
        addView(t)
    }
}

internal fun Context.muted(s: CharSequence): TextView = text(s, 13f, Palette.muted)

internal fun Context.button(label: String, primary: Boolean = false, onClick: (View) -> Unit): Button =
    Button(this).apply {
        text = label
        isAllCaps = false
        textSize = 14f
        typeface = MEDIUM
        stateListAnimator = null
        minHeight = dp(44)
        minimumHeight = dp(44)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(16), 0, dp(16), 0)
        val fill = Palette.primary
        setTextColor(if (primary) Palette.onPrimary else Palette.ink)
        background = RippleDrawable(
            ColorStateList.valueOf(Palette.soft(if (primary) Palette.onPrimary else Palette.ink, 40)),
            rounded(if (primary) fill else Color.parseColor("#1FFFFFFF"), 99),
            null,
        )
        setOnClickListener(onClick)
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(10)
            marginEnd = dp(8)
        }
    }

private fun tints(on: Int, offThumb: Int, offTrack: Int): Pair<ColorStateList, ColorStateList> {
    val states = arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf())
    val thumb = ColorStateList(states, intArrayOf(on, offThumb))
    val track = ColorStateList(states, intArrayOf(Palette.green, offTrack))
    return thumb to track
}

internal fun Context.switchRow(label: String, sub: String?, checked: Boolean, onChange: (Boolean) -> Unit): LinearLayout {
    val r = row().apply { setPadding(0, dp(10), 0, dp(10)) }
    val texts = column().apply {
        layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(12) }
        addView(text(label, 15f).apply { typeface = MEDIUM })
        if (sub != null) addView(muted(sub).apply { setPadding(0, dp(2), 0, 0) })
    }
    val sw = Switch(this).apply {
        isChecked = checked
        val (thumb, track) = tints(Color.WHITE, Color.WHITE, Color.parseColor("#52787880"))
        thumbTintList = thumb
        trackTintList = track
        setOnCheckedChangeListener { _, v -> onChange(v) }
    }
    r.addView(texts)
    r.addView(sw)
    return r
}

internal fun Context.input(hint: String, multiLine: Boolean = false): EditText = EditText(this).apply {
    this.hint = hint
    textSize = 14f
    setTextColor(Palette.ink)
    setHintTextColor(Palette.gray)
    background = rounded(Color.parseColor("#33767680"), 12)
    setPadding(dp(14), dp(12), dp(14), dp(12))
    inputType = if (multiLine) {
        InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
    } else {
        InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
    }
    if (multiLine) {
        minLines = 2
        gravity = Gravity.TOP or Gravity.START
    } else {
        isSingleLine = true
    }
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        topMargin = dp(10)
    }
}

/** The status orb: a solid dot inside a soft halo of the same colour. */
internal fun Context.dot(color: Int): View = View(this).apply {
    background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(color)
        setStroke(dp(9), Palette.soft(color, 60))
    }
    layoutParams = LinearLayout.LayoutParams(dp(36), dp(36)).apply { marginEnd = dp(14) }
}

internal fun Context.setDotColor(v: View, color: Int) {
    (v.background as? GradientDrawable)?.apply {
        setColor(color)
        setStroke(dp(9), Palette.soft(color, 60))
    }
}

/** A small round badge with a glyph: checklist marks and numbered steps. */
internal fun Context.badge(glyph: String, color: Int, filled: Boolean = true): TextView = TextView(this).apply {
    text = glyph
    textSize = 12f
    typeface = BOLD
    gravity = Gravity.CENTER
    includeFontPadding = false
    setTextColor(color)
    background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        if (filled) setColor(Palette.soft(color)) else setStroke(dp(2), Palette.lineStrong)
    }
    layoutParams = LinearLayout.LayoutParams(dp(24), dp(24)).apply { marginEnd = dp(12) }
}

/** A coloured pill label, e.g. "연결됨". */
internal fun Context.pill(s: String, color: Int): TextView = text(s, 12f, color).apply {
    typeface = BOLD
    background = rounded(Palette.soft(color), 99)
    setPadding(dp(10), dp(4), dp(10), dp(4))
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
}

/** A line with a leading badge, for lists of rules. */
internal fun Context.bullet(glyph: String, color: Int, s: CharSequence): LinearLayout = row().apply {
    gravity = Gravity.TOP
    setPadding(0, dp(5), 0, dp(5))
    addView(badge(glyph, color).apply {
        (layoutParams as LinearLayout.LayoutParams).apply { width = dp(22); height = dp(22) }
        textSize = 11f
    })
    addView(text(s, 14f).apply { layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f) })
}

internal fun Context.divider(): View = View(this).apply {
    setBackgroundColor(Palette.line)
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)).apply {
        topMargin = dp(8)
        bottomMargin = dp(8)
    }
}

internal fun Context.spacer(heightDp: Int): View = View(this).apply {
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(heightDp))
}
