package com.asuna

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.sqrt

/**
 * Распознавание короткой команды через OpenAI (gpt-4o-transcribe).
 * Запись фразы идёт, пока человек говорит: останавливается после короткой паузы, не дольше 10 секунд.
 */
object SpeechToText {
    private const val RATE = 16000
    private const val CHUNK = 1600          // 100 мс звука
    private const val MAX_MS = 10_000
    private const val MAX_WAIT_MS = 6_000   // сколько ждать, пока человек начнёт говорить
    private const val SILENCE_MS = 900      // пауза, после которой фраза считается законченной

    /** Записывает одну фразу. Возвращает PCM 16 бит, или null, если речи не было. */
    @SuppressLint("MissingPermission")
    fun record(): ByteArray? {
        val minBuf = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, CHUNK * 2 * 4),
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            return null
        }
        val out = ByteArrayOutputStream()
        val buf = ShortArray(CHUNK)
        try {
            rec.startRecording()
            val calibration = ArrayList<Double>()
            var noise = 0.0
            var elapsed = 0
            var started = false
            var silentMs = 0
            while (elapsed < MAX_MS) {
                val n = rec.read(buf, 0, CHUNK)
                if (n <= 0) break
                elapsed += 100
                val level = rms(buf, n)
                // первые 300 мс измеряем фоновый шум комнаты
                if (elapsed <= 300) {
                    calibration.add(level)
                    continue
                }
                if (elapsed == 400) noise = calibration.average()
                val loud = level > maxOf(noise * 2.5, 250.0)
                if (!started) {
                    if (!loud) {
                        if (elapsed > MAX_WAIT_MS) break
                        continue
                    }
                    started = true
                }
                writeChunk(out, buf, n)
                silentMs = if (loud) 0 else silentMs + 100
                if (silentMs >= SILENCE_MS) break
            }
            return if (started) out.toByteArray() else null
        } finally {
            runCatching { rec.stop() }
            rec.release()
        }
    }

    /** Отправляет WAV в OpenAI и возвращает распознанный текст. Бросает исключение при ошибке сети или ключа. */
    fun transcribe(key: String, pcm: ByteArray): String {
        val boundary = "asuna" + UUID.randomUUID().toString().replace("-", "")
        val conn = URL("https://api.openai.com/v1/audio/transcriptions").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.setRequestProperty("Authorization", "Bearer $key")
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        conn.outputStream.use { o ->
            fun text(s: String) = o.write(s.toByteArray(Charsets.UTF_8))
            text("--$boundary\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\ngpt-4o-transcribe\r\n")
            text("--$boundary\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\nru\r\n")
            text("--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"command.wav\"\r\n" +
                "Content-Type: audio/wav\r\n\r\n")
            o.write(wav(pcm))
            text("\r\n--$boundary--\r\n")
        }
        val code = conn.responseCode
        if (code !in 200..299) throw IllegalStateException("HTTP $code")
        val body = conn.inputStream.bufferedReader().use { it.readText() }
        return JSONObject(body).optString("text")
    }

    private fun wav(pcm: ByteArray): ByteArray {
        val h = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        h.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVE".toByteArray())
        h.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1)
            .putInt(RATE).putInt(RATE * 2).putShort(2).putShort(16)
        h.put("data".toByteArray()).putInt(pcm.size)
        return h.array() + pcm
    }

    private fun writeChunk(out: ByteArrayOutputStream, buf: ShortArray, n: Int) {
        val b = ByteArray(n * 2)
        for (i in 0 until n) {
            val v = buf[i].toInt()
            b[2 * i] = (v and 0xff).toByte()
            b[2 * i + 1] = (v shr 8).toByte()
        }
        out.write(b)
    }

    private fun rms(buf: ShortArray, n: Int): Double {
        var s = 0.0
        for (i in 0 until n) s += buf[i].toDouble() * buf[i]
        return sqrt(s / n)
    }
}
