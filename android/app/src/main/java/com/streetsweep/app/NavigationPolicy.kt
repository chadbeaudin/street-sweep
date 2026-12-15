package com.streetsweep.app

import java.net.URI

enum class NavigationAction { LOAD, STRAVA_SIGN_IN, EXTERNAL }

class NavigationPolicy(baseUrl: String) {
    private val base = URI(baseUrl)

    fun decide(url: String): NavigationAction {
        val uri = runCatching { URI(url) }.getOrNull() ?: return NavigationAction.EXTERNAL
        val scheme = uri.scheme?.lowercase() ?: return NavigationAction.EXTERNAL
        if (scheme in INLINE_SCHEMES) return NavigationAction.LOAD
        if (scheme != "http" && scheme != "https") return NavigationAction.EXTERNAL

        val host = uri.host?.lowercase() ?: return NavigationAction.EXTERNAL
        val path = uri.rawPath.orEmpty()
        return when {
            isSameSite(uri) -> NavigationAction.LOAD
            // Strava (and the Google/Apple logins it offers) refuse embedded WebViews.
            isHostOrSubdomain(host, "strava.com") && STRAVA_AUTH_PATHS.any { path.startsWith(it) } -> NavigationAction.STRAVA_SIGN_IN
            // The route-sharing account connection keeps its OAuth state in a cookie
            // set inside the WebView, so its login has to stay in the WebView too.
            isHostOrSubdomain(host, "ridewithgps.com") && RWGPS_AUTH_PATHS.any { path.startsWith(it) } -> NavigationAction.LOAD
            else -> NavigationAction.EXTERNAL
        }
    }

    fun isSameSite(url: String): Boolean = runCatching { isSameSite(URI(url)) }.getOrDefault(false)

    private fun isSameSite(uri: URI): Boolean =
        uri.scheme.equals(base.scheme, ignoreCase = true) &&
            uri.host.equals(base.host, ignoreCase = true) &&
            effectivePort(uri) == effectivePort(base)

    private fun effectivePort(uri: URI): Int = when {
        uri.port != -1 -> uri.port
        uri.scheme.equals("https", ignoreCase = true) -> 443
        else -> 80
    }

    private fun isHostOrSubdomain(host: String, domain: String) = host == domain || host.endsWith(".$domain")

    private companion object {
        // NextAuth's Strava provider authorizes via /api/v3/oauth/authorize.
        val STRAVA_AUTH_PATHS = listOf("/oauth", "/api/v3/oauth")
        val INLINE_SCHEMES = setOf("about", "blob", "data", "javascript")
        val RWGPS_AUTH_PATHS = listOf("/oauth", "/login", "/users", "/auth", "/signup", "/password")
    }
}
