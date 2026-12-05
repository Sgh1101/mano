package io.github.sgh1101.sonbal.policy

/**
 * Masks resident registration numbers and card numbers before screen text leaves the phone.
 * Phone numbers, prices and order numbers that fail the card checksum are left alone.
 */
object Redactor {
    // 주민등록번호 / 외국인등록번호: YYMMDD-GXXXXXX
    private val RRN = Regex("(?<!\\d)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\s?[-–]?\\s?[1-8]\\d{6}(?!\\d)")

    // 13–19 digits, optionally grouped by spaces or dashes
    private val CARD = Regex("(?<!\\d)\\d(?:[ -]?\\d){12,18}(?!\\d)")

    fun redact(text: String): String {
        if (text.length < 13) return text
        var s = RRN.replace(text) { "******-*******" }
        s = CARD.replace(s) { m ->
            val digits = m.value.filter { it.isDigit() }
            if (digits.length in 13..19 && luhn(digits)) maskCard(m.value) else m.value
        }
        return s
    }

    fun containsSensitiveNumber(text: String): Boolean {
        if (RRN.containsMatchIn(text)) return true
        return CARD.findAll(text).any { m ->
            val digits = m.value.filter { it.isDigit() }
            digits.length in 13..19 && luhn(digits)
        }
    }

    /** Keeps the last four digits and the original grouping: "1234 5678 9012 3456" -> "**** **** **** 3456". */
    private fun maskCard(s: String): String {
        val total = s.count { it.isDigit() }
        var seen = 0
        val sb = StringBuilder(s.length)
        for (ch in s) {
            if (ch.isDigit()) {
                seen++
                sb.append(if (seen > total - 4) ch else '*')
            } else {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun luhn(digits: String): Boolean {
        var sum = 0
        var double = false
        for (i in digits.length - 1 downTo 0) {
            var d = digits[i] - '0'
            if (d !in 0..9) return false
            if (double) {
                d *= 2
                if (d > 9) d -= 9
            }
            sum += d
            double = !double
        }
        return sum % 10 == 0
    }
}
