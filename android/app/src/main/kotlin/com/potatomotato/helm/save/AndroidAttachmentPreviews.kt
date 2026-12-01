package com.potatomotato.helm.save

import android.content.Context
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.io.InputStream

/**
 * Writes a file into a FileProvider-exposed cache folder so another app can open
 * it, without adding it to user Downloads. [directory] must be listed in
 * res/xml/file_paths.xml.
 */
class AndroidAttachmentPreviews(context: Context, private val directory: String = PREVIEW_DIRECTORY) {
    private val appContext = context.applicationContext

    @Throws(IOException::class)
    fun save(filename: String, mimeType: String, content: InputStream): SavedFile {
        val directory = File(appContext.cacheDir, directory)
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("Could not create $directory cache")
        }
        val safeName = filename.substringAfterLast('/').substringAfterLast('\\')
            .ifBlank { "image" }
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
        val file = File(directory, "${System.nanoTime()}-$safeName")
        file.outputStream().use { content.copyTo(it) }
        val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.files", file)
        return SavedFile("Temporary preview", uri.toString())
    }

    companion object {
        const val PREVIEW_DIRECTORY = "comfy-previews"
        const val EXTERNAL_VIEW_DIRECTORY = "artifact-open"
    }
}
