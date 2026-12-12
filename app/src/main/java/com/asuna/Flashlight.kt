package com.asuna

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager

/** Фонарик. Для управления вспышкой не нужно разрешение на камеру. */
object Flashlight {
    @Volatile
    var isOn: Boolean = false
        private set

    /** Возвращает false, если на телефоне нет фонарика. */
    fun set(ctx: Context, on: Boolean): Boolean {
        val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val id = cm.cameraIdList.firstOrNull {
            cm.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        } ?: return false
        cm.setTorchMode(id, on)
        isOn = on
        return true
    }
}
