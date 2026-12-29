package com.streetsweep.app

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

class Download(val bytes: ByteArray, val contentType: String?)

// Fetches a file from our own site with the session cookie, following redirects only
// while they stay on the site, so the cookie is never sent anywhere else (#358).
class SiteDownloader(private val policy: NavigationPolicy, private val cookieFor: (String) -> String?) {

    fun download(url: String, userAgent: String): Download {
        var current = url
        repeat(MAX_REDIRECTS + 1) {
            if (!policy.isSameSite(current)) throw IOException("Not our site")
            val conn = URL(current).openConnection() as HttpURLConnection
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = TIMEOUT_MS
                conn.readTimeout = TIMEOUT_MS
                conn.setRequestProperty("User-Agent", userAgent)
                cookieFor(current)?.let { conn.setRequestProperty("Cookie", it) }
                val status = conn.responseCode
                if (status in 300..399) {
                    current = redirectTarget(current, conn.getHeaderField("Location")) ?: throw IOException("Redirect left our site")
                    return@repeat
                }
                if (status !in 200..299) throw IOException("HTTP $status")
                return Download(conn.inputStream.use { it.readBytes() }, conn.contentType)
            } finally {
                conn.disconnect()
            }
        }
        throw IOException("Too many redirects")
    }

    fun redirectTarget(from: String, location: String?): String? {
        if (location.isNullOrBlank()) return null
        val target = runCatching { URI(from).resolve(location.trim()).toString() }.getOrNull() ?: return null
        return target.takeIf(policy::isSameSite)
    }

    private companion object {
        const val MAX_REDIRECTS = 5
        const val TIMEOUT_MS = 30_000
    }
}
