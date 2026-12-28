package com.streetsweep.app

import java.io.File
import java.util.concurrent.TimeUnit

object ExportFiles {
    private val UNSAFE = Regex("[^A-Za-z0-9._ -]")
    // Long enough for an app the file was shared with to finish reading it.
    private val KEEP_MS = TimeUnit.DAYS.toMillis(1)

    fun deleteOld(dir: File, now: Long) {
        dir.listFiles()?.filter { now - it.lastModified() > KEEP_MS }?.forEach { it.delete() }
    }

    fun safeName(name: String): String {
        val cleaned = name.substringAfterLast('/').substringAfterLast('\\').replace(UNSAFE, "_").trim().trimStart('.')
        return cleaned.ifEmpty { "streetsweep-export" }.take(120)
    }

    fun mimeFor(name: String, reported: String): String = when {
        name.endsWith(".gpx", ignoreCase = true) -> "application/gpx+xml"
        name.endsWith(".fit", ignoreCase = true) -> "application/vnd.ant.fit"
        reported.isNotBlank() -> reported
        else -> "application/octet-stream"
    }
}
