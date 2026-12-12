package com.asuna

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.util.Locale

/** Главный экран: переписка, кнопка микрофона, текстовый ввод и озвучка ответов. */
class MainActivity : Activity(), TextToSpeech.OnInitListener {

    private lateinit var chat: LinearLayout
    private lateinit var scroll: ScrollView
    private lateinit var input: EditText
    private lateinit var status: TextView
    private lateinit var tts: TextToSpeech
    private lateinit var recognizer: SpeechRecognizer
    private lateinit var settings: AppSettings
    private lateinit var assistant: Assistant
    private var ttsReady = false
    private lateinit var bgButton: Button

    private val ui = android.os.Handler(android.os.Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildUi())
        Notifier.createChannel(this)

        settings = AppSettings(this)
        assistant = Assistant(this, settings)
        bgButton.text = if (settings.background) "👂 Вкл" else "👂 Выкл"
        tts = TextToSpeech(this, this)
        recognizer = SpeechRecognizer.createSpeechRecognizer(this)
        recognizer.setRecognitionListener(recognitionListener)

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        say("Привет! Я Асуна. Чем могу помочь?")
    }

    override fun onInit(result: Int) {
        if (result == TextToSpeech.SUCCESS) {
            val r = tts.setLanguage(Locale("ru", "RU"))
            ttsReady = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED
        }
    }

    override fun onDestroy() {
        recognizer.destroy()
        tts.shutdown()
        super.onDestroy()
    }

    // ---------- ввод ----------

    private fun sendInput() {
        val text = input.text.toString().trim()
        if (text.isEmpty()) return
        input.setText("")
        submit(text)
    }

    /** Отправляет фразу ассистенту: ответ считается в фоне, потом показывается и произносится. */
    private fun submit(text: String) {
        addBubble(text, mine = true)
        status.text = "думаю…"
        Thread {
            val reply = assistant.handle(text)
            ui.post {
                status.text = ""
                say(reply, showBubble = true)
            }
        }.start()
    }

    private fun listen() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
            return
        }
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ru-RU")
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        status.text = "слушаю…"
        recognizer.startListening(intent)
    }

    private val recognitionListener = object : RecognitionListener {
        override fun onResults(results: Bundle?) {
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
            if (text.isNullOrBlank()) {
                status.text = "Не расслышала. Повторите, пожалуйста."
            } else {
                submit(text)
            }
        }

        override fun onError(error: Int) {
            status.text = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "Не расслышала."
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Нет разрешения на микрофон."
                else -> "Ошибка распознавания. Проверьте интернет."
            }
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onPartialResults(partialResults: Bundle?) {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    // ---------- вывод ----------

    private fun say(text: String, showBubble: Boolean = true) {
        if (showBubble) addBubble(text, mine = false)
        if (ttsReady) tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "asuna")
    }

    private fun addBubble(text: String, mine: Boolean) {
        val bubble = TextView(this).apply {
            this.text = text
            textSize = 16f
            setPadding(28, 18, 28, 18)
            setBackgroundColor(if (mine) Color.parseColor("#0EA5E9") else Color.parseColor("#1E293B"))
            setTextColor(if (mine) Color.BLACK else Color.WHITE)
        }
        val lp = LinearLayout.LayoutParams(
            ViewGroupWrap, ViewGroupWrap,
        ).apply {
            gravity = if (mine) Gravity.END else Gravity.START
            setMargins(0, 12, 0, 12)
        }
        chat.addView(bubble, lp)
        scroll.post { scroll.fullScroll(View.FOCUS_DOWN) }
    }

    // ---------- фоновый режим ----------

    /** Включает или выключает прослушивание в фоне (сервис с уведомлением). */
    private fun toggleBackground() {
        if (!settings.background) {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS), 1)
                status.text = "Разрешите микрофон и попробуйте ещё раз."
                return
            }
            startForegroundService(Intent(this, VoiceService::class.java))
            settings.background = true
            // Без этого Android может усыпить сервис при выключенном экране
            val pm = getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                startActivity(
                    Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        android.net.Uri.parse("package:$packageName"))
                )
            }
            status.text = "Фоновый режим включён. Скажите «Асуна» из любого приложения, даже при выключенном экране."
        } else {
            stopService(Intent(this, VoiceService::class.java))
            settings.background = false
            status.text = "Фоновый режим выключен."
        }
        bgButton.text = if (settings.background) "👂 Вкл" else "👂 Выкл"
    }

    // ---------- настройки ----------

    private fun showSettings() {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(40, 20, 40, 0)
        }
        val provider = EditText(this).apply { hint = "Провайдер: anthropic или openai"; setText(settings.provider) }
        val key = EditText(this).apply { hint = "Ключ ИИ"; setText(settings.apiKey) }
        val model = EditText(this).apply { hint = "Модель (пусто = по умолчанию)"; setText(settings.model) }
        val baseUrl = EditText(this).apply { hint = "Адрес API (для openai)"; setText(settings.baseUrl) }
        val city = EditText(this).apply { hint = "Город для погоды"; setText(settings.city) }
        val aliases = EditText(this).apply { hint = "Свои названия: вк=sova; тг=augram"; setText(settings.aliases) }
        val sttKey = EditText(this).apply { hint = "Ключ OpenAI для команд (необязательно)"; setText(settings.sttKey) }
        listOf(provider, key, model, baseUrl, city, aliases, sttKey).forEach { box.addView(it) }

        AlertDialog.Builder(this)
            .setTitle("Настройки")
            .setView(box)
            .setPositiveButton("Сохранить") { _, _ ->
                settings.provider = provider.text.toString().trim().ifEmpty { "anthropic" }
                settings.apiKey = key.text.toString().trim()
                settings.model = model.text.toString().trim()
                settings.baseUrl = baseUrl.text.toString().trim().ifEmpty { "https://api.openai.com/v1" }
                settings.city = city.text.toString().trim().ifEmpty { "Ульяновск" }
                settings.aliases = aliases.text.toString().trim()
                settings.sttKey = sttKey.text.toString().trim()
                say("Настройки сохранены.")
            }
            .setNegativeButton("Отмена", null)
            .show()
    }

    // ---------- интерфейс (создаётся кодом, без XML) ----------

    private fun buildUi(): View {
        val title = TextView(this).apply {
            text = "Асуна"
            textSize = 20f
            setTextColor(Color.WHITE)
            setPadding(32, 32, 32, 16)
        }
        bgButton = Button(this).apply { text = "👂"; setOnClickListener { toggleBackground() } }
        val settingsBtn = Button(this).apply { text = "⚙"; setOnClickListener { showSettings() } }
        val top = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(title, LinearLayout.LayoutParams(0, ViewGroupWrap, 1f))
            addView(bgButton)
            addView(settingsBtn)
        }

        status = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.LTGRAY)
            setPadding(32, 4, 32, 8)
        }

        chat = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 8, 24, 8)
        }
        scroll = ScrollView(this).apply { addView(chat) }

        input = EditText(this).apply {
            hint = "Напишите команду или вопрос…"
            setHintTextColor(Color.GRAY)
            setTextColor(Color.WHITE)
            setSingleLine(true)
            imeOptions = EditorInfo.IME_ACTION_SEND
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_SEND) { sendInput(); true } else false
            }
        }
        val send = Button(this).apply { text = "➤"; setOnClickListener { sendInput() } }
        val mic = Button(this).apply { text = "🎤"; setOnClickListener { listen() } }
        val bottom = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(16, 8, 16, 16)
            addView(input, LinearLayout.LayoutParams(0, ViewGroupWrap, 1f))
            addView(mic)
            addView(send)
        }

        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F172A"))
            addView(top)
            addView(status)
            addView(scroll, LinearLayout.LayoutParams(ViewGroupMatch, 0, 1f))
            addView(bottom)
        }
    }

    companion object {
        private const val ViewGroupWrap = android.view.ViewGroup.LayoutParams.WRAP_CONTENT
        private const val ViewGroupMatch = android.view.ViewGroup.LayoutParams.MATCH_PARENT
    }
}
