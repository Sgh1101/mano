package io.github.sgh1101.sonbal.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairLinkTest {
    private val code = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"

    @Test
    fun parsesDeepLink() {
        val link = PairLink.parse("sonbal://pair?s=https%3A%2F%2Fsonbal.me.workers.dev&c=$code")
        assertEquals(PairLink("https://sonbal.me.workers.dev", code), link)
        assertEquals("sonbal.me.workers.dev", link!!.host)
    }

    @Test
    fun parsesPairPageUrlAndPastedText() {
        assertEquals(
            PairLink("https://sonbal.me.workers.dev", code),
            PairLink.parse("연결 링크: https://sonbal.me.workers.dev/p/$code 입니다"),
        )
    }

    @Test
    fun allowsPlainHttpOnlyForLocalTestHosts() {
        assertEquals("http://10.0.2.2:8787", PairLink.normalizeServer("http://10.0.2.2:8787/"))
        assertNull(PairLink.normalizeServer("http://evil.example"))
        assertNull(PairLink.normalizeServer("ftp://x.example"))
        assertNull(PairLink.normalizeServer("https://user@x.example"))
        assertEquals("https://x.example", PairLink.normalizeServer("HTTPS://X.example/path?q=1"))
    }

    @Test
    fun rejectsBadCodes() {
        assertNull(PairLink.parse("sonbal://pair?s=https%3A%2F%2Fa.example&c=short"))
        assertNull(PairLink.parse("sonbal://pair?s=https%3A%2F%2Fa.example"))
        assertNull(PairLink.parse("https://a.example/p/<script>"))
        assertNull(PairLink.parse("hello"))
    }
}
