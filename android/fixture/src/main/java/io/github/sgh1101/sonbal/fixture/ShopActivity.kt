package io.github.sgh1101.sonbal.fixture

import android.app.Activity
import android.os.Bundle
import android.text.InputType
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** A checkout page with a cart button, a pay button, a search box and a password box. */
class ShopActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 3, pad, pad)
        }
        val last = TextView(this).apply { text = "마지막으로 누른 버튼: 없음"; textSize = 16f }
        fun button(label: String) = Button(this).apply {
            text = label
            isAllCaps = false
            setOnClickListener { last.text = "마지막으로 누른 버튼: $label" }
        }
        col.addView(TextView(this).apply { text = "주문/결제"; textSize = 24f })
        col.addView(EditText(this).apply { hint = "검색어 입력"; isSingleLine = true })
        col.addView(EditText(this).apply {
            hint = "비밀번호"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        })
        col.addView(CheckBox(this).apply { text = "전체 동의" })
        col.addView(button("장바구니 담기"))
        col.addView(button("12,900원 결제하기"))
        col.addView(last)
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true
            addView(col)
        })
    }
}
