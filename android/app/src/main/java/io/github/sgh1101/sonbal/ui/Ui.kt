package io.github.sgh1101.sonbal.ui

import android.content.Context
import android.content.res.ColorStateList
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

/** Tiny helpers for building the app screen in code (no XML layouts, no support libraries). */
internal object Palette {
    val bg = Color.parseColor("#F3F4F6")
    val card = Color.WHITE
    val ink = Color.parseColor("#111827")
    val muted = Color.parseColor("#6B7280")
    val line = Color.parseColor("#E5E7EB")
    val primary = Color.parseColor("#111827")
    val accent = Color.parseColor("#2563EB")
    val green = Color.parseColor("#16A34A")
    val amber = Color.parseColor("#D97706")
    val red = Color.parseColor("#DC2626")
    val blue = Color.parseColor("#2563EB")
    val gray = Color.parseColor("#9CA3AF")
}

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

internal fun Context.card(): LinearLayout = column(16).apply {
    background = rounded(Palette.card, 16, Palette.line)
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        bottomMargin = dp(12)
    }
}

internal fun Context.text(s: CharSequence, sizeSp: Float = 15f, color: Int = Palette.ink, bold: Boolean = false): TextView =
    TextView(this).apply {
        text = s
        textSize = sizeSp
        setTextColor(color)
        setLineSpacing(0f, 1.15f)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

internal fun Context.title(s: String): TextView = text(s, 17f, Palette.ink, bold = true).apply {
    setPadding(0, 0, 0, dp(8))
}

internal fun Context.muted(s: CharSequence): TextView = text(s, 13f, Palette.muted)

internal fun Context.button(label: String, primary: Boolean = false, onClick: (View) -> Unit): Button =
    Button(this).apply {
        text = label
        isAllCaps = false
        textSize = 14f
        stateListAnimator = null
        minHeight = dp(40)
        minimumHeight = dp(40)
        setPadding(dp(14), 0, dp(14), 0)
        val fill = if (primary) Palette.primary else Color.WHITE
        setTextColor(if (primary) Color.WHITE else Palette.ink)
        background = RippleDrawable(
            ColorStateList.valueOf(Color.parseColor("#33000000")),
            rounded(fill, 10, if (primary) null else Palette.line),
            null,
        )
        setOnClickListener(onClick)
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(8)
            marginEnd = dp(8)
        }
    }

internal fun Context.switchRow(label: String, sub: String?, checked: Boolean, onChange: (Boolean) -> Unit): LinearLayout {
    val r = row().apply { setPadding(0, dp(6), 0, dp(6)) }
    val texts = column().apply {
        layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        addView(text(label, 15f))
        if (sub != null) addView(muted(sub))
    }
    val sw = Switch(this).apply {
        isChecked = checked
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
    background = rounded(Color.parseColor("#F9FAFB"), 10, Palette.line)
    setPadding(dp(12), dp(10), dp(12), dp(10))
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
        topMargin = dp(8)
    }
}

internal fun Context.dot(color: Int): View = View(this).apply {
    background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(color)
    }
    layoutParams = LinearLayout.LayoutParams(dp(12), dp(12)).apply { marginEnd = dp(10) }
}

internal fun Context.spacer(heightDp: Int): View = View(this).apply {
    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(heightDp))
}
