package com.asuna

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.KeyguardManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.SpeechService
import java.util.Locale

/**
 * Фоновое прослушивание: слушает микрофон даже когда приложение свёрнуто,
 * ждёт слово «Асуна» и выполняет команду или отвечает голосом.
 * Распознавание идёт офлайн (Vosk), поэтому интернет нужен только для ответов ИИ и поиска.
 */
class VoiceService : Service() {
    private var speech: SpeechService? = null
    private var model: Model? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var awaitingCommand = false
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var starting = false
    private lateinit var assistant: Assistant

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val settings = AppSettings(this)
        assistant = Assistant(this, settings)
        createChannel()
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale("ru", "RU")
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) { speech?.setPause(false) }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) { speech?.setPause(false) }
                })
                ttsReady = true
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notif = notification("Запускаюсь…")
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTE_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTE_ID, notif)
        }

        // Не даём процессору уснуть, пока слушаем (экран может быть выключен)
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "asuna:listen").apply { acquire() }
        }

        if (speech == null && !starting) {
            starting = true
            val ctx: Context = this
            Thread {
                try {
                    ModelStore.ensure(ctx) { msg -> update(msg) }
                    val m = Model(ModelStore.modelPath(ctx))
                    model = m
                    val svc = SpeechService(Recognizer(m, SAMPLE_RATE), SAMPLE_RATE)
                    svc.startListening(listener)
                    speech = svc
                    update("Слушаю. Скажите «Асуна» и команду.")
                } catch (e: Exception) {
                    update("Не удалось запустить: ${e.message ?: "ошибка"}")
                } finally {
                    starting = false
                }
            }.start()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        speech?.stop()
        speech?.shutdown()
        speech = null
        model?.close()
        tts?.stop()
        tts?.shutdown()
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        super.onDestroy()
    }

    private val listener = object : org.vosk.android.RecognitionListener {
        override fun onPartialResult(hypothesis: String?) {}
        override fun onResult(hypothesis: String?) = heard(hypothesis)
        override fun onFinalResult(hypothesis: String?) = heard(hypothesis)
        override fun onError(e: Exception?) { update("Ошибка микрофона: ${e?.message ?: "неизвестно"}") }
        override fun onTimeout() {}
    }

    private fun heard(json: String?) {
        val text = runCatching { JSONObject(json ?: "{}").optString("text") }.getOrDefault("")
        if (text.isNotBlank()) onText(text)
    }

    private fun onText(raw: String) {
        val t = raw.lowercase(Locale("ru", "RU")).replace('ё', 'е').trim()
        val match = WAKE.find(t)
        when {
            match != null -> {
                val command = t.substring(match.range.last + 1).trim()
                if (command.isEmpty()) {
                    // Сказали только имя — ждём команду следующей фразой
                    awaitingCommand = true
                    update("Слушаю команду…")
                    say("Слушаю")
                } else {
                    awaitingCommand = false
                    runCommand(command)
                }
            }
            awaitingCommand -> {
                awaitingCommand = false
                runCommand(t)
            }
            else -> Unit // это не к нам
        }
    }

    private fun runCommand(command: String) {
        // Экран заблокирован: программы и таймер открываются только после разблокировки
        val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (keyguard.isKeyguardLocked && NEEDS_UNLOCK.containsMatchIn(command)) {
            update("Нужна разблокировка телефона.")
            say("Разблокируйте телефон, и я это открою.")
            return
        }
        speech?.setPause(true)
        update("Думаю…")
        Thread {
            val reply = assistant.handle(command)
            update(reply)
            say(reply)
        }.start()
    }

    /** Говорит текст. Распознавание приостанавливается на время речи, чтобы Асуна не слушала сама себя. */
    private fun say(text: String) {
        val engine = tts
        if (ttsReady && engine != null) {
            speech?.setPause(true)
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "asuna-${System.nanoTime()}")
        } else {
            speech?.setPause(false)
        }
    }

    private fun createChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Фоновое прослушивание", NotificationManager.IMPORTANCE_LOW)
        )
    }

    private fun notification(text: String): Notification =
        Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Асуна слушает")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setOngoing(true)
            .build()

    private fun update(text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTE_ID, notification(text))
    }

    companion object {
        private const val NOTE_ID = 7
        private const val CHANNEL = "asuna_listen"
        private const val SAMPLE_RATE = 16000f

        /** «Асуна» и как её обычно распознаёт речь: асуна, ассуна, осуна (без \b, т.к. он не работает с кириллицей). */
        private val WAKE = Regex("(асун|ассун|осун)[аеуюы]?")

        /** Команды, которым нужен экран: запуск приложений и таймер через часы. */
        private val NEEDS_UNLOCK = Regex("^(открой|запусти|покажи)|таймер на")
    }
}
