package com.streetsweep.app

import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

// Client half of the server's sign-in handoff (lib/mobileAuth.ts).
object MobileAuth {
    private val base64Url = Base64.getUrlEncoder().withoutPadding()

    fun newVerifier(random: SecureRandom = SecureRandom()): String =
        base64Url.encodeToString(ByteArray(32).also(random::nextBytes))

    fun challengeFor(verifier: String): String =
        base64Url.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

    fun signInUrl(baseUrl: String, verifier: String): String =
        "$baseUrl/mobile-auth?challenge=${challengeFor(verifier)}"

    fun exchangeUrl(baseUrl: String, code: String, verifier: String): String =
        "$baseUrl/api/auth/mobile/exchange?code=${encode(code)}&verifier=${encode(verifier)}"

    fun codeFromCallback(url: String): String? {
        val uri = runCatching { URI(url) }.getOrNull() ?: return null
        if (uri.scheme != "streetsweep" || uri.host != "auth" || uri.path != "/callback") return null
        return uri.rawQuery?.split('&')
            ?.map { it.split('=', limit = 2) }
            ?.firstOrNull { it[0] == "code" && it.size == 2 }
            ?.let { java.net.URLDecoder.decode(it[1], "UTF-8") }
            ?.takeIf { it.isNotBlank() }
    }

    private fun encode(value: String) = URLEncoder.encode(value, "UTF-8")
}
