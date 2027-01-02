package com.primesyntax.vigil;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Fait tourner le bot (moteur Node embarqué) tant que le téléphone sert de relais au PC. */
public class BotService extends Service {
    interface Listener { void onState(JSONObject state); }

    private static final int NOTE = 47;
    private static final String CHANNEL = "hote";
    static volatile JSONObject state = new JSONObject();
    static volatile Listener listener;
    private static volatile BotService self;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock lock;
    private ConnectivityManager.NetworkCallback net;
    private volatile Process proc;
    private volatile OutputStream stdin;
    private volatile boolean over = false;
    private int fails = 0;
    private long startedAt = 0;

    /* ───────── Commandes ───────── */
    static void ensure(Context c) {
        if (!BotConfig.enabled(c)) return;
        watchdog(c);
        if (self != null) return;
        try {
            Intent i = new Intent(c, BotService.class);
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
        } catch (Exception e) {
            log(c, "service refusé par Android : " + e.getMessage());
        }
    }

    static void disable(Context c) {
        BotConfig.clear(c);
        alarm(c).cancel(tick(c));
        state = new JSONObject();
        BotService s = self;
        if (s != null) s.stopSelf();
        Listener l = listener;
        if (l != null) l.onState(state);
    }

    /** Certains téléphones ferment les services : on vérifie tous les quarts d'heure. */
    private static void watchdog(Context c) {
        alarm(c).setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 15 * 60000L, tick(c));
    }
    private static AlarmManager alarm(Context c) { return (AlarmManager) c.getSystemService(ALARM_SERVICE); }
    private static PendingIntent tick(Context c) {
        return PendingIntent.getBroadcast(c, 1, new Intent(c, BotReceiver.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /* ───────── Service ───────── */
    @Override
    public IBinder onBind(Intent i) { return null; }

    @Override
    public void onCreate() {
        super.onCreate();
        self = this;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Bot sur ce téléphone", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTE, note(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTE, note());
        lock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rempart:hote");
        lock.acquire();
        net = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) { send("{\"c\":\"look\"}"); }
        };
        ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).registerDefaultNetworkCallback(net);
        new Thread(this::launch, "hote").start();
    }

    @Override
    public int onStartCommand(Intent i, int flags, int id) { return START_STICKY; }

    @Override
    public void onDestroy() {
        over = true;
        self = null;
        ui.removeCallbacksAndMessages(null);
        try { ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(net); } catch (Exception e) { /* déjà retiré */ }
        final Process p = proc;
        final PowerManager.WakeLock l = lock;
        send("{\"c\":\"stop\"}");
        // Le temps de rendre la main et d'envoyer les données
        new Thread(() -> {
            try {
                for (int k = 0; p != null && k < 100 && alive(p); k++) Thread.sleep(100);
                if (p != null) p.destroy();
            } catch (InterruptedException e) { /* fin */ }
            if (l.isHeld()) l.release();
        }).start();
        super.onDestroy();
    }

    private static boolean alive(Process p) {
        try { p.exitValue(); return false; } catch (IllegalThreadStateException e) { return true; }
    }

    /* ───────── Moteur ───────── */
    private void launch() {
        if (over) return;
        try {
            JSONObject cfg = BotConfig.load(this);
            if (cfg == null) throw new Exception("configuration illisible, relie de nouveau ce téléphone depuis le PC");
            if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) { cfg.remove("api"); cfg.remove("times"); }
            File code = unpack();
            File home = new File(getFilesDir(), "rempart");
            home.mkdirs();
            cfg.put("c", "start").put("dir", home.getAbsolutePath()).put("version", version()).put("name", name());
            String lib = getApplicationInfo().nativeLibraryDir;
            ProcessBuilder b = new ProcessBuilder(lib + "/libnode.so", "--use-bundled-ca", "--max-old-space-size=256", "--disable-warning=ExperimentalWarning", new File(code, "mobile/hote.js").getAbsolutePath());
            Map<String, String> env = b.environment();
            env.put("LD_LIBRARY_PATH", lib);
            env.put("HOME", home.getAbsolutePath());
            env.put("TMPDIR", getCacheDir().getAbsolutePath());
            env.put("TZ", java.util.TimeZone.getDefault().getID());
            b.directory(home).redirectErrorStream(true);
            startedAt = SystemClock.elapsedRealtime();
            Process p = b.start();
            proc = p;
            stdin = p.getOutputStream();
            if (over) { p.destroy(); return; }
            send(cfg.toString());
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) read(line);
            }
            log(this, "moteur arrêté, code " + p.waitFor());
        } catch (Exception e) {
            log(this, "moteur : " + e);
            fail(e.getMessage());
        }
        proc = null;
        stdin = null;
        if (over) return;
        fails = SystemClock.elapsedRealtime() - startedAt > 600000 ? 0 : fails + 1;
        ui.postDelayed(() -> new Thread(this::launch, "hote").start(), Math.min(60000, 3000L * (fails + 1)));
    }

    private void send(String line) {
        OutputStream o = stdin;
        if (o == null) return;
        new Thread(() -> {
            try { synchronized (o) { o.write((line + "\n").getBytes(StandardCharsets.UTF_8)); o.flush(); } } catch (Exception e) { /* moteur arrêté */ }
        }).start();
    }

    private void read(String line) {
        try {
            JSONObject o = new JSONObject(line);
            String t = o.optString("t");
            if ("log".equals(t)) log(this, o.optString("m"));
            else if ("state".equals(t)) publish(o);
            else if ("ended".equals(t)) ui.post(() -> disable(getApplicationContext()));
        } catch (Exception e) {
            log(this, line);
        }
    }
    private void fail(String m) {
        try { publish(new JSONObject().put("mode", "off").put("error", m)); } catch (Exception e) { /* impossible */ }
    }
    private void publish(JSONObject o) {
        if (over) return;
        state = o;
        getSystemService(NotificationManager.class).notify(NOTE, note());
        Listener l = listener;
        if (l != null) l.onState(o);
    }

    private String version() {
        try { PackageInfo i = getPackageManager().getPackageInfo(getPackageName(), 0); return i.versionName; } catch (Exception e) { return "0.0.0"; }
    }
    private static String name() {
        String m = Build.MODEL == null ? "Téléphone" : Build.MODEL;
        return Build.MANUFACTURER == null || m.toLowerCase().startsWith(Build.MANUFACTURER.toLowerCase()) ? m : Build.MANUFACTURER + " " + m;
    }

    /** Déballe le code du bot une fois par version installée. */
    private File unpack() throws Exception {
        long stamp = getPackageManager().getPackageInfo(getPackageName(), 0).lastUpdateTime;
        File base = new File(getFilesDir(), "hote"), dir = new File(base, String.valueOf(stamp)), done = new File(dir, ".ok");
        if (done.exists()) return dir;
        wipe(base);
        String root = dir.getCanonicalPath() + File.separator;
        byte[] buf = new byte[65536];
        try (ZipInputStream z = new ZipInputStream(getAssets().open("hote.zip"))) {
            ZipEntry e;
            while ((e = z.getNextEntry()) != null) {
                File f = new File(dir, e.getName());
                if (!f.getCanonicalPath().startsWith(root)) throw new Exception("archive invalide");
                f.getParentFile().mkdirs();
                try (OutputStream o = new FileOutputStream(f)) { int n; while ((n = z.read(buf)) > 0) o.write(buf, 0, n); }
            }
        }
        if (!done.createNewFile()) throw new Exception("stockage plein");
        return dir;
    }
    private static void wipe(File f) {
        File[] l = f.listFiles();
        if (l != null) for (File x : l) wipe(x);
        f.delete();
    }

    /* ───────── Notification et journal ───────── */
    private Notification note() {
        JSONObject s = state, h = s.optJSONObject("holder");
        String mode = s.optString("mode"), bot = s.optString("bot"), err = s.isNull("error") ? "" : s.optString("error"), text;
        int g = s.optInt("guilds");
        if ("hold".equals(mode)) text = "online".equals(bot) ? "Le bot tourne sur ce téléphone · " + g + (g > 1 ? " serveurs" : " serveur") : err.isEmpty() ? "Connexion du bot…" : err;
        else if (!err.isEmpty()) text = err;
        else if ("stopped".equals(mode)) text = "Bot arrêté";
        else if ("taking".equals(mode) || "giving".equals(mode)) text = "Passage de main…";
        else if (h != null) text = "En veille · le bot tourne sur " + h.optString("name", "le PC");
        else text = "En veille";
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_hote).setContentTitle("Rempart").setContentText(text).setOngoing(true).setShowWhen(false).setColor(0xFF8B5CF6)
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return b.build();
    }

    static synchronized void log(Context c, String m) {
        try {
            File f = new File(c.getFilesDir(), "hote.log");
            if (f.length() > 1000000) f.renameTo(new File(c.getFilesDir(), "hote.log.1"));
            try (FileWriter w = new FileWriter(f, true)) { w.write((m.startsWith("[") ? "" : "[" + new java.util.Date() + "] ") + m + "\n"); }
        } catch (Exception e) { /* stockage plein */ }
    }
}
