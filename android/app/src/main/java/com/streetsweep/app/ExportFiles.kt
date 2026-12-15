package com.streetsweep.app

object ExportFiles {
    private val UNSAFE = Regex("[^A-Za-z0-9._ -]")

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
