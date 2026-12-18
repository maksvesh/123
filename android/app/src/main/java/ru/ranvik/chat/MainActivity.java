package ru.ranvik.chat;

import android.os.Bundle;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // Пока идёт генерация, JS в WebView не должен останавливаться при сворачивании окна
    @Override
    public void onPause() {
        super.onPause();
        if (GenerationService.running && getBridge() != null) {
            getBridge().getWebView().resumeTimers();
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(RanvikBluetoothPlugin.class);
        super.onCreate(savedInstanceState);

        // Кнопка «назад» сначала спрашивает страницу, есть ли открытое окно.
        // Если страница ничего не закрыла, передаём «назад» стандартному обработчику Capacitor.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript(
                        "(window.ranvikHandleBack && window.ranvikHandleBack()) === true",
                        value -> {
                            if (!"true".equals(value)) {
                                setEnabled(false);
                                getOnBackPressedDispatcher().onBackPressed();
                                setEnabled(true);
                            }
                        });
            }
        });
    }
}
