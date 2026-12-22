package io.hiday.app.support

import java.net.URI

/// Checks a server address typed on the sign-in screen. Plain http is only
/// allowed for this phone or the local network, as on the desktop and
/// iPhone apps. This is the only gate: the app permits cleartext traffic so
/// that a LAN server works at all (Android can't allow it by IP range).
object ServerAddress {
    fun parse(text: String): String? {
        val trimmed = text.trim().trimEnd('/')
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.takeIf { it.isNotEmpty() } ?: return null
        return when {
            scheme == "https" -> trimmed
            scheme == "http" && isLocal(host) -> trimmed
            else -> null
        }
    }

    private fun isLocal(host: String): Boolean {
        val lower = host.lowercase().removePrefix("[").removeSuffix("]")
        if (lower in setOf("localhost", "127.0.0.1", "::1", "10.0.2.2")) return true
        if (lower.endsWith(".local")) return true
        val parts = lower.split(".").mapNotNull { it.toIntOrNull() }
        if (parts.size != 4) return false
        return parts[0] == 10 ||
            (parts[0] == 192 && parts[1] == 168) ||
            (parts[0] == 172 && parts[1] in 16..31)
    }
}
