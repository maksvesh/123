package com.asuna

import android.content.Context

/** Настройки приложения. Хранятся на телефоне в SharedPreferences. */
class AppSettings(ctx: Context) {
    private val prefs = ctx.getSharedPreferences("asuna", Context.MODE_PRIVATE)

    var provider: String
        get() = prefs.getString("provider", "anthropic") ?: "anthropic"
        set(v) = prefs.edit().putString("provider", v).apply()

    var apiKey: String
        get() = prefs.getString("api_key", "") ?: ""
        set(v) = prefs.edit().putString("api_key", v).apply()

    /** Пусто = модель по умолчанию для выбранного провайдера. */
    var model: String
        get() = prefs.getString("model", "") ?: ""
        set(v) = prefs.edit().putString("model", v).apply()

    /** Для провайдера openai: адрес OpenAI-совместимого API. */
    var baseUrl: String
        get() = prefs.getString("base_url", "https://api.openai.com/v1") ?: "https://api.openai.com/v1"
        set(v) = prefs.edit().putString("base_url", v).apply()

    var city: String
        get() = prefs.getString("city", "Ульяновск") ?: "Ульяновск"
        set(v) = prefs.edit().putString("city", v).apply()

    /** Ключ OpenAI только для распознавания команд. Пусто = системное распознавание Android. */
    var sttKey: String
        get() = prefs.getString("stt_key", "") ?: ""
        set(v) = prefs.edit().putString("stt_key", v).apply()

    /** Свои названия приложений: «вк=sova; тг=augram». */
    var aliases: String
        get() = prefs.getString("aliases", "") ?: ""
        set(v) = prefs.edit().putString("aliases", v).apply()

    /** Включён ли фоновый режим (слушать и без открытого приложения). */
    var background: Boolean
        get() = prefs.getBoolean("background", false)
        set(v) = prefs.edit().putBoolean("background", v).apply()

    fun effectiveModel(): String = model.ifBlank {
        if (provider == "anthropic") "claude-sonnet-5-5" else "gpt-4o-mini"
    }

    /** Поисковая строка: Яндекс, как и в версии для ПК. */
    fun searchUrl(): String = "https://yandex.ru/search/?text="
}
