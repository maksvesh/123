package com.asuna

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlin.math.roundToInt

/** Погода через Open-Meteo: без ключа. Вызывать из фонового потока. */
object Weather {
    fun reply(city: String): String {
        val geo = getJson(
            "https://geocoding-api.open-meteo.com/v1/search?name=" +
                URLEncoder.encode(city, "UTF-8") + "&count=1&language=ru&format=json"
        )
        val place = geo.optJSONArray("results")?.optJSONObject(0)
            ?: return "Не нашла город $city. Назовите его в именительном падеже, например: Самара."
        val lat = place.getDouble("latitude")
        val lon = place.getDouble("longitude")
        val name = place.getString("name")

        val f = getJson(
            "https://api.open-meteo.com/v1/forecast?latitude=$lat&longitude=$lon" +
                "&current=temperature_2m,apparent_temperature&daily=temperature_2m_max,temperature_2m_min" +
                "&timezone=auto&forecast_days=1"
        )
        val now = f.getJSONObject("current")
        val daily = f.getJSONObject("daily")
        val t = now.getDouble("temperature_2m").roundToInt()
        val feels = now.getDouble("apparent_temperature").roundToInt()
        val tmax = daily.getJSONArray("temperature_2m_max").getDouble(0).roundToInt()
        val tmin = daily.getJSONArray("temperature_2m_min").getDouble(0).roundToInt()
        return "Сейчас в городе $name $t градусов, ощущается как $feels. Сегодня от $tmin до $tmax."
    }

    private fun getJson(url: String): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 10_000
        conn.readTimeout = 10_000
        return JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
    }
}
