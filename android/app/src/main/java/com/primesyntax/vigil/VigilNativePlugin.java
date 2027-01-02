package com.primesyntax.vigil;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.view.WindowManager;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.util.Collections;

/**
 * Fonctions natives de Vigil sur Android :
 *  · adresses IPv4 du téléphone (pour retrouver le PC sur le même Wi-Fi) ;
 *  · écran maintenu allumé pendant le live ;
 *  · mises à jour : téléchargement de l'APK depuis GitHub puis installateur système.
 */
@CapacitorPlugin(name = "VigilNative")
public class VigilNativePlugin extends Plugin {

    /* ───────── Réseau / écran ───────── */

    @PluginMethod
    public void netInfo(PluginCall call) {
        JSArray ips = new JSArray();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress()) ips.put(a.getHostAddress());
                }
            }
        } catch (Exception e) {
            // aucune interface lisible
        }
        JSObject ret = new JSObject();
        ret.put("ips", ips);
        call.resolve(ret);
    }

    @PluginMethod
    public void keepAwake(final PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", true));
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            call.resolve();
        });
    }

    /* ───────── Bot hébergé par ce téléphone ───────── */

    @Override
    public void load() {
        BotService.listener = st -> notifyListeners("host", hostState());
        BotService.ensure(getContext());
    }

    private JSObject hostState() {
        JSObject r = new JSObject();
        r.put("enabled", BotConfig.enabled(getContext()));
        r.put("state", BotService.state);
        android.os.PowerManager pm = (android.os.PowerManager) getContext().getSystemService(android.content.Context.POWER_SERVICE);
        r.put("battery", pm.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        return r;
    }

    @PluginMethod
    public void hostInfo(PluginCall call) { call.resolve(hostState()); }

    @PluginMethod
    public void hostEnable(PluginCall call) {
        try {
            org.json.JSONObject o = new org.json.JSONObject(call.getString("config", ""));
            for (String k : new String[] { "id", "token", "key", "thread" }) if (o.optString(k).isEmpty()) throw new Exception("Configuration incomplète");
            BotConfig.save(getContext(), o);
            if (Build.VERSION.SDK_INT >= 33) getActivity().requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, 47);
            BotService.ensure(getContext());
            call.resolve(hostState());
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    @PluginMethod
    public void hostDisable(PluginCall call) {
        BotService.disable(getContext());
        call.resolve(hostState());
    }

    /** Sans cette autorisation, Android coupe le réseau du bot quand l'écran reste éteint. */
    @PluginMethod
    public void hostBattery(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
            getActivity().startActivity(i);
        } catch (Exception e) { /* écran absent */ }
        call.resolve();
    }

    /** Xiaomi : « Démarrage automatique », à activer à la main. */
    @PluginMethod
    public void hostAutostart(PluginCall call) {
        Intent i = new Intent().setClassName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity");
        try { getActivity().startActivity(i); } catch (Exception e) {
            getActivity().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName())));
        }
        call.resolve();
    }

    /* ───────── Informations / mises à jour ───────── */

    @PluginMethod
    public void getInfo(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            ret.put("versionName", info.versionName);
        } catch (Exception e) {
            ret.put("versionName", "0.0.0");
        }
        ret.put("manufacturer", Build.MANUFACTURER);
        ret.put("model", Build.MODEL);
        call.resolve(ret);
    }

    @PluginMethod
    public void canInstall(PluginCall call) {
        JSObject ret = new JSObject();
        boolean allowed = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) allowed = getContext().getPackageManager().canRequestPackageInstalls();
        ret.put("allowed", allowed);
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        }
        call.resolve();
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) {
            call.reject("URL invalide");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Aucun navigateur disponible");
        }
    }

    @PluginMethod
    public void downloadAndInstall(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) {
            call.reject("URL invalide");
            return;
        }
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                File dir = new File(getContext().getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("Dossier de cache inaccessible");
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) f.delete();
                File apk = new File(dir, "Vigil-update.apk");

                URL current = new URL(url);
                int redirects = 0;
                while (true) {
                    conn = (HttpURLConnection) current.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(20000);
                    conn.setReadTimeout(60000);
                    conn.setRequestProperty("User-Agent", "Vigil-Android");
                    conn.setRequestProperty("Accept", "application/octet-stream");
                    int code = conn.getResponseCode();
                    if (code >= 300 && code < 400 && redirects < 8) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        current = new URL(current, loc);
                        if (!"https".equals(current.getProtocol())) throw new Exception("Redirection non sécurisée");
                        redirects++;
                        continue;
                    }
                    if (code != 200) throw new Exception("HTTP " + code);
                    break;
                }

                long total = conn.getContentLength();
                long done = 0;
                int lastPercent = -1;
                try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(apk)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        done += n;
                        if (total > 0) {
                            int p = (int) (done * 100 / total);
                            if (p != lastPercent) {
                                lastPercent = p;
                                JSObject ev = new JSObject();
                                ev.put("percent", p);
                                notifyListeners("progress", ev);
                            }
                        }
                    }
                }

                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                call.resolve();
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Erreur inconnue", e);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = call.getString("name", "sauvegarde.json");
        String text = call.getString("text", "");
        try {
            byte[] data = text.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            String where;
            if (Build.VERSION.SDK_INT >= 29) {
                android.content.ContentValues v = new android.content.ContentValues();
                v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "application/json");
                v.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/Rempart");
                Uri uri = getContext().getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new java.io.IOException("Stockage indisponible");
                try (java.io.OutputStream out = getContext().getContentResolver().openOutputStream(uri)) { out.write(data); }
                where = "Téléchargements/Rempart";
            } else {
                java.io.File dir = new java.io.File(getContext().getExternalFilesDir(null), "Rempart");
                dir.mkdirs();
                java.io.File f = new java.io.File(dir, name);
                try (java.io.FileOutputStream out = new java.io.FileOutputStream(f)) { out.write(data); }
                where = f.getAbsolutePath();
            }
            JSObject r = new JSObject();
            r.put("where", where);
            call.resolve(r);
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }
}
