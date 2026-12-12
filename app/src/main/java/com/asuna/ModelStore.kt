package com.asuna

import android.content.Context
import java.io.File
import java.io.FilterInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream

/**
 * Большая офлайн-модель Vosk для обращения «Асуна» / «Вика».
 * Хранится в приватной папке приложения: при удалении приложения удаляется вместе с ним.
 * Архив распаковывается прямо во время загрузки, поэтому на телефоне не нужно место под архив.
 */
object ModelStore {
    private const val ZIP_URL = "https://alphacephei.com/vosk/models/vosk-model-ru-0.42.zip"

    private fun root(ctx: Context) = File(ctx.filesDir, "vosk")

    fun modelPath(ctx: Context): String = File(root(ctx), "model").absolutePath

    fun ready(ctx: Context): Boolean = File(root(ctx), "model/am").exists()

    fun ensure(ctx: Context, progress: (String) -> Unit) {
        if (ready(ctx)) return
        val root = root(ctx).apply { mkdirs() }
        progress("Скачиваю модель распознавания речи (около 1,5 ГБ, это займёт время)…")

        val conn = URL(ZIP_URL).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 60_000
        conn.instanceFollowRedirects = true
        val total = conn.contentLengthLong
        var done = 0L
        var lastReported = -10
        val counted = object : FilterInputStream(conn.inputStream) {
            override fun read(): Int {
                val b = super.read()
                if (b >= 0) tick(1)
                return b
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                val n = super.read(b, off, len)
                if (n > 0) tick(n.toLong())
                return n
            }

            private fun tick(n: Long) {
                done += n
                if (total > 0) {
                    val pct = (done * 100 / total).toInt()
                    if (pct >= lastReported + 5) {
                        lastReported = pct
                        progress("Скачиваю модель: $pct%")
                    }
                }
            }
        }

        counted.use { unzip(it, root) }
        progress("Распаковываю модель…")

        val inner = root.listFiles()?.firstOrNull { it.isDirectory && File(it, "am").exists() }
            ?: throw IllegalStateException("в архиве не найдена модель")
        File(root, "model").deleteRecursively()
        if (!inner.renameTo(File(root, "model"))) {
            throw IllegalStateException("не удалось подготовить модель")
        }
    }

    private fun unzip(input: InputStream, dest: File) {
        val destPath = dest.canonicalPath
        ZipInputStream(input.buffered()).use { zis ->
            var entry = zis.nextEntry
            while (entry != null) {
                val out = File(dest, entry.name)
                if (!out.canonicalPath.startsWith(destPath)) throw SecurityException("небезопасный путь в архиве")
                if (entry.isDirectory) {
                    out.mkdirs()
                } else {
                    out.parentFile?.mkdirs()
                    out.outputStream().use { zis.copyTo(it) }
                }
                zis.closeEntry()
                entry = zis.nextEntry
            }
        }
    }
}
