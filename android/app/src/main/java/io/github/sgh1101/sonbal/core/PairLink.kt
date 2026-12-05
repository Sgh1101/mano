package io.github.sgh1101.sonbal.core

import java.net.URI
import java.net.URLDecoder

/** A one-time pairing code and the relay server it belongs to. */
data class PairLink(val server: String, val code: String) {
    val host: String get() = runCatching { URI(server).host ?: server }.getOrDefault(server)

    companion object {
        private val CODE = Regex("^[A-Za-z0-9_-]{16,100}$")
        private val LOCAL_HTTP_HOSTS = setOf("localhost", "127.0.0.1", "10.0.2.2", "10.0.3.2")

        /**
         * Accepts what the owner can paste or scan:
         * `sonbal://pair?s=<server>&c=<code>`, `https://<server>/p/<code>`, or text containing either.
         */
        fun parse(raw: String): PairLink? {
            val text = raw.trim()
            Regex("sonbal://pair\\?\\S+").find(text)?.let { m -> fromDeepLink(m.value)?.let { return it } }
            Regex("https?://[^\\s/]+/p/[A-Za-z0-9_-]+").find(text)?.let { m -> fromPairPage(m.value)?.let { return it } }
            return null
        }

        fun fromDeepLink(link: String): PairLink? {
            val query = link.substringAfter('?', "").substringBefore('#')
            val params = query.split('&').mapNotNull {
                val i = it.indexOf('=')
                if (i <= 0) null else it.substring(0, i) to decode(it.substring(i + 1))
            }.toMap()
            val server = normalizeServer(params["s"] ?: return null) ?: return null
            val code = params["c"]?.trim() ?: return null
            return if (CODE.matches(code)) PairLink(server, code) else null
        }

        private fun fromPairPage(url: String): PairLink? {
            val uri = runCatching { URI(url) }.getOrNull() ?: return null
            val code = uri.rawPath?.removePrefix("/p/")?.trim('/') ?: return null
            val server = normalizeServer("${uri.scheme}://${uri.rawAuthority}") ?: return null
            return if (CODE.matches(code)) PairLink(server, code) else null
        }

        /** Returns `scheme://host[:port]` for an allowed server, or null. Plain http only for local test hosts. */
        fun normalizeServer(raw: String): String? {
            val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            if (host.isEmpty() || uri.rawUserInfo != null) return null
            when (scheme) {
                "https" -> Unit
                "http" -> if (host !in LOCAL_HTTP_HOSTS) return null
                else -> return null
            }
            val port = if (uri.port == -1) "" else ":${uri.port}"
            return "$scheme://$host$port"
        }

        /** "https://a.example:8443" -> "a.example:8443" */
        fun hostOf(server: String): String = server.substringAfter("://").substringBefore('/')

        private fun decode(s: String): String = runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)
    }
}
