package com.asuna

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.SpeechService
import java.util.Locale

/**
 * Фоновое прослушивание: слушает микрофон при свёрнутом приложении и выключенном экране,
 * ждёт слово «Асуна» и выполняет команду или отвечает голосом.
 *
 * Работа по шагам: слушаем → услышали «Асуна» → слушаем команду → отвечаем → снова слушаем.
 * Микрофон на время ответа полностью отпускается и включается снова, поэтому он не может «зависнуть» на паузе.
 * Уведомление показывает, что именно распознано: по нему видно, слышит ли телефон и как записано слово.
 */
class VoiceService : Service() {
    private var speech: SpeechService? = null
    private var model: Model? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var wakeLock: PowerManager.WakeLock? = null
    private var starting = false
    private var awaitingCommand = false
    private lateinit var assistant: Assistant
    private val main = Handler(Looper.getMainLooper())
    private var commandTimeout: Runnable? = null
    private var google: SpeechRecognizer? = null
    @Volatile private var epoch = 0
    private enum class Mode { WAKE, COMMAND }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        assistant = Assistant(this, AppSettings(this))
        createChannel()
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                tts?.language = Locale("ru", "RU")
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
                    model = Model(ModelStore.modelPath(ctx))
                    update("Модель готова. Скажите «Асуна».")
                    main.post { listenForWake() }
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
        main.removeCallbacksAndMessages(null)
        stopSpeech()
        google?.destroy()
        google = null
        model?.close()
        model = null
        tts?.stop()
        tts?.shutdown()
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        super.onDestroy()
    }

    // ---------- шаг 1: слушаем, ждём имя ----------

    private fun listenForWake() {
        awaitingCommand = false
        startSpeech(Mode.WAKE)
        update("Слушаю. Скажите «Асуна».")
    }

    /** Слушатель одной сессии распознавания. События старых сессий (после stop) игнорируются. */
    private fun listenerFor(mode: Mode, id: Int) = object : org.vosk.android.RecognitionListener {
        override fun onPartialResult(hypothesis: String?) { if (id == epoch) showHeard(hypothesis) }
        override fun onResult(hypothesis: String?) { if (id == epoch) onText(mode, textOf(hypothesis)) }
        override fun onFinalResult(hypothesis: String?) { if (id == epoch) onText(mode, textOf(hypothesis)) }
        override fun onError(e: Exception?) { if (id == epoch) update("Ошибка микрофона: ${e?.message ?: "неизвестно"}") }
        override fun onTimeout() {}
    }

    private fun onText(mode: Mode, raw: String) {
        if (mode == Mode.WAKE) onWakeText(raw) else onCommandText(raw)
    }

    private fun onWakeText(raw: String) {
        if (raw.isBlank()) return
        val t = normalize(raw)
        update("Услышала: «$raw»")
        val match = WAKE.find(t) ?: return
        val command = t.substring(match.range.last + 1).trim()
        stopSpeech()
        if (command.isEmpty()) {
            say("Слушаю") { listenForCommand() }
        } else {
            runCommand(command)
        }
    }

    // ---------- шаг 2: слушаем команду ----------

    private fun listenForCommand() {
        awaitingCommand = true
        stopSpeech() // отдаём микрофон распознаванию команды
        update("Слушаю команду…")
        val sttKey = AppSettings(this).sttKey
        if (sttKey.isNotBlank()) {
            listenOpenAi(sttKey)
            return
        }
        commandTimeout?.let { main.removeCallbacks(it) }
        commandTimeout = Runnable {
            if (awaitingCommand) {
                awaitingCommand = false
                google?.cancel()
                stopSpeech()
                listenForWake()
            }
        }
        main.postDelayed(commandTimeout!!, COMMAND_TIMEOUT_MS)
        if (SpeechRecognizer.isRecognitionAvailable(this)) {
            startGoogleCommand()
        } else {
            startSpeech(Mode.COMMAND) // запасной вариант: офлайн-модель
        }
    }

    /** Записывает фразу и распознаёт её через OpenAI. Сеть и запись идут в фоне, результат возвращается в главный поток. */
    private fun listenOpenAi(key: String) {
        Thread {
            val pcm = SpeechToText.record()
            if (pcm == null) {
                main.post { finishCommand("Не расслышала. Повторите, пожалуйста.") }
            } else {
                val text = try {
                    SpeechToText.transcribe(key, pcm)
                } catch (e: Exception) {
                    null
                }
                main.post {
                    if (text == null) finishCommand("Не получилось распознать команду. Проверьте интернет и ключ OpenAI.")
                    else onTranscribed(text)
                }
            }
        }.start()
    }

    private fun finishCommand(msg: String) {
        awaitingCommand = false
        say(msg) { listenForWake() }
    }

    /** Общий разбор распознанной фразы: отделяем имя и выполняем команду. */
    private fun onTranscribed(raw: String) {
        awaitingCommand = false
        val t = normalize(raw)
        if (t.isBlank()) {
            say("Не расслышала. Повторите, пожалуйста.") { listenForWake() }
            return
        }
        val m = WAKE.find(t)
        val command = if (m != null) t.substring(m.range.last + 1).trim() else t
        if (command.isEmpty()) {
            say("Слушаю") { listenForCommand() }
        } else {
            runCommand(command)
        }
    }

    /**
     * Команду распознаёт системный сервис речи Android: он заметно точнее офлайн-модели.
     * Нужен интернет. Вызывать только из главного потока.
     */
    private fun startGoogleCommand() {
        val rec = google ?: SpeechRecognizer.createSpeechRecognizer(this).also {
            it.setRecognitionListener(googleListener)
            google = it
        }
        rec.startListening(
            Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ru-RU")
                .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        )
    }

    private val googleListener = object : android.speech.RecognitionListener {
        override fun onResults(results: android.os.Bundle?) {
            if (!awaitingCommand) return
            commandTimeout?.let { main.removeCallbacks(it) }
            onTranscribed(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
        }

        override fun onError(error: Int) {
            if (!awaitingCommand) return
            awaitingCommand = false
            commandTimeout?.let { main.removeCallbacks(it) }
            val msg = if (error == SpeechRecognizer.ERROR_NETWORK || error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT) {
                "Нет связи, чтобы распознать команду."
            } else {
                "Не расслышала. Повторите, пожалуйста."
            }
            say(msg) { listenForWake() }
        }

        override fun onReadyForSpeech(params: android.os.Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onPartialResults(partialResults: android.os.Bundle?) {}
        override fun onEvent(eventType: Int, params: android.os.Bundle?) {}
    }

    private fun onCommandText(raw: String) {
        if (!awaitingCommand || raw.isBlank()) return
        awaitingCommand = false
        commandTimeout?.let { main.removeCallbacks(it) }
        stopSpeech()
        runCommand(normalize(raw))
    }

    // ---------- шаг 3: выполнить и ответить ----------

    private fun runCommand(command: String) {
        // Экран заблокирован: программы и таймер открываются только после разблокировки
        val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        if (keyguard.isKeyguardLocked && NEEDS_UNLOCK.containsMatchIn(command)) {
            say("Разблокируйте телефон, и я это открою.") { listenForWake() }
            return
        }
        update("Думаю…")
        Thread {
            val reply = assistant.handle(command)
            main.post { say(reply) { listenForWake() } }
        }.start()
    }

    /**
     * Говорит текст и затем вызывает [next]. Ждём окончания речи или, если синтезатор молчит,
     * таймер по длине текста, чтобы Асуна не застряла в ожидании.
     */
    private fun say(text: String, next: () -> Unit = {}) {
        update(text)
        val engine = tts
        if (!ttsReady || engine == null) {
            main.post { next() }
            return
        }
        var finished = false
        val finish = {
            if (!finished) {
                finished = true
                main.post { next() }
            }
        }
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) = finish()
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) = finish()
        })
        val id = "asuna-${System.nanoTime()}"
        val result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, id)
        if (result == TextToSpeech.ERROR) {
            finish()
        } else {
            // Страховка: если колбэк не придёт, продолжаем по времени
            main.postDelayed({ finish() }, (text.length * 90L + 1500L))
        }
    }

    // ---------- микрофон ----------

    private fun startSpeech(mode: Mode) {
        stopSpeech()
        val m = model ?: return
        val id = ++epoch
        val svc = SpeechService(Recognizer(m, SAMPLE_RATE), SAMPLE_RATE)
        svc.startListening(listenerFor(mode, id))
        speech = svc
    }

    private fun stopSpeech() {
        epoch++ // поздние события прежней сессии теперь будут проигнорированы
        speech?.stop()
        speech?.shutdown()
        speech = null
    }

    // ---------- помощники ----------

    private fun textOf(json: String?): String =
        runCatching { JSONObject(json ?: "{}").optString("text") }.getOrDefault("")

    private fun showHeard(json: String?) {
        val text = runCatching { JSONObject(json ?: "{}").optString("partial") }.getOrDefault("")
        if (text.isNotBlank()) update("Слышу: «$text»")
    }

    private fun normalize(s: String): String =
        s.lowercase(Locale("ru", "RU")).replace('ё', 'е').trim()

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
        private const val COMMAND_TIMEOUT_MS = 12000L

        /**
         * Имя «Асуна» и как его часто записывает распознавание: асуна, ассуна, осуна, азуна, асуну, асун.
         * Пробелы допускаются: «а суна» тоже ловится. Команда — всё, что сказано после имени.
         */
        private val WAKE = Regex("(?:а ?|о ?)?[сз]{1,2} ?у ?н[аеуы]?|а ?з ?у ?н[аеуы]?|асона|ассистент|асистент|(?:^|\\s)вик[аеуы]?(?=\\s|$)")

        /** Команды, которым нужен экран: запуск приложений и таймер через часы. */
        private val NEEDS_UNLOCK = Regex("^(открой|запусти|покажи)|таймер на")
    }
}
