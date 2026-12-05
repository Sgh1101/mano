package io.github.sgh1101.sonbal.policy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedactorTest {
    @Test
    fun masksResidentRegistrationNumbers() {
        assertEquals("주민번호 ******-*******", Redactor.redact("주민번호 900101-1234567"))
        assertEquals("******-*******", Redactor.redact("9001011234567"))
    }

    @Test
    fun masksCardNumbersButKeepsLastFour() {
        assertEquals("**** **** **** 1111", Redactor.redact("4111 1111 1111 1111"))
        assertEquals("****-****-****-4444", Redactor.redact("5555-5555-5555-4444"))
    }

    @Test
    fun leavesOrdinaryNumbersAlone() {
        for (s in listOf("010-1234-5678", "12,900원", "주문번호 2026120512345", "1234 5678 9012 3456", "배송 3일 소요")) {
            assertEquals(s, Redactor.redact(s))
        }
    }

    @Test
    fun detectsSensitiveNumbers() {
        assertTrue(Redactor.containsSensitiveNumber("900101-1234567"))
        assertTrue(Redactor.containsSensitiveNumber("card 4111111111111111"))
        assertFalse(Redactor.containsSensitiveNumber("010-1234-5678"))
        assertFalse(Redactor.containsSensitiveNumber("1234 5678 9012 3456"))
    }

    @Test
    fun luhn() {
        assertTrue(Redactor.luhn("4111111111111111"))
        assertFalse(Redactor.luhn("4111111111111112"))
    }
}
