package com.asuna

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipFile

/**
 * Большая офлайн-модель Vosk для обращения «Асуна» / «Вика».
 * Хранится в приватной папке приложения: при удалении приложения удаляется вместе с ним.
 * Архив скачивается на диск. Если связь оборвалась, загрузка продолжается с того же места.
 */
object ModelStore {
    private const val ZIP_URL = "https://alphacephei.com/vosk/models/vosk-model-ru-0.42.zip"
    private const val ATTEMPTS = 8
    private const val NEED_BYTES = 3_500_000_000L // архив и распакованная модель вместе

    private fun root(ctx: Context) = File(ctx.filesDir, "vosk")

    fun modelPath(ctx: Context): String = File(root(ctx), "model").absolutePath

    fun ready(ctx: Context): Boolean = File(root(ctx), "model/am").exists()

    fun ensure(ctx: Context, progress: (String) -> Unit) {
        if (ready(ctx)) return
        val root = root(ctx).apply { mkdirs() }
        if (root.usableSpace < NEED_BYTES) {
            throw IllegalStateException("мало места в памяти телефона (нужно около 3,5 ГБ)")
        }
        val zip = File(root, "model.zip")

        progress("Скачиваю модель распознавания речи (около 1,5 ГБ)…")
        download(zip, progress)

        progress("Распаковываю модель…")
        ZipFile(zip).use { z ->
            val destPath = root.canonicalPath
            for (entry in z.entries()) {
                val out = File(root, entry.name)
                if (!out.canonicalPath.startsWith(destPath)) throw SecurityException("небезопасный путь в архиве")
                if (entry.isDirectory) {
                    out.mkdirs()
                } else {
                    out.parentFile?.mkdirs()
                    z.getInputStream(entry).use { i -> out.outputStream().use { i.copyTo(it) } }
                }
            }
        }
        zip.delete()

        val inner = root.listFiles()?.firstOrNull { it.isDirectory && File(it, "am").exists() }
            ?: throw IllegalStateException("в архиве не найдена модель")
        File(root, "model").deleteRecursively()
        if (!inner.renameTo(File(root, "model"))) {
            throw IllegalStateException("не удалось подготовить модель")
        }
    }

    /** Скачивает архив. При обрыве повторяет попытку и докачивает недостающее (HTTP Range). */
    private fun download(target: File, progress: (String) -> Unit) {
        var lastError: Exception? = null
        var lastReported = -10
        for (attempt in 1..ATTEMPTS) {
            try {
                var have = if (target.exists()) target.length() else 0L
                val conn = URL(ZIP_URL).openConnection() as HttpURLConnection
                conn.connectTimeout = 15_000
                conn.readTimeout = 60_000
                conn.instanceFollowRedirects = true
                if (have > 0) conn.setRequestProperty("Range", "bytes=$have-")
                val code = conn.responseCode
                if (code != 200 && code != 206) throw IOException("сервер ответил $code")
                val append = code == 206
                if (!append) have = 0L // сервер прислал файл целиком: начинаем заново
                val expected = have + conn.contentLengthLong

                conn.inputStream.use { input ->
                    FileOutputStream(target, append).use { out ->
                        val buf = ByteArray(64 * 1024)
                        var done = have
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            done += n
                            if (expected > 0) {
                                val pct = (done * 100 / expected).toInt()
                                if (pct >= lastReported + 5) {
                                    lastReported = pct
                                    progress("Скачиваю модель: $pct%")
                                }
                            }
                        }
                    }
                }
                if (expected > 0 && target.length() != expected) throw IOException("файл скачан не полностью")
                return
            } catch (e: Exception) {
                lastError = e
                if (attempt < ATTEMPTS) {
                    progress("Связь прервалась, пробую снова (${attempt + 1}/$ATTEMPTS)…")
                    Thread.sleep(3_000L * attempt)
                }
            }
        }
        throw IllegalStateException("не удалось скачать модель (${lastError?.message ?: "нет связи"}). Проверьте Wi-Fi и нажмите 👂 снова")
    }
}
