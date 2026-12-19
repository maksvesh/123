package ru.ranvik.chat;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.content.ClipData;
import android.content.Context;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Base64;
import android.os.Build;
import android.provider.Settings;

import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.UUID;

/**
 * Перенос чатов: системная отправка файла и прямое соединение по Bluetooth (RFCOMM).
 * Оба телефона должны быть сопряжены в системных настройках Bluetooth.
 * Протокол: отправитель шлёт 4 байта длины и UTF-8 JSON; получатель отвечает байтом 1.
 */
@CapacitorPlugin(
    name = "RanvikBluetooth",
    permissions = {
        @Permission(strings = {Manifest.permission.BLUETOOTH_CONNECT}, alias = "bluetooth")
    }
)
public class RanvikBluetoothPlugin extends Plugin {

    private static final UUID APP_UUID = UUID.fromString("6f1b3c2e-8d4a-4f7b-9e21-5c0a7d3e9b14");
    private static final String SERVICE_NAME = "Ranvik Chat";
    private static final int MAX_BYTES = 200 * 1024 * 1024;
    private static final String NO_PERM = "Нет разрешения на Bluetooth. Разрешите его в настройках приложения.";

    private volatile BluetoothServerSocket serverSocket;
    private volatile boolean cancelled;

    private boolean needsRuntimePermission() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S;
    }

    private boolean hasBtPermission() {
        return !needsRuntimePermission() || getPermissionState("bluetooth") == PermissionState.GRANTED;
    }

    // Страница сообщает, идёт ли генерация ответа: тогда приложение не усыпляется в фоне
    @PluginMethod
    public void setGenerating(PluginCall call) {
        boolean on = call.getBoolean("on", false);
        Context ctx = getContext();
        try {
            if (on) {
                Intent i = new Intent(ctx, GenerationService.class);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
                else ctx.startService(i);
            } else {
                ctx.stopService(new Intent(ctx, GenerationService.class));
            }
            call.resolve();
        } catch (Exception e) {
            // фоновый режим не обязателен: без него генерация идёт как раньше
            call.resolve();
        }
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith("https://") && !url.startsWith("http://")) {
            call.reject("Неверная ссылка");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                new CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(getContext(), Uri.parse(url));
                call.resolve();
            } catch (Exception e) {
                call.reject("Не удалось открыть ссылку: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void requestBluetooth(PluginCall call) {
        if (!needsRuntimePermission() || hasBtPermission()) {
            call.resolve();
            return;
        }
        requestPermissionForAlias("bluetooth", call, "bluetoothPermsCallback");
    }

    @PermissionCallback
    private void bluetoothPermsCallback(PluginCall call) {
        if (hasBtPermission()) call.resolve();
        else call.reject(NO_PERM);
    }

    /** Системное окно «Поделиться» с файлом чатов (Bluetooth, почта, мессенджеры). */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String name = call.getString("name", "ranvik-chat.json");
        String data = call.getString("data");
        if (data == null) {
            call.reject("Нет данных для отправки");
            return;
        }
        try {
            shareBytes(safeName(name), "application/json", data.getBytes(StandardCharsets.UTF_8));
            call.resolve();
        } catch (Exception e) {
            call.reject("Не удалось подготовить файл: " + e.getMessage());
        }
    }

    /**
     * Файл из ответа модели. На Android 10+ сохраняется в «Загрузки».
     * На более старых версиях открывается окно «Поделиться», там можно сохранить файл.
     */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = safeName(call.getString("name", "file.txt"));
        String mime = call.getString("mime", "application/octet-stream");
        String b64 = call.getString("base64");
        if (b64 == null) {
            call.reject("Нет данных файла");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(b64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Файл повреждён");
            return;
        }
        try {
            JSObject ret = new JSObject();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                values.put(MediaStore.Downloads.MIME_TYPE, mime);
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("не удалось создать файл в «Загрузках»");
                try (OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) throw new IOException("нет доступа к «Загрузкам»");
                    out.write(bytes);
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(uri, done, null, null);
                ret.put("saved", true);
                ret.put("name", name);
            } else {
                shareBytes(name, mime, bytes);
                ret.put("saved", false);
                ret.put("name", name);
            }
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Не удалось сохранить: " + e.getMessage());
        }
    }

    /** Скачивает APK обновления и открывает системный установщик. */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        String url = call.getString("url");
        String name = safeName(call.getString("name", "ranvik-update.apk"));
        if (url == null) {
            call.reject("Нет адреса обновления");
            return;
        }
        // Устанавливаем только APK с GitHub, по https
        String host;
        try {
            URL parsed = new URL(url);
            host = "https".equals(parsed.getProtocol()) ? parsed.getHost() : "";
        } catch (Exception e) {
            host = "";
        }
        if (!(host.equals("github.com") || host.endsWith(".githubusercontent.com"))) {
            call.reject("Обновление можно скачать только с GitHub по https");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Intent allow = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName()));
            allow.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(allow);
            call.reject("Разрешите установку для Ranvik Chat в открывшемся окне и нажмите «Обновить» ещё раз.");
            return;
        }
        getBridge().execute(() -> {
            try {
                File dir = new File(getContext().getCacheDir(), "updates");
                dir.mkdirs();
                File file = new File(dir, name);
                HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(30000);
                try {
                    if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                        throw new IOException("сервер ответил " + conn.getResponseCode());
                    }
                    try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(file)) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                } catch (Exception e) {
                    file.delete();
                    throw e;
                } finally {
                    conn.disconnect();
                }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent install = new Intent(Intent.ACTION_VIEW);
                install.setDataAndType(uri, "application/vnd.android.package-archive");
                install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(install);
                call.resolve();
            } catch (Exception e) {
                call.reject("Не удалось скачать обновление: " + e.getMessage());
            }
        });
    }

    /** Удаляет скачанные установщики обновлений из кэша. */
    @PluginMethod
    public void cleanupUpdates(PluginCall call) {
        deleteRecursively(new File(getContext().getCacheDir(), "updates"));
        call.resolve();
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) deleteRecursively(c);
        }
        f.delete();
    }

    /** Открывает системную папку «Загрузки», куда сохраняются файлы. */
    @PluginMethod
    public void openDownloads(PluginCall call) {
        Intent view = new Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS);
        view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (view.resolveActivity(getContext().getPackageManager()) == null) {
            // запасной вариант: корень внутреннего хранилища через «Файлы»
            view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload"),
                    "vnd.android.document/directory");
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        try {
            getActivity().startActivity(view);
            call.resolve();
        } catch (Exception e) {
            call.reject("Не удалось открыть «Загрузки». Откройте приложение «Файлы» вручную.");
        }
    }

    private void shareBytes(String name, String mime, byte[] bytes) throws IOException {
        File dir = new File(getContext().getCacheDir(), "exports");
        dir.mkdirs();
        File file = new File(dir, name);
        try (OutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType(mime);
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.setClipData(ClipData.newRawUri("", uri));
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        getActivity().startActivity(Intent.createChooser(send, "Сохранить или отправить"));
    }

    private static String safeName(String name) {
        return name.replaceAll("[^\\p{L}\\p{N}._ -]", "_");
    }

    /** Сопряжённые устройства для прямой отправки. */
    @PluginMethod
    public void listPaired(PluginCall call) {
        if (!hasBtPermission()) {
            call.reject(NO_PERM);
            return;
        }
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null) {
            call.reject("На этом устройстве нет Bluetooth");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Включите Bluetooth");
            return;
        }
        JSArray list = new JSArray();
        try {
            Set<BluetoothDevice> bonded = adapter.getBondedDevices();
            for (BluetoothDevice d : bonded) {
                JSObject o = new JSObject();
                String name = d.getName();
                o.put("name", name == null ? d.getAddress() : name);
                o.put("address", d.getAddress());
                list.put(o);
            }
        } catch (SecurityException e) {
            call.reject(NO_PERM);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("devices", list);
        call.resolve(ret);
    }

    /** Отправка данных выбранному сопряжённому устройству. */
    @PluginMethod
    public void send(PluginCall call) {
        String address = call.getString("address");
        String data = call.getString("data");
        if (address == null || data == null) {
            call.reject("Не указано устройство или данные");
            return;
        }
        if (!hasBtPermission()) {
            call.reject(NO_PERM);
            return;
        }
        getBridge().execute(() -> {
            BluetoothSocket socket = null;
            try {
                BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
                if (adapter == null || !adapter.isEnabled()) throw new IOException("Bluetooth выключен");
                adapter.cancelDiscovery();
                BluetoothDevice device = adapter.getRemoteDevice(address);
                socket = device.createRfcommSocketToServiceRecord(APP_UUID);
                socket.connect();

                byte[] bytes = data.getBytes(StandardCharsets.UTF_8);
                DataOutputStream out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));
                out.writeInt(bytes.length);
                out.write(bytes);
                out.flush();

                DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
                if (in.readByte() != 1) throw new IOException("получатель не подтвердил приём");
                call.resolve();
            } catch (Exception e) {
                call.reject("Отправка не удалась: " + e.getMessage());
            } finally {
                closeQuietly(socket);
            }
        });
    }

    /** Ожидание одного входящего подключения и приём данных. */
    @PluginMethod
    public void receive(PluginCall call) {
        if (!hasBtPermission()) {
            call.reject(NO_PERM);
            return;
        }
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Включите Bluetooth");
            return;
        }
        if (serverSocket != null) {
            call.reject("Приём уже запущен");
            return;
        }
        cancelled = false;
        getBridge().execute(() -> {
            BluetoothSocket socket = null;
            try {
                serverSocket = adapter.listenUsingRfcommWithServiceRecord(SERVICE_NAME, APP_UUID);
                socket = serverSocket.accept();
                closeServer();

                DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
                int len = in.readInt();
                if (len <= 0 || len > MAX_BYTES) throw new IOException("неверный размер данных");
                byte[] bytes = new byte[len];
                in.readFully(bytes);

                DataOutputStream out = new DataOutputStream(socket.getOutputStream());
                out.writeByte(1);
                out.flush();

                String from;
                try {
                    from = socket.getRemoteDevice().getName();
                } catch (SecurityException e) {
                    from = null;
                }
                JSObject ret = new JSObject();
                ret.put("data", new String(bytes, StandardCharsets.UTF_8));
                ret.put("from", from == null ? "" : from);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(cancelled ? "Приём отменён" : "Приём не удался: " + e.getMessage());
            } finally {
                closeQuietly(socket);
                closeServer();
            }
        });
    }

    @PluginMethod
    public void cancelReceive(PluginCall call) {
        cancelled = true;
        closeServer();
        call.resolve();
    }

    private void closeServer() {
        BluetoothServerSocket s = serverSocket;
        serverSocket = null;
        closeQuietly(s);
    }

    private static void closeQuietly(Closeable c) {
        if (c == null) return;
        try {
            c.close();
        } catch (IOException ignored) {
        }
    }
}
