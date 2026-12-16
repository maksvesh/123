package ru.ranvik.chat;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(RanvikBluetoothPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
