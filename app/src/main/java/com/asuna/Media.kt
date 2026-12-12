package com.asuna

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.os.Handler
import android.os.Looper
import android.provider.Settings

/** Управление Яндекс Музыкой: включить и поставить на паузу. Нужен доступ к уведомлениям. */
object Media {
    const val YANDEX_MUSIC = "ru.yandex.music"

    /** action: "play" или "pause". Возвращает текст ответа. */
    fun control(ctx: Context, action: String): String {
        val list = sessions(ctx) ?: run {
            ctx.startActivity(
                Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            return "Чтобы я управляла музыкой, разрешите Асуне доступ к уведомлениям. Я открыла настройки."
        }

        val controller = list.firstOrNull { it.packageName == YANDEX_MUSIC }
        if (controller != null) return send(controller, action)

        if (action == "pause") return "Яндекс Музыка сейчас не играет."
        val launch = ctx.packageManager.getLaunchIntentForPackage(YANDEX_MUSIC)
            ?: return "Яндекс Музыка не установлена."
        ctx.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        // Приложению нужно несколько секунд, чтобы создать музыкальную сессию
        Handler(Looper.getMainLooper()).postDelayed({
            sessions(ctx)?.firstOrNull { it.packageName == YANDEX_MUSIC }?.transportControls?.play()
        }, 3000)
        return "Включаю Яндекс Музыку."
    }

    /** Null, если пользователь не разрешил доступ к уведомлениям. */
    private fun sessions(ctx: Context): List<MediaController>? {
        val msm = ctx.getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
        return try {
            msm.getActiveSessions(ComponentName(ctx, MediaAccessService::class.java))
        } catch (e: SecurityException) {
            null
        }
    }

    private fun send(c: MediaController, action: String): String {
        val controls = c.transportControls ?: return "Не получилось управлять музыкой."
        return if (action == "pause") {
            controls.pause()
            "Ставлю на паузу."
        } else {
            controls.play()
            "Включаю музыку."
        }
    }
}
