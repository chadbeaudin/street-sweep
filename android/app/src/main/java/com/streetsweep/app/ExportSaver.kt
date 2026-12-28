package com.streetsweep.app

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File

class ExportSaver(private val context: Context) {

    private val dir = File(context.cacheDir, "exports")

    fun clearOld() = ExportFiles.deleteOld(dir, System.currentTimeMillis())

    // Returns true when a copy also landed in the public Downloads folder.
    fun save(name: String, mime: String, bytes: ByteArray): Pair<Uri, Boolean> {
        clearOld()
        dir.mkdirs()
        val file = File(dir, name).apply { writeBytes(bytes) }
        val shareUri = FileProvider.getUriForFile(context, "${context.packageName}.exports", file)
        return shareUri to saveToDownloads(name, mime, bytes)
    }

    fun shareIntent(uri: Uri, mime: String, title: String): Intent {
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mime
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return Intent.createChooser(send, title)
    }

    private fun saveToDownloads(name: String, mime: String, bytes: ByteArray): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
        return runCatching { resolver.openOutputStream(uri)!!.use { it.write(bytes) } }
            .onFailure { resolver.delete(uri, null, null) }
            .isSuccess
    }
}
