package com.asuna

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.provider.AlarmClock
import android.provider.Settings as SystemSettings
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Разбор фразы: сначала локальные команды телефона, и только если ни одна не подошла — ИИ.
 * Вызывать из фонового потока.
 */
class Assistant(private val ctx: Context, private val s: AppSettings) {
    private val ai = AiClient(s)
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    fun handle(raw: String): String {
        val t = raw.lowercase(Locale("ru", "RU")).replace('ё', 'е').trim()
        return try {
            route(t) ?: ai.ask(raw)
        } catch (e: Exception) {
            "Не получилось выполнить команду: ${e.message ?: "неизвестная ошибка"}"
        }
    }

    private fun route(t: String): String? {
        fun has(p: String) = Regex(p).containsMatchIn(t)
        fun group(p: String): String? = Regex(p).find(t)?.groupValues?.get(1)?.trim()

        when {
            has("^(пока|выход|до свидания)") -> return "До встречи!"
            has("помощь|что ты умеешь") -> return HELP
            has("который час|сколько времени") -> return "Сейчас " + SimpleDateFormat("HH:mm", Locale("ru")).format(Date()) + "."
            has("какое сегодня число|какая сегодня дата|какой сегодня день") ->
                return "Сегодня " + SimpleDateFormat("d MMMM yyyy, EEEE", Locale("ru")).format(Date()) + "."
            has("погод") -> return Weather.reply(group("погод\\w*\\s+(?:в|во|на)\\s+(.+)") ?: s.city)
            has("сбрось|забудь разговор|новый разговор") -> { ai.reset(); return "Хорошо, начнём заново." }
        }

        // --- фонарик ---
        if (has("фонар")) {
            val on = when {
                has("выключ|погаси|гаси|отключ") -> false
                has("включ|зажги|поставь|вруби") -> true
                else -> !Flashlight.isOn
            }
            return try {
                if (!Flashlight.set(ctx, on)) "На этом телефоне нет фонарика."
                else if (on) "Фонарик включён." else "Фонарик выключен."
            } catch (e: Exception) {
                "Не получилось управлять фонариком: ${e.message ?: "ошибка"}"
            }
        }

        // --- звук ---
        when {
            has("громче") -> { audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI); return "Сделала громче." }
            has("тише") -> { audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI); return "Сделала тише." }
            has("выключи звук|без звука|отключи звук") -> { audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, 0); return "Звук выключен." }
            has("какая громкость|сколько громкости") -> {
                val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                val cur = audio.getStreamVolume(AudioManager.STREAM_MUSIC)
                return "Сейчас громкость ${cur * 100 / max} процентов."
            }
        }
        group("(?:громкост\\w*|звук)\\s*(?:на\\s*)?(\\d{1,3})")?.let { pct ->
            val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            val level = (pct.toInt().coerceIn(0, 100) * max) / 100
            audio.setStreamVolume(AudioManager.STREAM_MUSIC, level, AudioManager.FLAG_SHOW_UI)
            return "Громкость $pct процентов."
        }

        // --- яркость (нужно разрешение «Изменение системных настроек») ---
        when {
            has("ярче|больше яркост|увеличь яркост|прибавь яркост") -> return changeBrightness(+20)
            has("темнее|меньше яркост|уменьши яркост|убавь яркост") -> return changeBrightness(-20)
            has("какая яркость|сколько яркости") -> return "Сейчас яркость ${currentBrightness()} процентов."
        }
        group("яркост\\w*\\s*(?:на\\s*)?(\\d{1,3})")?.let { pct -> return setBrightness(pct.toInt()) }

        // --- таймер: отдаём системным часам ---
        Regex("таймер\\s+на\\s+(\\d+)\\s*(сек\\w*|мин\\w*|час\\w*)").find(t)?.let { m ->
            val n = m.groupValues[1].toInt()
            val seconds = n * unitSeconds(m.groupValues[2])
            return startTimer(seconds)
        }

        // --- напоминание ---
        Regex("напомни\\s+через\\s+(\\d+|одну|полчаса)\\s*(сек\\w*|мин\\w*|час\\w*)?\\s+(.+)").find(t)?.let { m ->
            val amount = when (m.groupValues[1]) {
                "одну" -> 1L
                "полчаса" -> 0L
                else -> m.groupValues[1].toLong()
            }
            val unit = if (m.groupValues[1] == "полчаса") 1800L else amount * unitSeconds(m.groupValues[2].ifEmpty { "мин" })
            return remind(unit, m.groupValues[3])
        }

        // --- открыть поиск в браузере (раньше, чем «открой приложение») ---
        Regex("^(?:открой|покажи) (?:в браузере )?поиск(?: в интернете)?\\s*(.*)").find(t)?.let { m ->
            val q = m.groupValues[1].trim()
            openUrl(s.searchUrl() + URLEncoder.encode(q, "UTF-8"))
            return if (q.isEmpty()) "Открываю поиск." else "Ищу в браузере: $q."
        }

        // --- открыть приложение ---
        group("^(?:открой|запусти)\\s+(.+)")?.let { name ->
            return if (openApp(name)) "Открываю $name." else "Не нашла приложение «$name». Проверьте, что оно установлено."
        }
        // --- поиск с ответом, как у голосового помощника: ИИ ищет в интернете и отвечает ---
        Regex("^(?:найди|поищи|загугли|узнай|найди в интернете)\\s+(?:в интернете\\s+)?(.+)").find(t)?.let { m ->
            return ai.ask("Найди в интернете актуальную информацию и коротко ответь: ${m.groupValues[1].trim()}")
        }

        // --- не команда: это разговор ---
        if (Regex("^(громче|тише|звук|громкост|яркост|ярче|темнее|открой|включи|выключи|поставь|напомни|сделай)")
                .containsMatchIn(t)) {
            return "Не поняла команду. Скажите «помощь», и я перечислю, что умею."
        }
        return null
    }

    // ---------- помощники ----------

    private fun unitSeconds(u: String): Long = when {
        u.startsWith("сек") -> 1L
        u.startsWith("мин") -> 60L
        else -> 3600L
    }

    private fun startTimer(seconds: Long): String {
        val i = Intent(AlarmClock.ACTION_SET_TIMER)
            .putExtra(AlarmClock.EXTRA_LENGTH, seconds.toInt())
            .putExtra(AlarmClock.EXTRA_MESSAGE, "Таймер Асуны")
            .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            ctx.startActivity(i)
            "Таймер поставлен."
        } catch (e: ActivityNotFoundException) {
            "На телефоне нет приложения часов, которое умеет ставить таймеры."
        }
    }

    private fun remind(seconds: Long, text: String): String {
        val intent = Intent(ctx, ReminderReceiver::class.java).putExtra("text", text)
        val pi = PendingIntent.getBroadcast(
            ctx, System.currentTimeMillis().toInt(), intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        // Неточный будильник: не требует спец-разрешения и достаточен для напоминаний
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + seconds * 1000, pi)
        return "Хорошо, напомню: $text."
    }

    private fun openApp(name: String): Boolean {
        val pm = ctx.packageManager
        val launchable = pm.queryIntentActivities(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0,
        )
        val hit = launchable.firstOrNull {
            it.loadLabel(pm).toString().lowercase(Locale("ru", "RU")).contains(name)
        } ?: return false
        val launch = pm.getLaunchIntentForPackage(hit.activityInfo.packageName) ?: return false
        ctx.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }

    private fun openUrl(url: String) {
        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun currentBrightness(): Int {
        val raw = SystemSettings.System.getInt(ctx.contentResolver, SystemSettings.System.SCREEN_BRIGHTNESS, 128)
        return raw * 100 / 255
    }

    private fun changeBrightness(delta: Int): String = setBrightness((currentBrightness() + delta).coerceIn(0, 100))

    private fun setBrightness(percent: Int): String {
        if (!SystemSettings.System.canWrite(ctx)) {
            ctx.startActivity(
                Intent(SystemSettings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:${ctx.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            return "Разрешите Асуне менять яркость: я открыла нужный экран настроек."
        }
        val p = percent.coerceIn(0, 100)
        SystemSettings.System.putInt(ctx.contentResolver, SystemSettings.System.SCREEN_BRIGHTNESS_MODE,
            SystemSettings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
        SystemSettings.System.putInt(ctx.contentResolver, SystemSettings.System.SCREEN_BRIGHTNESS,
            (p * 255 / 100).coerceIn(1, 255))
        return "Яркость $p процентов."
    }

    companion object {
        const val HELP = "Я умею: сказать время и погоду, сделать громче или тише, поставить таймер, " +
            "напомнить через время, открыть приложение, поискать в Яндексе, менять яркость. " +
            "Всё остальное я обсуждаю с помощью ИИ."
    }
}
