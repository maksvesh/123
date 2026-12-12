package com.asuna

import android.content.Context
import android.content.Intent
import java.util.Locale

/**
 * Находит приложение по тому, как его называют вслух.
 * Порядок: свои названия из настроек (как у вас на телефоне), известные приложения, затем название на телефоне.
 */
object AppResolver {
    /** Как называют известные приложения → пакет. */
    private val KNOWN = mapOf(
        "вконтакте" to "com.vkontakte.android",
        "контакте" to "com.vkontakte.android",
        "вк" to "com.vkontakte.android",
        "телеграм" to "org.telegram.messenger",
        "телеграмм" to "org.telegram.messenger",
        "тг" to "org.telegram.messenger",
        "telegram" to "org.telegram.messenger",
        "ютуб" to "com.google.android.youtube",
        "youtube" to "com.google.android.youtube",
        "яндекс музыка" to "ru.yandex.music",
        "яндекс музыку" to "ru.yandex.music",
        "музыка яндекс" to "ru.yandex.music",
        "я музыка" to "ru.yandex.music",
        "яндекс карты" to "ru.yandex.yandexmaps",
        "яндекс браузер" to "com.yandex.browser",
        "яндекс" to "ru.yandex.searchplugin",
        "карты" to "com.google.android.apps.maps",
        "гугл карты" to "com.google.android.apps.maps",
        "почта" to "com.google.android.gm",
        "gmail" to "com.google.android.gm",
        "ватсап" to "com.whatsapp",
        "вотсап" to "com.whatsapp",
        "whatsapp" to "com.whatsapp",
        "инстаграм" to "com.instagram.android",
        "инста" to "com.instagram.android",
        "instagram" to "com.instagram.android",
        "сбер" to "ru.sberbankmobile",
        "сбербанк" to "ru.sberbankmobile",
        "хром" to "com.android.chrome",
        "браузер" to "com.android.chrome",
        "спотифай" to "com.spotify.music",
        "spotify" to "com.spotify.music",
    )

    /** Разбирает строку настроек «вк=sova; тг=augram» в пары. */
    fun userAliases(raw: String): Map<String, String> =
        raw.split(";").mapNotNull { part ->
            val kv = part.split("=", limit = 2)
            if (kv.size == 2 && kv[0].isNotBlank() && kv[1].isNotBlank()) norm(kv[0]) to kv[1].trim() else null
        }.toMap()

    fun open(ctx: Context, spoken: String, userRaw: String): Boolean {
        val name = norm(spoken)
        val pm = ctx.packageManager
        val launchable = pm.queryIntentActivities(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0,
        )

        fun launch(pkg: String): Boolean {
            val intent = pm.getLaunchIntentForPackage(pkg) ?: return false
            ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return true
        }

        // 1. Ваши названия: «вк» → sova (название на вашем телефоне)
        userAliases(userRaw)[name]?.let { target ->
            if (target.contains('.')) {
                if (launch(target)) return true
            } else {
                val t = norm(target)
                val hit = launchable.firstOrNull { norm(it.loadLabel(pm).toString()) == t }
                    ?: launchable.firstOrNull { norm(it.loadLabel(pm).toString()).contains(t) }
                if (hit != null && launch(hit.activityInfo.packageName)) return true
            }
        }

        // 2. Известные приложения
        KNOWN[name]?.let { pkg -> if (launch(pkg)) return true }

        // 3. Название, как оно написано на телефоне
        val hit = launchable.firstOrNull { norm(it.loadLabel(pm).toString()) == name }
            ?: launchable.firstOrNull { norm(it.loadLabel(pm).toString()).contains(name) }
        return hit != null && launch(hit.activityInfo.packageName)
    }

    /** Приводит название к виду «я музыка»: без точек, знаков и лишних пробелов. */
    fun norm(s: String): String =
        s.lowercase(Locale("ru", "RU"))
            .replace('ё', 'е')
            .replace(Regex("[^\\p{L}\\p{N} ]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
}
