package com.asuna

import android.service.notification.NotificationListenerService

/**
 * Пустой сервис. Android разрешает приложению видеть музыкальные плееры (и управлять ими),
 * только если пользователь включил «Доступ к уведомлениям» для Асуны.
 */
class MediaAccessService : NotificationListenerService()
