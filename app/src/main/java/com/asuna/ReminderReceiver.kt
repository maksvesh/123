package com.asuna

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Срабатывает, когда пришло время напоминания: показываем уведомление. */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val text = intent.getStringExtra("text") ?: return
        Notifier.show(context, (System.currentTimeMillis() % 100_000).toInt(), text)
    }
}
