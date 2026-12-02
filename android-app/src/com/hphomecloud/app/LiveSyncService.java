package com.hphomecloud.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public class LiveSyncService extends Service {

    private static final String TAG = "LiveSyncService";
    public static final String PREFS_NAME = "PrivateServerPrefs";
    public static final String KEY_SERVER_URL = "server_url";
    public static final String KEY_SYNC_TREE_URI = "sync_tree_uri";
    public static final String KEY_SYNC_TREE_URIS = "sync_tree_uris_v3";
    public static final String KEY_FULL_STORAGE_ENABLED = "full_storage_enabled";
    public static final String KEY_SYNC_DEVICE_ID = "sync_device_id";
    public static final String KEY_SYNC_TOKEN = "sync_auth_token";

    public static final String USB_FALLBACK_URL = "http://127.0.0.1:8081";
    public static final String HOTSPOT_URL = "http://192.168.137.1:8081";
    public static final String DEFAULT_SERVER_URL = HOTSPOT_URL;

    public static final String ACTION_START_OR_RECONNECT = "com.hphomecloud.app.START_OR_RECONNECT";
    public static final String ACTION_STOP = "com.hphomecloud.app.STOP";
    public static final String EXTRA_FORCE_RECONNECT = "force_reconnect";

    private static final String CHANNEL_ID = "private_server_live_rpc";
    private static final int NOTIFICATION_ID = 101;
    private static final int WATCHDOG_JOB_ID = 7071;
    private static final String LIVE_CONFIG_FILE = "live_rpc_config.json";
    private static final Object CONFIG_IO_LOCK = new Object();

    private volatile boolean serviceDestroyed = false;
    private volatile Socket activeWsSocket = null;
    private final Object wsWakeLock = new Object();
    private ExecutorService wsRpcExecutor;
    private ExecutorService wsHandlerPool;
    private ConnectivityManager.NetworkCallback networkCallback;
    private PowerManager.WakeLock cpuWakeLock;
    private WifiManager.WifiLock wifiLock;

    private static class AndroidUploadSession {
        boolean isNative;
        File tmpFile;
        File finalFile;
        FileOutputStream nativeOut;
        Uri docUri;
        OutputStream safOut;
        long bytesWritten;
    }

    private static class SafChildMeta {
        String docId;
        Uri docUri;
        String name;
        boolean isDir;
        long size;
        long lastModified;
    }

    public static class LiveFolderMount {
        public String name;
        public Uri treeUri;
    }

    private final Map<String, AndroidUploadSession> rpcUploads = new ConcurrentHashMap<String, AndroidUploadSession>();

    private static JSONObject readLiveConfig(Context ctx) {
        synchronized (CONFIG_IO_LOCK) {
            JSONObject obj = new JSONObject();
            if (ctx == null) return obj;
            File f = new File(ctx.getFilesDir(), LIVE_CONFIG_FILE);
            if (f.exists()) {
                try {
                    FileInputStream fis = new FileInputStream(f);
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
                    fis.close();
                    obj = new JSONObject(bos.toString("UTF-8"));
                    return obj;
                } catch (Exception e) {}
            }
            // Fallback migrate from SharedPreferences on first read
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String devId = prefs.getString(KEY_SYNC_DEVICE_ID, "");
                String token = prefs.getString(KEY_SYNC_TOKEN, "");
                String srv = prefs.getString(KEY_SERVER_URL, "");
                String mountsRaw = prefs.getString(KEY_SYNC_TREE_URIS, "");
                if (!devId.isEmpty()) obj.put("deviceId", devId);
                if (!token.isEmpty()) obj.put("token", token);
                if (!srv.isEmpty()) obj.put("serverUrl", srv);
                if (prefs.contains(KEY_FULL_STORAGE_ENABLED)) {
                    obj.put("fullStorageEnabled", prefs.getBoolean(KEY_FULL_STORAGE_ENABLED, true));
                }
                if (!mountsRaw.isEmpty()) {
                    obj.put("mounts", new JSONArray(mountsRaw));
                }
            } catch (Exception e) {}
            return obj;
        }
    }

    private static void writeLiveConfig(Context ctx, JSONObject obj) {
        synchronized (CONFIG_IO_LOCK) {
            if (ctx == null || obj == null) return;
            try {
                File f = new File(ctx.getFilesDir(), LIVE_CONFIG_FILE);
                File tmp = new File(ctx.getFilesDir(), LIVE_CONFIG_FILE + ".tmp");
                FileOutputStream fos = new FileOutputStream(tmp);
                fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
                fos.flush();
                fos.close();
                if (!tmp.renameTo(f)) {
                    FileOutputStream fos2 = new FileOutputStream(f);
                    fos2.write(obj.toString().getBytes(StandardCharsets.UTF_8));
                    fos2.flush();
                    fos2.close();
                    tmp.delete();
                }
            } catch (Exception e) {
                Log.e(TAG, "writeLiveConfig failed: " + e.getMessage());
            }
        }
    }

    public static boolean hasCredentials(Context ctx) {
        JSONObject cfg = readLiveConfig(ctx);
        String devId = cfg.optString("deviceId", "");
        String token = cfg.optString("token", "");
        return !devId.isEmpty() && !token.isEmpty();
    }

    public static void saveDeviceCredentials(Context ctx, String devId, String token, String serverUrl) {
        if (ctx == null || devId == null || devId.isEmpty() || token == null || token.isEmpty()) return;
        JSONObject cfg = readLiveConfig(ctx);
        try {
            cfg.put("deviceId", devId);
            cfg.put("token", token);
            if (serverUrl != null && !serverUrl.trim().isEmpty()) {
                cfg.put("serverUrl", serverUrl.trim());
            }
        } catch (Exception e) {}
        writeLiveConfig(ctx, cfg);
        ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putString(KEY_SYNC_DEVICE_ID, devId)
            .putString(KEY_SYNC_TOKEN, token)
            .apply();
    }

    public static void setServerUrlConfig(Context ctx, String serverUrl) {
        if (ctx == null || serverUrl == null || serverUrl.trim().isEmpty()) return;
        JSONObject cfg = readLiveConfig(ctx);
        try { cfg.put("serverUrl", serverUrl.trim()); } catch (Exception e) {}
        writeLiveConfig(ctx, cfg);
    }

    public static void setRemoteUrlConfig(Context ctx, String remoteUrl) {
        if (ctx == null || remoteUrl == null || remoteUrl.trim().isEmpty()) return;
        JSONObject cfg = readLiveConfig(ctx);
        try { cfg.put("remoteUrl", remoteUrl.trim()); } catch (Exception e) {}
        writeLiveConfig(ctx, cfg);
    }

    public static void clearDeviceCredentials(Context ctx) {
        if (ctx == null) return;
        JSONObject cfg = readLiveConfig(ctx);
        cfg.remove("deviceId");
        cfg.remove("token");
        writeLiveConfig(ctx, cfg);
        ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .remove(KEY_SYNC_DEVICE_ID)
            .remove(KEY_SYNC_TOKEN)
            .apply();
    }

    public static void scheduleWatchdog(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < 21) return;
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            ComponentName comp = new ComponentName(ctx, LiveWatchdogJobService.class);
            JobInfo.Builder b = new JobInfo.Builder(WATCHDOG_JOB_ID, comp)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .setPeriodic(15 * 60 * 1000L);
            js.schedule(b.build());
        } catch (Exception e) {}
    }

    public static void cancelWatchdog(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < 21) return;
        try {
            JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js != null) js.cancel(WATCHDOG_JOB_ID);
        } catch (Exception e) {}
    }

    public static boolean hasFullStoragePermission(Context ctx) {
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return ctx.checkSelfPermission("android.permission.READ_EXTERNAL_STORAGE") == PackageManager.PERMISSION_GRANTED
            && ctx.checkSelfPermission("android.permission.WRITE_EXTERNAL_STORAGE") == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean isFullStorageLive(Context ctx) {
        if (!hasFullStoragePermission(ctx)) return false;
        JSONObject cfg = readLiveConfig(ctx);
        return cfg.optBoolean("fullStorageEnabled", true);
    }

    public static void setFullStorageEnabled(Context ctx, boolean enabled) {
        if (ctx == null) return;
        JSONObject cfg = readLiveConfig(ctx);
        try { cfg.put("fullStorageEnabled", enabled); } catch (Exception e) {}
        writeLiveConfig(ctx, cfg);
        ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean(KEY_FULL_STORAGE_ENABLED, enabled)
            .apply();
    }

    public static void startOrReconnect(Context ctx) {
        startOrReconnect(ctx, false);
    }

    public static void startOrReconnect(Context ctx, boolean forceReconnect) {
        if (ctx == null) return;
        if (!hasCredentials(ctx)) {
            Log.i(TAG, "Skipping start: no registered deviceId/token yet");
            return;
        }
        scheduleWatchdog(ctx);

        Intent i = new Intent(ctx, LiveSyncService.class);
        i.setAction(ACTION_START_OR_RECONNECT);
        i.putExtra(EXTRA_FORCE_RECONNECT, forceReconnect);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception e) {
            Log.e(TAG, "startForegroundService failed: " + e.getMessage());
        }
    }

    public static void stopLiveService(Context ctx) {
        if (ctx == null) return;
        cancelWatchdog(ctx);
        clearDeviceCredentials(ctx);
        Intent i = new Intent(ctx, LiveSyncService.class);
        i.setAction(ACTION_STOP);
        try {
            ctx.startService(i);
        } catch (Exception e) {
            try { ctx.stopService(i); } catch (Exception e2) {}
        }
    }

    public static synchronized List<LiveFolderMount> getSavedLiveFolders(Context ctx) {
        List<LiveFolderMount> list = new ArrayList<LiveFolderMount>();
        if (ctx == null) return list;
        JSONObject cfg = readLiveConfig(ctx);
        JSONArray arr = cfg.optJSONArray("mounts");

        if (arr != null && arr.length() > 0) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String name = obj.optString("name", "").trim();
                String uriStr = obj.optString("uri", "").trim();
                if (!name.isEmpty() && !uriStr.isEmpty()) {
                    LiveFolderMount m = new LiveFolderMount();
                    m.name = name;
                    m.treeUri = Uri.parse(uriStr);
                    list.add(m);
                }
            }
        } else {
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String legacy = prefs.getString(KEY_SYNC_TREE_URI, null);
            if (legacy != null && !legacy.isEmpty()) {
                try {
                    Uri u = Uri.parse(legacy);
                    String docId = DocumentsContract.getTreeDocumentId(u);
                    String name = resolveTreeDisplayName(ctx, u, docId);
                    LiveFolderMount m = new LiveFolderMount();
                    m.name = name;
                    m.treeUri = u;
                    list.add(m);
                    saveLiveFolders(ctx, list);
                } catch (Exception e) {}
            }
        }
        return list;
    }

    private static String resolveTreeDisplayName(Context ctx, Uri treeUri, String docId) {
        Cursor cursor = null;
        try {
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            cursor = ctx.getContentResolver().query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                String n = cursor.getString(0);
                if (n != null && !n.trim().isEmpty()) return n.trim();
            }
        } catch (Exception e) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return "PhoneFolder";
    }

    private static synchronized void saveLiveFolders(Context ctx, List<LiveFolderMount> list) {
        JSONArray arr = new JSONArray();
        for (LiveFolderMount m : list) {
            try {
                JSONObject o = new JSONObject();
                o.put("name", m.name);
                o.put("uri", m.treeUri.toString());
                arr.put(o);
            } catch (Exception e) {}
        }
        JSONObject cfg = readLiveConfig(ctx);
        try { cfg.put("mounts", arr); } catch (Exception e) {}
        writeLiveConfig(ctx, cfg);
        ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putString(KEY_SYNC_TREE_URIS, arr.toString())
            .apply();
    }

    public static synchronized int addLiveFolderMount(Context ctx, String displayName, Uri treeUri) {
        if (ctx == null || treeUri == null) return 0;
        List<LiveFolderMount> list = getSavedLiveFolders(ctx);
        String targetStr = treeUri.toString();
        for (LiveFolderMount existing : list) {
            if (existing.treeUri.toString().equals(targetStr)) {
                return list.size();
            }
        }
        String baseName = (displayName == null || displayName.trim().isEmpty()) ? "PhoneFolder" : displayName.trim().replace("/", "_");
        String candidate = baseName;
        int suffix = 2;
        while (true) {
            boolean collision = false;
            for (LiveFolderMount existing : list) {
                if (existing.name.equalsIgnoreCase(candidate)) {
                    collision = true;
                    break;
                }
            }
            if (!collision) break;
            candidate = baseName + " (" + suffix + ")";
            suffix++;
        }
        LiveFolderMount m = new LiveFolderMount();
        m.name = candidate;
        m.treeUri = treeUri;
        list.add(m);
        saveLiveFolders(ctx, list);
        return list.size();
    }

    public static synchronized boolean removeLiveFolderMount(Context ctx, String mountName) {
        if (ctx == null || mountName == null) return false;
        List<LiveFolderMount> list = getSavedLiveFolders(ctx);
        List<LiveFolderMount> next = new ArrayList<LiveFolderMount>();
        boolean removed = false;
        for (LiveFolderMount m : list) {
            if (m.name.equals(mountName)) {
                removed = true;
            } else {
                next.add(m);
            }
        }
        if (removed) {
            saveLiveFolders(ctx, next);
            if (next.isEmpty()) {
                ctx.getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().remove(KEY_SYNC_TREE_URI).apply();
            }
        }
        return removed;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Log.i(TAG, "LiveSyncService onCreate");
        startForegroundWithNotification();
        acquireBackgroundLocks();
        registerNetworkWatcher();
        wsHandlerPool = Executors.newCachedThreadPool();
        wsRpcExecutor = Executors.newSingleThreadExecutor();
        wsRpcExecutor.execute(new Runnable() {
            @Override
            public void run() {
                runWebSocketLoop();
            }
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForegroundWithNotification();
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            Log.i(TAG, "Stopping LiveSyncService by explicit user sign-out");
            serviceDestroyed = true;
            reconnectWsRpcNow(true);
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        boolean force = intent != null && intent.getBooleanExtra(EXTRA_FORCE_RECONNECT, false);
        reconnectWsRpcNow(force);
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (hasCredentials(this)) {
            Log.i(TAG, "Task removed from Recents; keeping :live service active");
            scheduleWatchdog(getApplicationContext());
            Intent restartIntent = new Intent(getApplicationContext(), LiveSyncService.class);
            restartIntent.setAction(ACTION_START_OR_RECONNECT);
            int piFlags = PendingIntent.FLAG_ONE_SHOT;
            if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                pi = PendingIntent.getForegroundService(getApplicationContext(), 102, restartIntent, piFlags);
            } else {
                pi = PendingIntent.getService(getApplicationContext(), 102, restartIntent, piFlags);
            }
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am != null && pi != null) {
                am.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + 800, pi);
            }
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "LiveSyncService onDestroy");
        serviceDestroyed = true;
        unregisterNetworkWatcher();
        releaseBackgroundLocks();
        try { if (activeWsSocket != null) activeWsSocket.close(); } catch (Exception e) {}
        synchronized (wsWakeLock) { wsWakeLock.notifyAll(); }
        if (wsRpcExecutor != null) wsRpcExecutor.shutdownNow();
        if (wsHandlerPool != null) wsHandlerPool.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundWithNotification() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "Private Server Live Stream",
                    NotificationManager.IMPORTANCE_LOW
                );
                ch.setDescription("Keeps live WebSocket device file manager connected 24/7");
                ch.setShowBadge(false);
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.createNotificationChannel(ch);
            }

            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent contentPi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

            Notification.Builder nb = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

            nb.setContentTitle("Private Server Live 24/7")
              .setContentText("Phone File Manager streaming continuously over WebSocket")
              .setSmallIcon(android.R.drawable.stat_sys_upload_done)
              .setOngoing(true)
              .setContentIntent(contentPi);

            Notification notif = nb.build();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notif);
            }
        } catch (Exception e) {
            Log.e(TAG, "startForegroundWithNotification error: " + e.getMessage());
        }
    }

    private void acquireBackgroundLocks() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                cpuWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PrivateServer:LiveRpcWake");
                cpuWakeLock.setReferenceCounted(false);
                cpuWakeLock.acquire();
            }
        } catch (Exception e) {}
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "PrivateServer:LiveRpcWifi");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        } catch (Exception e) {}
    }

    private void releaseBackgroundLocks() {
        try { if (cpuWakeLock != null && cpuWakeLock.isHeld()) cpuWakeLock.release(); } catch (Exception e) {}
        try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Exception e) {}
    }

    private void registerNetworkWatcher() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    reconnectWsRpcNow(true);
                }
                @Override
                public void onLost(Network network) {
                    reconnectWsRpcNow(true);
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception e) {}
    }

    private void unregisterNetworkWatcher() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && networkCallback != null) {
                cm.unregisterNetworkCallback(networkCallback);
            }
        } catch (Exception e) {}
    }

    private boolean isVpnActive() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network[] networks = cm.getAllNetworks();
            for (Network net : networks) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
            }
        } catch (Exception e) {}
        return false;
    }

    private boolean isTcpReachable(String baseUrl) {
        Socket s = null;
        try {
            URL u = new URL(baseUrl);
            int port = u.getPort() > 0 ? u.getPort() : ("https".equalsIgnoreCase(u.getProtocol()) ? 443 : 80);
            s = new Socket();
            s.connect(new InetSocketAddress(u.getHost(), port), 1500);
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            try { if (s != null) s.close(); } catch (Exception e) {}
        }
    }

    private String resolveReachableServerUrl() {
        JSONObject cfg = readLiveConfig(this);
        String saved = cfg.optString("serverUrl", "");
        String remoteUrl = cfg.optString("remoteUrl", "");
        if (saved.isEmpty()) {
            saved = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_SERVER_URL, DEFAULT_SERVER_URL);
        }
        String[] candidates = new String[]{ saved, HOTSPOT_URL, remoteUrl, USB_FALLBACK_URL };
        for (String c : candidates) {
            if (c != null && !c.isEmpty() && isTcpReachable(c)) {
                return c;
            }
        }
        if (remoteUrl != null && !remoteUrl.isEmpty()) return remoteUrl;
        return saved != null && !saved.isEmpty() ? saved : DEFAULT_SERVER_URL;
    }

    private void reconnectWsRpcNow(boolean closeExistingSocket) {
        if (closeExistingSocket) {
            try {
                Socket s = activeWsSocket;
                if (s != null) s.close();
            } catch (Exception e) {}
        }
        synchronized (wsWakeLock) {
            wsWakeLock.notifyAll();
        }
    }

    private String sanitizeSingleSegment(String name) throws Exception {
        if (name == null) throw new Exception("Invalid item name");
        String s = name.trim();
        if (s.isEmpty() || ".".equals(s) || "..".equals(s) || s.contains("/") || s.contains("\\") || s.indexOf('\0') >= 0) {
            throw new Exception("Invalid item name");
        }
        return s;
    }

    // ================= NATIVE FULL INTERNAL STORAGE (ALL FILES ACCESS) =================
    private File resolveNativeFile(String subPath, String itemName) throws Exception {
        File root = Environment.getExternalStorageDirectory();
        if (root == null) throw new Exception("Internal storage unavailable");
        String rootCanon = root.getCanonicalPath();
        String cleanSub = (subPath == null ? "/" : subPath).replace("\\", "/").replaceAll("^/+", "");
        if (cleanSub.contains("..") || cleanSub.indexOf('\0') >= 0) throw new Exception("Invalid path");

        File dirTarget = cleanSub.isEmpty() ? root : new File(root, cleanSub);
        String dirCanon = dirTarget.getCanonicalPath();
        if (!dirCanon.equals(rootCanon) && !dirCanon.startsWith(rootCanon + File.separator)) {
            throw new Exception("Path escape forbidden");
        }
        if (itemName == null) return dirTarget;
        String safeName = sanitizeSingleSegment(itemName);
        File fullTarget = new File(dirTarget, safeName);
        String fullCanon = fullTarget.getCanonicalPath();
        if (!fullCanon.equals(rootCanon) && !fullCanon.startsWith(rootCanon + File.separator)) {
            throw new Exception("Path escape forbidden");
        }
        return fullTarget;
    }

    private void deleteNativeRecursive(File f) throws Exception {
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteNativeRecursive(c);
            }
        }
        if (!f.delete()) {
            throw new Exception("Failed to delete " + f.getName());
        }
    }

    // ================= SAF MULTI-FOLDER HELPERS =================
    private SafChildMeta findSafChild(Uri treeUri, String parentDocId, String targetName) {
        ContentResolver resolver = getContentResolver();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        Cursor cursor = null;
        try {
            cursor = resolver.query(childrenUri, projection, null, null, null);
            if (cursor == null) return null;
            while (cursor.moveToNext()) {
                String docId = cursor.getString(0);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                long size = cursor.isNull(3) ? 0 : cursor.getLong(3);
                long mtime = cursor.isNull(4) ? 0 : cursor.getLong(4);
                if (name != null && name.equals(targetName)) {
                    SafChildMeta m = new SafChildMeta();
                    m.docId = docId;
                    m.docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    m.name = name;
                    m.isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                    m.size = size;
                    m.lastModified = mtime;
                    return m;
                }
            }
        } catch (Exception e) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return null;
    }

    private String walkSafDirDocId(Uri treeUri, String rootDocId, List<String> subSegments, boolean createMissing) {
        String curDocId = rootDocId;
        for (String seg : subSegments) {
            SafChildMeta existing = findSafChild(treeUri, curDocId, seg);
            if (existing != null) {
                if (!existing.isDir) return null;
                curDocId = existing.docId;
                continue;
            }
            if (!createMissing) return null;
            try {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, curDocId);
                Uri created = DocumentsContract.createDocument(getContentResolver(), parentUri, DocumentsContract.Document.MIME_TYPE_DIR, seg);
                if (created == null) return null;
                curDocId = DocumentsContract.getDocumentId(created);
            } catch (Exception e) {
                return null;
            }
        }
        return curDocId;
    }

    private static class ResolvedMountPath {
        LiveFolderMount mount;
        String rootDocId;
        List<String> subSegments;
    }

    private ResolvedMountPath resolveMountForPath(String subPath, List<LiveFolderMount> mounts) throws Exception {
        String clean = (subPath == null ? "/" : subPath).replace("\\", "/");
        String[] rawParts = clean.split("/");
        List<String> segs = new ArrayList<String>();
        for (String p : rawParts) {
            if (p == null || p.isEmpty() || ".".equals(p)) continue;
            if ("..".equals(p)) throw new Exception("Invalid path");
            segs.add(p);
        }
        if (segs.isEmpty()) return null;
        String mountName = segs.get(0);
        LiveFolderMount matched = null;
        for (LiveFolderMount m : mounts) {
            if (m.name.equals(mountName)) {
                matched = m;
                break;
            }
        }
        if (matched == null) return null;
        ResolvedMountPath rm = new ResolvedMountPath();
        rm.mount = matched;
        rm.rootDocId = DocumentsContract.getTreeDocumentId(matched.treeUri);
        rm.subSegments = segs.subList(1, segs.size());
        return rm;
    }

    private long[] countSafFolderRecursive(Uri treeUri, String docId) {
        long files = 0;
        long bytes = 0;
        ContentResolver resolver = getContentResolver();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId);
        String[] proj = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE
        };
        Cursor cursor = null;
        try {
            cursor = resolver.query(childrenUri, proj, null, null, null);
            if (cursor != null) {
                while (cursor.moveToNext()) {
                    String cId = cursor.getString(0);
                    String name = cursor.getString(1);
                    String mime = cursor.getString(2);
                    long sz = cursor.isNull(3) ? 0 : cursor.getLong(3);
                    if (name == null || name.startsWith(".")) continue;
                    if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                        long[] sub = countSafFolderRecursive(treeUri, cId);
                        files += sub[0];
                        bytes += sub[1];
                    } else {
                        files++;
                        bytes += sz;
                    }
                }
            }
        } catch (Exception e) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return new long[]{files, bytes};
    }

    private JSONObject computeSafStatsSnapshot() {
        JSONObject out = new JSONObject();
        try {
            if (isFullStorageLive(this)) {
                File root = Environment.getExternalStorageDirectory();
                long totalBytes = root != null ? root.getTotalSpace() : 0;
                long freeBytes = root != null ? root.getFreeSpace() : 0;
                File[] top = root != null ? root.listFiles() : null;
                out.put("totalFiles", top != null ? top.length : 0);
                out.put("totalBytes", Math.max(0, totalBytes - freeBytes));
                out.put("fullFileManager", true);
                out.put("lastSync", formatIsoDate(System.currentTimeMillis()));
                return out;
            }
            List<LiveFolderMount> mounts = getSavedLiveFolders(this);
            long totalFiles = 0;
            long totalBytes = 0;
            for (LiveFolderMount m : mounts) {
                try {
                    String rId = DocumentsContract.getTreeDocumentId(m.treeUri);
                    long[] counts = countSafFolderRecursive(m.treeUri, rId);
                    totalFiles += counts[0];
                    totalBytes += counts[1];
                } catch (Exception e) {}
            }
            out.put("totalFiles", totalFiles);
            out.put("totalBytes", totalBytes);
            out.put("liveFoldersCount", mounts.size());
            out.put("lastSync", formatIsoDate(System.currentTimeMillis()));
        } catch (Exception e) {}
        return out;
    }

    private String formatIsoDate(long millis) {
        try {
            if (millis <= 0) millis = System.currentTimeMillis();
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
            return sdf.format(new Date(millis));
        } catch (Exception e) {
            return "";
        }
    }

    private JSONObject handleRpcMethod(String method, JSONObject params) throws Exception {
        if ("ping".equals(method)) {
            JSONObject r = new JSONObject();
            r.put("pong", true);
            r.put("time", System.currentTimeMillis());
            return r;
        }

        boolean fullNative = isFullStorageLive(this);
        List<LiveFolderMount> mounts = getSavedLiveFolders(this);
        String subPath = params != null ? params.optString("path", "/") : "/";

        // If hitting a manually added external SAF mount (e.g., SD card / OTG), route via SAF cleanly
        ResolvedMountPath safMount = resolveMountForPath(subPath, mounts);
        boolean useNative = fullNative && (safMount == null || new File(Environment.getExternalStorageDirectory(), safMount.mount.name).exists());

        if (useNative) {
            return handleNativeRpcMethod(method, params, subPath, mounts);
        }

        if (mounts.isEmpty()) {
            if ("list".equals(method)) {
                JSONObject r = new JSONObject();
                r.put("items", new JSONArray());
                return r;
            }
            throw new Exception("Tap 'Enable Full File Manager' or 'Add Live Folder' on the phone app first.");
        }

        return handleSafRpcMethod(method, params, subPath, mounts, safMount);
    }

    private JSONObject handleNativeRpcMethod(String method, JSONObject params, String subPath, List<LiveFolderMount> extraMounts) throws Exception {
        if ("list".equals(method)) {
            File dir = resolveNativeFile(subPath, null);
            JSONArray items = new JSONArray();
            java.util.Set<String> seen = new java.util.HashSet<String>();
            if (dir.exists() && dir.isDirectory()) {
                File[] children = dir.listFiles();
                if (children != null) {
                    for (File f : children) {
                        String name = f.getName();
                        if (name.startsWith(".rpc_part_")) continue;
                        seen.add(name.toLowerCase(Locale.US));
                        boolean isDir = f.isDirectory();
                        JSONObject item = new JSONObject();
                        item.put("name", name);
                        item.put("isDirectory", isDir);
                        item.put("size", isDir ? 0 : f.length());
                        item.put("mtime", formatIsoDate(f.lastModified()));
                        items.put(item);
                    }
                }
            }
            // At "/", also append any extra SAF mounts (e.g. external SD Card) if not overlapping
            if ("/".equals(subPath) || subPath.isEmpty()) {
                for (LiveFolderMount m : extraMounts) {
                    if (!seen.contains(m.name.toLowerCase(Locale.US))) {
                        JSONObject item = new JSONObject();
                        item.put("name", m.name);
                        item.put("isDirectory", true);
                        item.put("size", 0);
                        item.put("mtime", formatIsoDate(System.currentTimeMillis()));
                        item.put("isLiveMount", true);
                        items.put(item);
                    }
                }
            }
            JSONObject r = new JSONObject();
            r.put("items", items);
            return r;
        }

        if ("stat".equals(method)) {
            File target = resolveNativeFile(subPath, params.optString("name", ""));
            JSONObject r = new JSONObject();
            if (!target.exists()) {
                r.put("exists", false);
                return r;
            }
            r.put("exists", true);
            r.put("isDirectory", target.isDirectory());
            r.put("size", target.isDirectory() ? 0 : target.length());
            r.put("mtime", formatIsoDate(target.lastModified()));
            return r;
        }

        if ("read_chunk".equals(method)) {
            File target = resolveNativeFile(subPath, params.optString("name", ""));
            if (!target.exists() || target.isDirectory()) throw new Exception("File not found on phone");
            long totalSize = target.length();
            long offset = Math.max(0L, params.optLong("offset", 0L));
            int reqLen = (int) Math.min(1024 * 1024L, Math.max(1L, params.optLong("length", 256 * 1024L)));
            if (offset >= totalSize) {
                JSONObject r = new JSONObject();
                r.put("dataB64", "");
                r.put("bytesRead", 0);
                r.put("totalSize", totalSize);
                r.put("eof", true);
                return r;
            }
            int toRead = (int) Math.min((long) reqLen, totalSize - offset);
            byte[] buf = new byte[toRead];
            int totalRead = 0;
            RandomAccessFile raf = new RandomAccessFile(target, "r");
            try {
                raf.seek(offset);
                while (totalRead < toRead) {
                    int n = raf.read(buf, totalRead, toRead - totalRead);
                    if (n < 0) break;
                    totalRead += n;
                }
            } finally {
                raf.close();
            }
            JSONObject r = new JSONObject();
            r.put("dataB64", Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP));
            r.put("bytesRead", totalRead);
            r.put("totalSize", totalSize);
            r.put("eof", (offset + totalRead) >= totalSize);
            return r;
        }

        if ("mkdir".equals(method)) {
            File target = resolveNativeFile(subPath, params.optString("name", ""));
            if (target.exists()) throw new Exception("Directory already exists");
            if (!target.mkdirs()) throw new Exception("Unable to create folder on phone");
            JSONObject r = new JSONObject();
            r.put("created", true);
            return r;
        }

        if ("rename".equals(method)) {
            File oldF = resolveNativeFile(subPath, params.optString("oldName", ""));
            File newF = resolveNativeFile(subPath, params.optString("newName", ""));
            if (!oldF.exists()) throw new Exception("Item not found on phone");
            if (newF.exists()) throw new Exception("Target name already exists");
            if (!oldF.renameTo(newF)) throw new Exception("Unable to rename item on phone");
            JSONObject r = new JSONObject();
            r.put("renamed", true);
            return r;
        }

        if ("delete".equals(method)) {
            File target = resolveNativeFile(subPath, params.optString("name", ""));
            if (!target.exists()) throw new Exception("Item not found on phone");
            deleteNativeRecursive(target);
            JSONObject r = new JSONObject();
            r.put("deleted", true);
            return r;
        }

        if ("write_begin".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            File finalFile = resolveNativeFile(subPath, params.optString("name", ""));
            if (finalFile.getParentFile() != null && !finalFile.getParentFile().exists()) {
                finalFile.getParentFile().mkdirs();
            }
            File tmpFile = new File(finalFile.getParentFile(), ".rpc_part_" + System.currentTimeMillis() + "_" + finalFile.getName());
            AndroidUploadSession sess = new AndroidUploadSession();
            sess.isNative = true;
            sess.tmpFile = tmpFile;
            sess.finalFile = finalFile;
            sess.nativeOut = new FileOutputStream(tmpFile);
            sess.bytesWritten = 0;
            rpcUploads.put(uploadId, sess);
            JSONObject r = new JSONObject();
            r.put("ready", true);
            return r;
        }

        if ("write_chunk".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.get(uploadId);
            if (sess == null || !sess.isNative) throw new Exception("Upload session missing");
            String b64 = params.optString("dataB64", "");
            if (!b64.isEmpty()) {
                byte[] chunk = Base64.decode(b64, Base64.DEFAULT);
                if (chunk.length > 0) {
                    sess.nativeOut.write(chunk);
                    sess.bytesWritten += chunk.length;
                }
            }
            JSONObject r = new JSONObject();
            r.put("written", sess.bytesWritten);
            return r;
        }

        if ("write_end".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.remove(uploadId);
            if (sess == null || !sess.isNative) throw new Exception("Upload session missing");
            sess.nativeOut.flush();
            sess.nativeOut.close();
            if (sess.finalFile.exists()) sess.finalFile.delete();
            if (!sess.tmpFile.renameTo(sess.finalFile)) {
                throw new Exception("Unable to finalize file on phone");
            }
            JSONObject r = new JSONObject();
            r.put("saved", true);
            r.put("size", sess.bytesWritten);
            return r;
        }

        if ("write_abort".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.remove(uploadId);
            if (sess != null && sess.isNative) {
                try { sess.nativeOut.close(); } catch (Exception e) {}
                try { if (sess.tmpFile != null) sess.tmpFile.delete(); } catch (Exception e) {}
            }
            JSONObject r = new JSONObject();
            r.put("aborted", true);
            return r;
        }

        throw new Exception("Unsupported RPC method: " + method);
    }

    private JSONObject handleSafRpcMethod(String method, JSONObject params, String subPath, List<LiveFolderMount> mounts, ResolvedMountPath resolved) throws Exception {
        if ("list".equals(method)) {
            JSONArray items = new JSONArray();
            if (resolved == null) {
                for (LiveFolderMount m : mounts) {
                    JSONObject item = new JSONObject();
                    item.put("name", m.name);
                    item.put("isDirectory", true);
                    item.put("size", 0);
                    item.put("mtime", formatIsoDate(System.currentTimeMillis()));
                    item.put("isLiveMount", true);
                    items.put(item);
                }
                JSONObject r = new JSONObject();
                r.put("items", items);
                return r;
            }

            String dirDocId = walkSafDirDocId(resolved.mount.treeUri, resolved.rootDocId, resolved.subSegments, false);
            if (dirDocId != null) {
                Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(resolved.mount.treeUri, dirDocId);
                String[] proj = new String[]{
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_SIZE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED
                };
                Cursor cursor = null;
                try {
                    cursor = getContentResolver().query(childrenUri, proj, null, null, null);
                    if (cursor != null) {
                        while (cursor.moveToNext()) {
                            String name = cursor.getString(0);
                            String mime = cursor.getString(1);
                            long size = cursor.isNull(2) ? 0 : cursor.getLong(2);
                            long mtime = cursor.isNull(3) ? 0 : cursor.getLong(3);
                            if (name == null || name.startsWith(".")) continue;
                            boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                            JSONObject item = new JSONObject();
                            item.put("name", name);
                            item.put("isDirectory", isDir);
                            item.put("size", isDir ? 0 : size);
                            item.put("mtime", formatIsoDate(mtime));
                            if (!isDir && mime != null && !mime.isEmpty()) item.put("mimeType", mime);
                            items.put(item);
                        }
                    }
                } finally {
                    if (cursor != null) cursor.close();
                }
            }
            JSONObject r = new JSONObject();
            r.put("items", items);
            return r;
        }

        if ("delete".equals(method) && resolved == null) {
            String name = sanitizeSingleSegment(params.optString("name", ""));
            boolean ok = removeLiveFolderMount(this, name);
            if (!ok) throw new Exception("Live folder mount not found");
            JSONObject r = new JSONObject();
            r.put("deleted", true);
            r.put("unmounted", true);
            return r;
        }

        if (resolved == null) {
            throw new Exception("Open a mounted Live Folder first to modify or create files inside it");
        }

        Uri treeUri = resolved.mount.treeUri;
        String rootDocId = resolved.rootDocId;

        if ("stat".equals(method)) {
            String name = sanitizeSingleSegment(params.optString("name", ""));
            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, false);
            SafChildMeta child = dirDocId != null ? findSafChild(treeUri, dirDocId, name) : null;
            JSONObject r = new JSONObject();
            if (child == null) {
                r.put("exists", false);
                return r;
            }
            r.put("exists", true);
            r.put("isDirectory", child.isDir);
            r.put("size", child.isDir ? 0 : child.size);
            r.put("mtime", formatIsoDate(child.lastModified));
            return r;
        }

        if ("read_chunk".equals(method)) {
            String name = sanitizeSingleSegment(params.optString("name", ""));
            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, false);
            SafChildMeta child = dirDocId != null ? findSafChild(treeUri, dirDocId, name) : null;
            if (child == null || child.isDir) throw new Exception("File not found on phone");

            long offset = Math.max(0L, params.optLong("offset", 0L));
            int reqLen = (int) Math.min(1024 * 1024L, Math.max(1L, params.optLong("length", 256 * 1024L)));
            long totalSize = child.size;
            if (offset >= totalSize) {
                JSONObject r = new JSONObject();
                r.put("dataB64", "");
                r.put("bytesRead", 0);
                r.put("totalSize", totalSize);
                r.put("eof", true);
                return r;
            }

            int toRead = (int) Math.min((long) reqLen, totalSize - offset);
            byte[] buf = new byte[toRead];
            int totalRead = 0;
            ParcelFileDescriptor pfd = null;
            FileInputStream fis = null;
            try {
                pfd = getContentResolver().openFileDescriptor(child.docUri, "r");
                if (pfd == null) throw new Exception("Unable to open phone file");
                fis = new FileInputStream(pfd.getFileDescriptor());
                try {
                    fis.getChannel().position(offset);
                } catch (Exception seekErr) {
                    long rem = offset;
                    while (rem > 0) {
                        long skipped = fis.skip(rem);
                        if (skipped <= 0) break;
                        rem -= skipped;
                    }
                }
                while (totalRead < toRead) {
                    int n = fis.read(buf, totalRead, toRead - totalRead);
                    if (n < 0) break;
                    totalRead += n;
                }
            } finally {
                try { if (fis != null) fis.close(); } catch (Exception e) {}
                try { if (pfd != null) pfd.close(); } catch (Exception e) {}
            }
            JSONObject r = new JSONObject();
            r.put("dataB64", Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP));
            r.put("bytesRead", totalRead);
            r.put("totalSize", totalSize);
            r.put("eof", (offset + totalRead) >= totalSize);
            return r;
        }

        if ("mkdir".equals(method)) {
            String name = sanitizeSingleSegment(params.optString("name", ""));
            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, true);
            if (dirDocId == null) throw new Exception("Parent directory not found on phone");
            if (findSafChild(treeUri, dirDocId, name) != null) throw new Exception("Directory already exists");
            Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
            Uri created = DocumentsContract.createDocument(getContentResolver(), parentUri, DocumentsContract.Document.MIME_TYPE_DIR, name);
            if (created == null) throw new Exception("Unable to create folder on phone");
            JSONObject r = new JSONObject();
            r.put("created", true);
            return r;
        }

        if ("rename".equals(method)) {
            String oldName = sanitizeSingleSegment(params.optString("oldName", ""));
            String newName = sanitizeSingleSegment(params.optString("newName", ""));
            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, false);
            SafChildMeta child = dirDocId != null ? findSafChild(treeUri, dirDocId, oldName) : null;
            if (child == null) throw new Exception("Item not found on phone");
            if (findSafChild(treeUri, dirDocId, newName) != null) throw new Exception("Target name already exists");
            Uri renamed = DocumentsContract.renameDocument(getContentResolver(), child.docUri, newName);
            if (renamed == null) throw new Exception("Unable to rename item on phone");
            JSONObject r = new JSONObject();
            r.put("renamed", true);
            return r;
        }

        if ("delete".equals(method)) {
            String name = sanitizeSingleSegment(params.optString("name", ""));
            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, false);
            SafChildMeta child = dirDocId != null ? findSafChild(treeUri, dirDocId, name) : null;
            if (child == null) throw new Exception("Item not found on phone");
            boolean ok = DocumentsContract.deleteDocument(getContentResolver(), child.docUri);
            if (!ok) throw new Exception("Unable to delete item on phone");
            JSONObject r = new JSONObject();
            r.put("deleted", true);
            return r;
        }

        if ("write_begin".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            String name = sanitizeSingleSegment(params.optString("name", ""));
            String mimeGuess = params.optString("mimeType", "");
            if (mimeGuess == null || mimeGuess.isEmpty()) {
                int dot = name.lastIndexOf('.');
                if (dot >= 0 && dot < name.length() - 1) {
                    mimeGuess = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase());
                }
            }
            if (mimeGuess == null || mimeGuess.isEmpty()) mimeGuess = "application/octet-stream";

            String dirDocId = walkSafDirDocId(treeUri, rootDocId, resolved.subSegments, true);
            if (dirDocId == null) throw new Exception("Unable to resolve folder on phone");

            SafChildMeta existing = findSafChild(treeUri, dirDocId, name);
            Uri targetUri = null;
            OutputStream os = null;
            if (existing != null && !existing.isDir) {
                try {
                    os = getContentResolver().openOutputStream(existing.docUri, "wt");
                    targetUri = existing.docUri;
                } catch (Exception e) {
                    try { DocumentsContract.deleteDocument(getContentResolver(), existing.docUri); } catch (Exception e2) {}
                    targetUri = null;
                }
            }
            if (os == null) {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
                targetUri = DocumentsContract.createDocument(getContentResolver(), parentUri, mimeGuess, name);
                if (targetUri == null) throw new Exception("Unable to create file on phone");
                os = getContentResolver().openOutputStream(targetUri, "w");
            }
            if (os == null) throw new Exception("Unable to write to phone storage");

            AndroidUploadSession sess = new AndroidUploadSession();
            sess.isNative = false;
            sess.docUri = targetUri;
            sess.safOut = os;
            sess.bytesWritten = 0;
            rpcUploads.put(uploadId, sess);

            JSONObject r = new JSONObject();
            r.put("ready", true);
            return r;
        }

        if ("write_chunk".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.get(uploadId);
            if (sess == null || sess.isNative) throw new Exception("Upload session missing");
            String b64 = params.optString("dataB64", "");
            if (!b64.isEmpty()) {
                byte[] chunk = Base64.decode(b64, Base64.DEFAULT);
                if (chunk.length > 0) {
                    sess.safOut.write(chunk);
                    sess.bytesWritten += chunk.length;
                }
            }
            JSONObject r = new JSONObject();
            r.put("written", sess.bytesWritten);
            return r;
        }

        if ("write_end".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.remove(uploadId);
            if (sess == null || sess.isNative) throw new Exception("Upload session missing");
            sess.safOut.flush();
            sess.safOut.close();
            JSONObject r = new JSONObject();
            r.put("saved", true);
            r.put("size", sess.bytesWritten);
            return r;
        }

        if ("write_abort".equals(method)) {
            String uploadId = params.optString("uploadId", "");
            AndroidUploadSession sess = rpcUploads.remove(uploadId);
            if (sess != null && !sess.isNative) {
                try { sess.safOut.close(); } catch (Exception e) {}
                try { DocumentsContract.deleteDocument(getContentResolver(), sess.docUri); } catch (Exception e) {}
            }
            JSONObject r = new JSONObject();
            r.put("aborted", true);
            return r;
        }

        throw new Exception("Unsupported RPC method: " + method);
    }

    private void readExactBytes(InputStream in, byte[] buf, int len) throws Exception {
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) throw new EOFException("Unexpected WebSocket EOF");
            off += n;
        }
    }

    private void wsSendMaskedFrame(OutputStream out, Object writeLock, int opcode, byte[] payload) throws Exception {
        byte[] data = payload != null ? payload : new byte[0];
        int len = data.length;
        byte[] mask = new byte[4];
        new SecureRandom().nextBytes(mask);

        ByteArrayOutputStream frame = new ByteArrayOutputStream(14 + len);
        frame.write(0x80 | (opcode & 0x0f));
        if (len < 126) {
            frame.write(0x80 | len);
        } else if (len <= 0xffff) {
            frame.write(0x80 | 126);
            frame.write((len >> 8) & 0xff);
            frame.write(len & 0xff);
        } else {
            frame.write(0x80 | 127);
            long lLen = len;
            for (int shift = 56; shift >= 0; shift -= 8) {
                frame.write((int) ((lLen >>> shift) & 0xff));
            }
        }
        frame.write(mask);
        byte[] masked = new byte[len];
        for (int i = 0; i < len; i++) {
            masked[i] = (byte) (data[i] ^ mask[i % 4]);
        }
        frame.write(masked);
        synchronized (writeLock) {
            out.write(frame.toByteArray());
            out.flush();
        }
    }

    private void wsSendJson(OutputStream out, Object writeLock, JSONObject obj) throws Exception {
        byte[] bytes = obj.toString().getBytes(StandardCharsets.UTF_8);
        wsSendMaskedFrame(out, writeLock, 0x1, bytes);
    }

    private void runWebSocketLoop() {
        while (!serviceDestroyed) {
            Socket sock = null;
            ScheduledExecutorService statsTicker = null;
            try {
                JSONObject cfg = readLiveConfig(this);
                String devId = cfg.optString("deviceId", "");
                String token = cfg.optString("token", "");
                if (devId.isEmpty() || token.isEmpty()) {
                    synchronized (wsWakeLock) { wsWakeLock.wait(4000); }
                    continue;
                }

                String baseUrl = resolveReachableServerUrl();
                URL url = new URL(baseUrl);
                boolean useTls = "https".equalsIgnoreCase(url.getProtocol());
                String host = url.getHost();
                int port = url.getPort() > 0 ? url.getPort() : (useTls ? 443 : 80);

                Socket raw = new Socket();
                raw.connect(new InetSocketAddress(host, port), 8000);
                if (useTls) {
                    SSLSocket sslSock = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(raw, host, port, true);
                    sslSock.startHandshake();
                    sock = sslSock;
                } else {
                    sock = raw;
                }
                sock.setSoTimeout(45000);
                sock.setTcpNoDelay(true);
                activeWsSocket = sock;

                final InputStream in = sock.getInputStream();
                final OutputStream out = sock.getOutputStream();
                final Object writeLock = new Object();

                byte[] keyBytes = new byte[16];
                new SecureRandom().nextBytes(keyBytes);
                String wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP);

                String reqPath = "/ws/device-rpc?deviceId=" + URLEncoder.encode(devId, "UTF-8")
                    + "&token=" + URLEncoder.encode(token, "UTF-8");
                String hostHdr = url.getPort() > 0 ? (host + ":" + port) : host;
                String handshake = "GET " + reqPath + " HTTP/1.1\r\n"
                    + "Host: " + hostHdr + "\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + wsKey + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n\r\n";
                out.write(handshake.getBytes(StandardCharsets.US_ASCII));
                out.flush();

                ByteArrayOutputStream hdrBuf = new ByteArrayOutputStream();
                int matchState = 0;
                while (matchState < 4) {
                    int ch = in.read();
                    if (ch < 0) throw new EOFException("Handshake EOF");
                    hdrBuf.write(ch);
                    if ((matchState == 0 && ch == '\r') || (matchState == 2 && ch == '\r') ||
                        (matchState == 1 && ch == '\n') || (matchState == 3 && ch == '\n')) {
                        matchState++;
                    } else {
                        matchState = (ch == '\r') ? 1 : 0;
                    }
                    if (hdrBuf.size() > 8192) throw new Exception("Oversized handshake header");
                }
                String hdrStr = hdrBuf.toString("US-ASCII");
                if (hdrStr.startsWith("HTTP/1.1 410")) {
                    clearDeviceCredentials(this);
                    stopForeground(true);
                    stopSelf();
                    return;
                }
                if (!hdrStr.contains(" 101 ")) {
                    throw new Exception("WebSocket upgrade failed");
                }

                Log.i(TAG, "WebSocket RPC connected to " + baseUrl + " for device " + devId);
                JSONObject hello = new JSONObject();
                hello.put("op", "hello");
                JSONObject helloData = new JSONObject();
                helloData.put("stats", computeSafStatsSnapshot());
                hello.put("data", helloData);
                wsSendJson(out, writeLock, hello);

                final Socket loopSock = sock;
                statsTicker = Executors.newSingleThreadScheduledExecutor();
                statsTicker.scheduleWithFixedDelay(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            if (loopSock.isClosed()) return;
                            JSONObject stMsg = new JSONObject();
                            stMsg.put("op", "stats");
                            JSONObject d = new JSONObject();
                            d.put("stats", computeSafStatsSnapshot());
                            stMsg.put("data", d);
                            wsSendJson(out, writeLock, stMsg);
                        } catch (Exception e) {}
                    }
                }, 15, 15, TimeUnit.SECONDS);

                ByteArrayOutputStream fragBuf = new ByteArrayOutputStream();
                int fragOpcode = -1;

                while (!serviceDestroyed && !sock.isClosed()) {
                    int b0 = in.read();
                    if (b0 < 0) break;
                    int b1 = in.read();
                    if (b1 < 0) break;

                    boolean fin = (b0 & 0x80) != 0;
                    int opcode = b0 & 0x0f;
                    boolean masked = (b1 & 0x80) != 0;
                    long payloadLen = b1 & 0x7f;

                    if (payloadLen == 126) {
                        byte[] ext = new byte[2];
                        readExactBytes(in, ext, 2);
                        payloadLen = ((ext[0] & 0xff) << 8) | (ext[1] & 0xff);
                    } else if (payloadLen == 127) {
                        byte[] ext = new byte[8];
                        readExactBytes(in, ext, 8);
                        long v = 0;
                        for (int i = 0; i < 8; i++) v = (v << 8) | (ext[i] & 0xffL);
                        payloadLen = v;
                    }

                    if (payloadLen < 0 || payloadLen > 32L * 1024L * 1024L) {
                        break;
                    }

                    byte[] maskKey = null;
                    if (masked) {
                        maskKey = new byte[4];
                        readExactBytes(in, maskKey, 4);
                    }

                    byte[] payload = new byte[(int) payloadLen];
                    readExactBytes(in, payload, (int) payloadLen);
                    if (masked && maskKey != null) {
                        for (int i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
                    }

                    if (opcode == 0x8) {
                        if (payload.length >= 2) {
                            int code = ((payload[0] & 0xff) << 8) | (payload[1] & 0xff);
                            if (code == 4100) {
                                clearDeviceCredentials(this);
                                stopForeground(true);
                                stopSelf();
                                return;
                            }
                        }
                        break;
                    } else if (opcode == 0x9) {
                        wsSendMaskedFrame(out, writeLock, 0xA, payload);
                    } else if (opcode == 0xA) {
                        continue;
                    } else {
                        byte[] msgBytes = null;
                        int effectiveOp = opcode;
                        if (opcode == 0x0) {
                            fragBuf.write(payload);
                            if (fin) {
                                msgBytes = fragBuf.toByteArray();
                                fragBuf.reset();
                                effectiveOp = fragOpcode;
                                fragOpcode = -1;
                            }
                        } else if (!fin) {
                            fragOpcode = opcode;
                            fragBuf.reset();
                            fragBuf.write(payload);
                        } else {
                            msgBytes = payload;
                        }

                        if (msgBytes != null && effectiveOp == 0x1) {
                            final String text = new String(msgBytes, StandardCharsets.UTF_8);
                            wsHandlerPool.execute(new Runnable() {
                                @Override
                                public void run() {
                                    try {
                                        JSONObject msg = new JSONObject(text);
                                        if (!"req".equals(msg.optString("op"))) return;
                                        String id = msg.optString("id", "");
                                        String method = msg.optString("method", "");
                                        JSONObject params = msg.optJSONObject("params");
                                        JSONObject resMsg = new JSONObject();
                                        resMsg.put("op", "res");
                                        resMsg.put("id", id);
                                        try {
                                            JSONObject data = handleRpcMethod(method, params);
                                            resMsg.put("ok", true);
                                            resMsg.put("data", data);
                                        } catch (Exception rpcErr) {
                                            resMsg.put("ok", false);
                                            resMsg.put("error", rpcErr.getMessage() != null ? rpcErr.getMessage() : "Device RPC failed");
                                        }
                                        wsSendJson(out, writeLock, resMsg);
                                    } catch (Exception e) {}
                                }
                            });
                        }
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "WS RPC reconnect scheduled: " + e.getMessage());
            } finally {
                activeWsSocket = null;
                if (statsTicker != null) statsTicker.shutdownNow();
                for (AndroidUploadSession sess : rpcUploads.values()) {
                    try { if (sess.nativeOut != null) sess.nativeOut.close(); } catch (Exception e) {}
                    try { if (sess.safOut != null) sess.safOut.close(); } catch (Exception e) {}
                }
                rpcUploads.clear();
                try { if (sock != null) sock.close(); } catch (Exception e) {}
            }
            if (!serviceDestroyed) {
                synchronized (wsWakeLock) {
                    try { wsWakeLock.wait(2500); } catch (InterruptedException ie) {}
                }
            }
        }
    }
}
