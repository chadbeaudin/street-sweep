package com.streetsweep.app

// A page that keeps crashing the WebView's renderer would otherwise restart the app forever (#358).
class RestartLimiter(private val maxRestarts: Int, private val windowMs: Long) {
    private val restarts = ArrayDeque<Long>()

    fun allow(now: Long): Boolean {
        while (restarts.isNotEmpty() && now - restarts.first() > windowMs) restarts.removeFirst()
        if (restarts.size >= maxRestarts) return false
        restarts.addLast(now)
        return true
    }
}
