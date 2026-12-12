package com.asuna

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Разговор с ИИ: Claude (Anthropic) или любой OpenAI-совместимый сервер. Работает в фоновом потоке. */
class AiClient(private val s: AppSettings) {
    private val history = mutableListOf<Pair<String, String>>()

    private val system: String
        get() = "Ты — Асуна, голосовая помощница на телефоне пользователя. " +
            "Отвечай по-русски, тепло и коротко: одно-два предложения. " +
            "Не используй markdown, списки и ссылки, ответ будет озвучен голосом."

    fun reset() = history.clear()

    fun ask(text: String): String {
        if (s.apiKey.isBlank() && !s.baseUrl.contains("localhost")) {
            return "Чтобы я могла отвечать на вопросы, введите ключ ИИ в настройках (кнопка ⚙)."
        }
        history.add("user" to text)
        while (history.size > 12) history.removeAt(0)
        return try {
            val reply = if (s.provider == "anthropic") anthropic() else openai()
            history.add("assistant" to reply)
            reply
        } catch (e: Exception) {
            history.removeAt(history.size - 1)
            "Не получилось связаться с ИИ. Проверьте интернет."
        }
    }

    private fun messages(): JSONArray {
        val arr = JSONArray()
        history.forEach { (role, content) ->
            arr.put(JSONObject().put("role", role).put("content", content))
        }
        return arr
    }

    private fun anthropic(): String {
        val body = JSONObject()
            .put("model", s.effectiveModel())
            .put("max_tokens", 500)
            .put("system", system)
            .put("messages", messages())
        val json = post(
            "https://api.anthropic.com/v1/messages",
            mapOf("x-api-key" to s.apiKey, "anthropic-version" to "2023-06-01"),
            body,
        )
        val content = json.getJSONArray("content")
        val sb = StringBuilder()
        for (i in 0 until content.length()) sb.append(content.getJSONObject(i).optString("text"))
        return sb.toString().trim()
    }

    private fun openai(): String {
        val msgs = JSONArray().put(JSONObject().put("role", "system").put("content", system))
        val past = messages()
        for (i in 0 until past.length()) msgs.put(past.getJSONObject(i))
        val body = JSONObject()
            .put("model", s.effectiveModel())
            .put("max_tokens", 500)
            .put("messages", msgs)
        val headers = if (s.apiKey.isNotBlank()) mapOf("Authorization" to "Bearer ${s.apiKey}") else emptyMap()
        val json = post("${s.baseUrl}/chat/completions", headers, body)
        return json.getJSONArray("choices").getJSONObject(0)
            .getJSONObject("message").getString("content").trim()
    }

    private fun post(url: String, headers: Map<String, String>, body: JSONObject): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 15_000
        conn.readTimeout = 60_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val raw = stream.bufferedReader().use { it.readText() }
        if (code !in 200..299) throw RuntimeException("HTTP $code: ${raw.take(200)}")
        return JSONObject(raw)
    }
}
