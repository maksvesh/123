package com.asuna

import android.content.Context
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream

/**
 * Модель офлайн-распознавания речи (Vosk, русский). Скачивается один раз при первом включении фонового режима.
 */
object ModelStore {
    private const val ZIP_URL = "https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip"

    private fun root(ctx: Context) = File(ctx.filesDir, "vosk")

    fun modelPath(ctx: Context): String = File(root(ctx), "model").absolutePath

    fun ready(ctx: Context): Boolean = File(root(ctx), "model/am").exists()

    fun ensure(ctx: Context, progress: (String) -> Unit) {
        if (ready(ctx)) return
        val root = root(ctx).apply { mkdirs() }
        val zip = File(ctx.cacheDir, "vosk-ru.zip")

        progress("Скачиваю модель распознавания речи (около 45 МБ)…")
        download(zip, progress)
        progress("Распаковываю модель…")
        unzip(zip, root)
        zip.delete()

        val inner = root.listFiles()?.firstOrNull { it.isDirectory && File(it, "am").exists() }
            ?: throw IllegalStateException("в архиве не найдена модель")
        File(root, "model").deleteRecursively()
        if (!inner.renameTo(File(root, "model"))) {
            throw IllegalStateException("не удалось подготовить модель")
        }
    }

    private fun download(target: File, progress: (String) -> Unit) {
        val conn = URL(ZIP_URL).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.instanceFollowRedirects = true
        val total = conn.contentLengthLong
        conn.inputStream.use { input ->
            target.outputStream().use { out ->
                val buf = ByteArray(64 * 1024)
                var done = 0L
                var lastReported = -10
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    done += n
                    if (total > 0) {
                        val pct = (done * 100 / total).toInt()
                        if (pct >= lastReported + 10) {
                            lastReported = pct
                            progress("Скачиваю модель: $pct%")
                        }
                    }
                }
            }
        }
    }

    private fun unzip(zip: File, dest: File) {
        val destPath = dest.canonicalPath
        ZipInputStream(zip.inputStream().buffered()).use { zis ->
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
