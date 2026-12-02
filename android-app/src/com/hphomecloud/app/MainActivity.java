package com.hphomecloud.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ProgressBar;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLSocketFactory;

public class MainActivity extends Activity {

    private static final String PREFS_NAME = "PrivateServerPrefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_REMOTE_URL = "remote_server_url";
    private static final String KEY_SYNC_TREE_URI = "sync_tree_uri";
    private static final String KEY_SYNC_DEVICE_ID = "sync_device_id";
    private static final String KEY_SYNC_TOKEN = "sync_auth_token";
    private static final String KEY_SYNC_KNOWN_MAP = "sync_known_map_v2";
    private static final String KEY_SYNC_KNOWN_DIRS = "sync_known_dirs_v2";
    private static final String USB_FALLBACK_URL = "http://127.0.0.1:8081";
    private static final String HOTSPOT_URL = "http://192.168.137.1:8081";
    private static final String DEFAULT_SERVER_URL = HOTSPOT_URL;
    private static final int FILECHOOSER_RESULTCODE = 1001;
    private static final int FOLDERPICKER_RESULTCODE = 1002;
    private static final int FULL_STORAGE_PERMISSION_RC = 1003;
    private static final int RUNTIME_STORAGE_RC = 1004;

    private String pendingFullDevId = null;
    private String pendingFullToken = null;

    private WebView webView;
    private ProgressBar progressBar;
    private ValueCallback<Uri[]> mUploadMessage;
    private View customFullscreenView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private long backPressedTime = 0;
    private boolean triedUsbFallback = false;
    private boolean autoFallbackEnabled = true;
    private String pendingFolderMode = "";

    private static class TreeFileEntry {
        Uri uri;
        String relativePath;
        long size;
        long lastModified;
    }

    private final List<TreeFileEntry> backupQueue = new ArrayList<TreeFileEntry>();
    private final List<String> backupFolderNames = new ArrayList<String>();
    private volatile String activeBaseUrlCache = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            Window window = getWindow();
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(0xFF09090B);
            window.setNavigationBarColor(0xFF09090B);
        }

        setContentView(R.layout.activity_main);
        webView = (WebView) findViewById(R.id.webview);
        progressBar = (ProgressBar) findViewById(R.id.progressBar);

        if (Build.VERSION.SDK_INT >= 33) {
            try {
                if (checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1005);
                }
            } catch (Exception e) {}
        }

        setupWebView();
        try { webView.clearCache(true); } catch (Exception e) {}
        LiveSyncService.startOrReconnect(this);
        loadServer();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingFullDevId != null && LiveSyncService.hasFullStoragePermission(this)) {
            final String devId = pendingFullDevId;
            final String token = pendingFullToken;
            pendingFullDevId = null;
            pendingFullToken = null;
            activateFullStorageLive(devId, token);
        }
    }

    private void activateFullStorageLive(String deviceId, String token) {
        if (deviceId != null && !deviceId.isEmpty() && token != null && !token.isEmpty()) {
            LiveSyncService.saveDeviceCredentials(this, deviceId, token, getActiveBaseUrl());
        }
        LiveSyncService.setFullStorageEnabled(this, true);
        LiveSyncService.startOrReconnect(this, true);
        promptBatteryExemptionIfNeeded();
        final String targetDev = deviceId != null ? deviceId : getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_SYNC_DEVICE_ID, "");
        evalJs("if(window.onAndroidUploadComplete) window.onAndroidUploadComplete('full_storage:" + jsEscape(targetDev) + "',true,'Full Phone File Manager is LIVE 24/7 (0 server storage)!');");
    }

    private void promptBatteryExemptionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 23) {
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent bIntent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    bIntent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(bIntent);
                }
            } catch (Exception e) {}
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == RUNTIME_STORAGE_RC && LiveSyncService.hasFullStoragePermission(this)) {
            String d = pendingFullDevId;
            String t = pendingFullToken;
            pendingFullDevId = null;
            pendingFullToken = null;
            activateFullStorageLive(d, t);
        }
    }

    @Override
    protected void onDestroy() {
        // LiveSyncService stays running continuously in foreground even when UI closes
        super.onDestroy();
    }

    private boolean isVpnActive() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network[] networks = cm.getAllNetworks();
                for (Network net : networks) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                        return true;
                    }
                }
            }
        } catch (Exception e) {}
        return false;
    }

    private void showVpnBlockedScreen() {
        String html = "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width, initial-scale=1.0'>"
            + "<style>"
            + "body{background:#09090b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;"
            + "display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;padding:16px;}"
            + ".card{background:#17171a;border:1px solid rgba(239,68,68,0.45);border-radius:12px;padding:24px;max-width:380px;width:100%;text-align:center;}"
            + "h2{color:#ef4444;margin:0 0 8px 0;font-size:19px;}"
            + "p{color:#a1a1aa;font-size:13.5px;line-height:1.55;margin:0 0 18px 0;}"
            + "button{width:100%;height:42px;background:#f4f4f5;color:#09090b;font-weight:600;border:none;border-radius:8px;font-size:14px;}"
            + "</style></head><body><div class='card'>"
            + "<h2>VPN Detected & Blocked</h2>"
            + "<p>Private Server blocks all VPN and proxy connections for security. Disconnect your VPN and tap Retry.</p>"
            + "<button onclick='if(window.AndroidBridge)window.AndroidBridge.retryConnect()'>Retry Connection</button>"
            + "</div></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        }

        String userAgent = settings.getUserAgentString();
        settings.setUserAgentString(userAgent + " PrivateServerApp/2.2");

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int progress) {
                if (progress < 100) {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(progress);
                } else {
                    progressBar.setVisibility(View.GONE);
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customFullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customFullscreenView = view;
                customViewCallback = callback;
                FrameLayout decor = (FrameLayout) getWindow().getDecorView();
                decor.addView(view, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT));
            }

            @Override
            public void onHideCustomView() {
                if (customFullscreenView == null) return;
                FrameLayout decor = (FrameLayout) getWindow().getDecorView();
                decor.removeView(customFullscreenView);
                customFullscreenView = null;
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback,
                                             WebChromeClient.FileChooserParams fileChooserParams) {
                if (mUploadMessage != null) {
                    mUploadMessage.onReceiveValue(null);
                    mUploadMessage = null;
                }
                mUploadMessage = filePathCallback;

                String primaryType = "*/*";
                boolean imageOnly = false;
                if (fileChooserParams != null && fileChooserParams.getAcceptTypes() != null && fileChooserParams.getAcceptTypes().length > 0) {
                    String joined = android.text.TextUtils.join(",", fileChooserParams.getAcceptTypes()).trim().toLowerCase();
                    if (joined.contains("image") && !joined.contains("video") && !joined.contains("*/*")) {
                        primaryType = "image/*";
                        imageOnly = true;
                    }
                }

                Intent contentIntent = new Intent(Intent.ACTION_GET_CONTENT);
                contentIntent.addCategory(Intent.CATEGORY_OPENABLE);
                contentIntent.setType(primaryType);
                if (fileChooserParams == null || fileChooserParams.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    contentIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }

                List<Intent> extraIntents = new ArrayList<Intent>();
                Intent galleryImgIntent = new Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI);
                galleryImgIntent.setType("image/*");
                galleryImgIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, !imageOnly);
                extraIntents.add(galleryImgIntent);

                if (!imageOnly) {
                    Intent galleryVidIntent = new Intent(Intent.ACTION_PICK, MediaStore.Video.Media.EXTERNAL_CONTENT_URI);
                    galleryVidIntent.setType("video/*");
                    galleryVidIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    extraIntents.add(galleryVidIntent);
                }

                Intent chooser = Intent.createChooser(contentIntent, imageOnly ? "Select Photo from Gallery or Files" : "Choose from Gallery or Files");
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, extraIntents.toArray(new Intent[0]));

                try {
                    startActivityForResult(chooser, FILECHOOSER_RESULTCODE);
                } catch (Exception e) {
                    mUploadMessage = null;
                    Toast.makeText(MainActivity.this, "Cannot open file/gallery picker", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    try {
                        URL u = new URL(url);
                        activeBaseUrlCache = u.getProtocol() + "://" + u.getAuthority();
                    } catch (Exception e) {}
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    return false;
                }
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    startActivity(intent);
                    return true;
                } catch (Exception e) {
                    return false;
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    handleLoadError(failingUrl, description);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    String desc = "Cannot reach server";
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null && error.getDescription() != null) {
                        desc = error.getDescription().toString();
                    }
                    handleLoadError(request.getUrl().toString(), desc);
                }
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimeType, long contentLength) {
                try {
                    DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                    request.setMimeType(mimeType);
                    String cookies = CookieManager.getInstance().getCookie(url);
                    request.addRequestHeader("cookie", cookies);
                    request.addRequestHeader("User-Agent", userAgent);
                    request.setDescription("Downloading from Private Server...");
                    request.setTitle(URLUtil.guessFileName(url, contentDisposition, mimeType));
                    request.allowScanningByMediaScanner();
                    request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, URLUtil.guessFileName(url, contentDisposition, mimeType));

                    DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (dm != null) {
                        dm.enqueue(request);
                        Toast.makeText(MainActivity.this, "Downloading file...", Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
        });
    }

    private String normalizeServerUrl(String url) {
        if (url == null) return DEFAULT_SERVER_URL;
        String clean = url.trim().replaceAll("/+$", "");
        if (clean.isEmpty()) return DEFAULT_SERVER_URL;
        if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
            if (clean.startsWith("127.") || clean.startsWith("192.168.") || clean.startsWith("10.") || clean.startsWith("localhost")) {
                clean = "http://" + clean;
            } else {
                clean = "https://" + clean;
            }
        }
        try {
            URL parsed = new URL(clean);
            if ("http".equalsIgnoreCase(parsed.getProtocol()) && parsed.getPort() == -1 && !clean.contains(":80")) {
                clean = parsed.getProtocol() + "://" + parsed.getHost() + ":8081";
            }
        } catch (Exception e) {}
        return clean;
    }

    private String probeServerFast(String baseUrl, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(baseUrl + "/api/security/check");
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            int code = conn.getResponseCode();
            if (code >= 200 && code < 400) {
                return null;
            }
            return "HTTP " + code;
        } catch (Exception e) {
            String msg = e.getMessage();
            return (msg == null || msg.trim().isEmpty()) ? e.getClass().getSimpleName() : msg;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void showConnectingScreen(String targetUrl) {
        String safe = targetUrl == null ? "" : targetUrl.replace("<", "&lt;").replace(">", "&gt;");
        String html = "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width, initial-scale=1.0'>"
            + "<style>"
            + "body{background:#09090b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;"
            + "display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;padding:16px;text-align:center;}"
            + ".box{max-width:340px;width:100%;}"
            + ".dot{width:12px;height:12px;border-radius:50%;background:#22c55e;margin:0 auto 14px auto;box-shadow:0 0 14px #22c55e;}"
            + "h2{margin:0 0 6px 0;font-size:18px;font-weight:600;}"
            + "p{margin:0;color:#a1a1aa;font-size:13px;word-break:break-all;}"
            + "</style></head><body><div class='box'><div class='dot'></div><h2>Private Server</h2><p>" + safe + "</p></div></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void handleLoadError(String failedUrl, String reason) {
        if (autoFallbackEnabled && !triedUsbFallback && failedUrl != null && !failedUrl.startsWith(USB_FALLBACK_URL)) {
            triedUsbFallback = true;
            loadServer();
            return;
        }
        showErrorPage(failedUrl, reason);
    }

    private void syncRemoteUrlFromServer(final String baseUrl) {
        Executors.newSingleThreadExecutor().execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    URL u = new URL(baseUrl + "/api/server-info");
                    conn = (HttpURLConnection) u.openConnection();
                    conn.setConnectTimeout(2500);
                    conn.setReadTimeout(2500);
                    if (conn.getResponseCode() == 200) {
                        BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                        StringBuilder sb = new StringBuilder();
                        String line;
                        while ((line = br.readLine()) != null) sb.append(line);
                        br.close();
                        JSONObject info = new JSONObject(sb.toString());
                        String rUrl = info.optString("remoteUrl", "").trim();
                        if (!rUrl.isEmpty() && rUrl.startsWith("http")) {
                            getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_REMOTE_URL, rUrl).apply();
                            LiveSyncService.setRemoteUrlConfig(MainActivity.this, rUrl);
                        }
                    }
                } catch (Exception e) {}
                finally {
                    if (conn != null) conn.disconnect();
                }
            }
        });
    }

    private void loadServer() {
        triedUsbFallback = false;
        autoFallbackEnabled = true;
        final String savedUrl = getServerUrl();
        final String savedRemoteUrl = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_REMOTE_URL, "");
        showConnectingScreen("Checking Wi-Fi, Remote & USB...");

        Executors.newSingleThreadExecutor().execute(new Runnable() {
            @Override
            public void run() {
                final String[] candidates = new String[]{
                    savedUrl,
                    HOTSPOT_URL,
                    savedRemoteUrl,
                    USB_FALLBACK_URL
                };
                final String[] errors = new String[candidates.length];
                final CountDownLatch latch = new CountDownLatch(candidates.length);
                ExecutorService pool = Executors.newFixedThreadPool(candidates.length);

                for (int i = 0; i < candidates.length; i++) {
                    final int idx = i;
                    final String u = candidates[idx];
                    pool.execute(new Runnable() {
                        @Override
                        public void run() {
                            if (u == null || u.trim().isEmpty()) {
                                errors[idx] = "Empty";
                            } else {
                                errors[idx] = probeServerFast(u, 2200);
                            }
                            latch.countDown();
                        }
                    });
                }

                try {
                    latch.await(2600, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {}
                pool.shutdownNow();

                String winner = null;
                for (int i = 0; i < candidates.length; i++) {
                    if (errors[i] == null && candidates[i] != null && !candidates[i].isEmpty()) {
                        winner = candidates[i];
                        break;
                    }
                }

                final String finalWinner = winner;
                final String fallbackErr = errors[0] != null ? errors[0] : "Server unreachable";
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (finalWinner != null) {
                            saveServerUrl(finalWinner);
                            syncRemoteUrlFromServer(finalWinner);
                            webView.loadUrl(finalWinner);
                        } else {
                            showErrorPage(savedUrl, fallbackErr);
                        }
                    }
                });
            }
        });
    }

    private String getActiveBaseUrl() {
        if (activeBaseUrlCache != null && !activeBaseUrlCache.isEmpty()) {
            return activeBaseUrlCache;
        }
        return getServerUrl();
    }

    private String getServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        return normalizeServerUrl(prefs.getString(KEY_SERVER_URL, USB_FALLBACK_URL));
    }

    private void saveServerUrl(String url) {
        if (url == null || url.trim().isEmpty()) return;
        String clean = normalizeServerUrl(url);
        activeBaseUrlCache = clean;
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_SERVER_URL, clean).apply();
        LiveSyncService.setServerUrlConfig(this, clean);
    }

    private void showErrorPage(String failedUrl, String reason) {
        String currentUrl = getServerUrl();
        String safeReason = reason == null ? "Connection failed" : reason.replace("<", "&lt;").replace(">", "&gt;");
        String safeFailedUrl = failedUrl == null ? currentUrl : failedUrl.replace("<", "&lt;").replace(">", "&gt;");
        String html = "<!DOCTYPE html>"
            + "<html><head><meta name='viewport' content='width=device-width, initial-scale=1.0'>"
            + "<style>"
            + "body{background:#101012;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;"
            + "display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;padding:16px;box-sizing:border-box;}"
            + ".card{background:#17171a;border:1px solid rgba(244,244,245,0.12);border-radius:12px;padding:24px;max-width:390px;width:100%;text-align:center;}"
            + ".badge{display:inline-block;background:rgba(34,197,94,0.12);color:#22c55e;border:1px solid rgba(34,197,94,0.3);padding:4px 12px;border-radius:20px;font-size:12px;font-weight:600;margin-bottom:10px;}"
            + "h2{color:#f4f4f5;margin:0 0 6px 0;font-size:19px;font-weight:600;}"
            + "p{color:#a1a1aa;font-size:13px;line-height:1.5;margin:0 0 14px 0;}"
            + ".errbox{background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.3);color:#fca5a5;font-size:12px;padding:8px 10px;border-radius:8px;margin-bottom:14px;word-break:break-all;}"
            + "input{width:100%;box-sizing:border-box;height:42px;padding:0 12px;background:#0d0d0f;border:1px solid rgba(244,244,245,0.14);border-radius:8px;color:#f4f4f5;font-size:14px;margin-bottom:12px;outline:none;text-align:center;}"
            + "input:focus{border-color:#22c55e;}"
            + "button{width:100%;height:42px;background:#f4f4f5;color:#09090b;font-weight:600;border:none;border-radius:8px;font-size:14px;cursor:pointer;}"
            + ".row{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px;}"
            + ".btn-sec{height:38px;background:#212126;color:#f4f4f5;border:1px solid rgba(244,244,245,0.12);border-radius:8px;font-size:12px;font-weight:500;padding:0 8px;}"
            + ".btn-auto{margin-top:8px;height:38px;background:rgba(34,197,94,0.14);color:#22c55e;border:1px solid rgba(34,197,94,0.35);border-radius:8px;font-size:12.5px;font-weight:600;}"
            + ".hint{margin-top:14px;font-size:12px;color:#a1a1aa;text-align:left;background:#131316;padding:12px;border-radius:8px;line-height:1.6;}"
            + "</style></head><body>"
            + "<div class='card'>"
            + "<div class='badge'>Private Server</div>"
            + "<h2>Server Se Connect Nahi Hua</h2>"
            + "<p>Laptop par Start-Private-Server.bat chal raha hona chahiye.</p>"
            + "<div class='errbox'><b>URL:</b> " + safeFailedUrl + "<br><b>Error:</b> " + safeReason + "</div>"
            + "<input type='text' id='srvUrl' value='" + safeFailedUrl + "' placeholder='http://192.168.137.1:8081'>"
            + "<button id='btnConn' onclick='saveAndConnect()'>Connect Server</button>"
            + "<button class='btn-auto' onclick='autoDetect()'>Auto-Detect USB / Hotspot</button>"
            + "<div class='row'>"
            + "  <button class='btn-sec' onclick='quickConnect(\"" + USB_FALLBACK_URL + "\")'>USB (127.0.0.1)</button>"
            + "  <button class='btn-sec' onclick='quickConnect(\"" + HOTSPOT_URL + "\")'>Hotspot (192.168.137.1)</button>"
            + "</div>"
            + "<div class='hint'>"
            + "<b>Quick Fix (Wireless &amp; Remote):</b><br>"
            + "&bull; <b>Remote Anywhere:</b> Enter the server HTTPS link (<code>https://....trycloudflare.com</code>) to access over 4G/5G/any Wi-Fi.<br>"
            + "&bull; <b>Home Wi-Fi / Hotspot:</b> Enter laptop Wi-Fi IP (<code>http://192.168.x.x:8081</code>) or Hotspot (<code>192.168.137.1:8081</code>)."
            + "</div></div>"
            + "<script>"
            + "function saveAndConnect(){"
            + "  var btn = document.getElementById('btnConn');"
            + "  btn.innerText = 'Checking (2s)...';"
            + "  btn.disabled = true;"
            + "  var u = document.getElementById('srvUrl').value;"
            + "  if(window.AndroidBridge){ window.AndroidBridge.setServerUrl(u); }"
            + "}"
            + "function quickConnect(u){"
            + "  document.getElementById('srvUrl').value = u;"
            + "  saveAndConnect();"
            + "}"
            + "function autoDetect(){"
            + "  if(window.AndroidBridge){ window.AndroidBridge.retryConnect(); }"
            + "}"
            + "</script></body></html>";

        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    // ================= RECURSIVE ANDROID DOCUMENT TREE WALKER =================
    private void collectTreeFiles(Uri treeUri, String parentDocId, String relPrefix, List<TreeFileEntry> out) {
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
            if (cursor == null) return;
            while (cursor.moveToNext()) {
                String docId = cursor.getString(0);
                String name = cursor.getString(1);
                String mime = cursor.getString(2);
                long size = cursor.isNull(3) ? 0 : cursor.getLong(3);
                long mtime = cursor.isNull(4) ? 0 : cursor.getLong(4);

                if (name == null || name.startsWith(".")) continue;
                String relPath = relPrefix.isEmpty() ? name : (relPrefix + "/" + name);

                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    collectTreeFiles(treeUri, docId, relPath, out);
                } else {
                    TreeFileEntry entry = new TreeFileEntry();
                    entry.uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    entry.relativePath = relPath;
                    entry.size = size;
                    entry.lastModified = mtime;
                    out.add(entry);
                }
            }
        } catch (Exception e) {
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    private String getTreeRootName(Uri treeUri, String docId) {
        Cursor cursor = null;
        try {
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            cursor = getContentResolver().query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception e) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return "SelectedFolder";
    }

    private void evalJs(final String js) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null) {
                    webView.evaluateJavascript(js, null);
                }
            }
        });
    }

    private String jsEscape(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ").replace("\r", "");
    }

    private static class BatchUploadResult {
        boolean ok;
        String errorMessage = "";
    }

    private BatchUploadResult uploadBatchEntries(String baseUrl, String token, String scope, String path, String deviceId,
                                                 String backupName, String deviceType, String backupPassword, String backupMode,
                                                 List<TreeFileEntry> batch, final long baseUploadedBytes, final long totalBytes,
                                                 final int baseFilesDone, final int totalFiles, final long startMs, final String modeTag) {
        BatchUploadResult res = new BatchUploadResult();
        String boundary = "----PrivateServerBatch" + System.currentTimeMillis();
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/api/upload");
            conn = (HttpURLConnection) url.openConnection();
            conn.setDoOutput(true);
            conn.setDoInput(true);
            conn.setUseCaches(false);
            conn.setChunkedStreamingMode(65536);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("x-sync-source", "device");
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);

            DataOutputStream dos = new DataOutputStream(conn.getOutputStream());
            writeFormField(dos, boundary, "scope", scope);
            writeFormField(dos, boundary, "path", path != null ? path : "/");
            if (deviceId != null && !deviceId.isEmpty()) writeFormField(dos, boundary, "deviceId", deviceId);
            if (backupName != null && !backupName.isEmpty()) writeFormField(dos, boundary, "backupName", backupName);
            if (deviceType != null && !deviceType.isEmpty()) writeFormField(dos, boundary, "deviceType", deviceType);
            if (backupPassword != null && !backupPassword.isEmpty()) writeFormField(dos, boundary, "backupPassword", backupPassword);
            if (backupMode != null && !backupMode.isEmpty()) writeFormField(dos, boundary, "backupMode", backupMode);

            long batchSent = 0;
            int idx = 0;
            byte[] buf = new byte[65536];
            long lastUiUpdate = 0;

            for (TreeFileEntry entry : batch) {
                dos.writeBytes("--" + boundary + "\r\n");
                dos.writeBytes("Content-Disposition: form-data; name=\"files\"; filename=\"" + entry.relativePath + "\"\r\n");
                dos.writeBytes("Content-Type: application/octet-stream\r\n\r\n");

                InputStream in = null;
                try {
                    in = getContentResolver().openInputStream(entry.uri);
                    if (in != null) {
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            dos.write(buf, 0, n);
                            batchSent += n;
                            long now = System.currentTimeMillis();
                            if ("backup".equals(modeTag) && now - lastUiUpdate > 250) {
                                lastUiUpdate = now;
                                long curLoaded = Math.min(totalBytes, baseUploadedBytes + batchSent);
                                long elapsedMs = Math.max(100, now - startMs);
                                double bps = (curLoaded * 1000.0) / elapsedMs;
                                long remBytes = Math.max(0, totalBytes - curLoaded);
                                long etaSec = bps > 0 ? Math.round((remBytes / bps) + ((totalFiles - (baseFilesDone + idx)) * 0.02)) : 0;
                                evalJs("if(window.onAndroidUploadProgress) window.onAndroidUploadProgress('backup',"
                                    + curLoaded + "," + totalBytes + "," + Math.round(bps) + "," + etaSec + ","
                                    + (baseFilesDone + idx) + "," + totalFiles + ",'" + jsEscape(entry.relativePath) + "');");
                            }
                        }
                    }
                } finally {
                    if (in != null) try { in.close(); } catch (Exception e) {}
                }
                dos.writeBytes("\r\n");
                idx++;
            }

            dos.writeBytes("--" + boundary + "--\r\n");
            dos.flush();
            dos.close();

            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                res.ok = true;
            } else {
                res.ok = false;
                InputStream errIn = conn.getErrorStream();
                if (errIn != null) {
                    BufferedReader br = new BufferedReader(new InputStreamReader(errIn));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                    res.errorMessage = sb.toString();
                } else {
                    res.errorMessage = "HTTP " + code;
                }
            }
        } catch (Exception e) {
            res.ok = false;
            res.errorMessage = e.getMessage() != null ? e.getMessage() : "Network error";
        } finally {
            if (conn != null) conn.disconnect();
        }
        return res;
    }

    private List<List<TreeFileEntry>> buildBatches(List<TreeFileEntry> items) {
        List<List<TreeFileEntry>> batches = new ArrayList<List<TreeFileEntry>>();
        List<TreeFileEntry> cur = new ArrayList<TreeFileEntry>();
        long curBytes = 0;
        for (TreeFileEntry f : items) {
            if (cur.size() >= 20 || (curBytes + f.size > 6 * 1024 * 1024 && !cur.isEmpty())) {
                batches.add(cur);
                cur = new ArrayList<TreeFileEntry>();
                curBytes = 0;
            }
            cur.add(f);
            curBytes += f.size;
        }
        if (!cur.isEmpty()) batches.add(cur);
        return batches;
    }

    private boolean finalizeZipBackup(String baseUrl, String token, String backupName, String deviceType, String password) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/api/backup/finalize-zip");
            conn = (HttpURLConnection) url.openConnection();
            conn.setDoOutput(true);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");
            String body = "{\"backupName\":\"" + jsEscape(backupName) + "\",\"deviceType\":\"" + jsEscape(deviceType) + "\",\"backupPassword\":\"" + jsEscape(password) + "\"}";
            conn.getOutputStream().write(body.getBytes("UTF-8"));
            int code = conn.getResponseCode();
            return code >= 200 && code < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void writeFormField(DataOutputStream dos, String boundary, String name, String val) throws Exception {
        dos.writeBytes("--" + boundary + "\r\n");
        dos.writeBytes("Content-Disposition: form-data; name=\"" + name + "\"\r\n\r\n");
        dos.write(val.getBytes("UTF-8"));
        dos.writeBytes("\r\n");
    }

    // ================= JS BRIDGE =================
    public class AndroidBridge {
        @JavascriptInterface
        public boolean hasFullFileAccess() {
            return LiveSyncService.hasFullStoragePermission(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isFullFileManagerEnabled() {
            return LiveSyncService.isFullStorageLive(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isBatteryUnrestricted() {
            if (Build.VERSION.SDK_INT >= 23) {
                try {
                    PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
                } catch (Exception e) {}
            }
            return true;
        }

        @JavascriptInterface
        public void requestUnrestrictedBattery() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    promptBatteryExemptionIfNeeded();
                }
            });
        }

        @JavascriptInterface
        public void requestFullFileAccess(final String deviceId, final String token) {
            if (deviceId != null && !deviceId.isEmpty() && token != null && !token.isEmpty()) {
                LiveSyncService.saveDeviceCredentials(MainActivity.this, deviceId, token, getActiveBaseUrl());
            }
            if (LiveSyncService.hasFullStoragePermission(MainActivity.this)) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        activateFullStorageLive(deviceId, token);
                    }
                });
                return;
            }
            pendingFullDevId = deviceId;
            pendingFullToken = token;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (Build.VERSION.SDK_INT >= 30) {
                        try {
                            Intent intent = new Intent("android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION");
                            intent.setData(Uri.parse("package:" + getPackageName()));
                            startActivityForResult(intent, FULL_STORAGE_PERMISSION_RC);
                            Toast.makeText(MainActivity.this, "Enable 'Allow access to manage all files' for full File Manager access", Toast.LENGTH_LONG).show();
                        } catch (Exception e) {
                            try {
                                startActivityForResult(new Intent("android.settings.MANAGE_ALL_FILES_ACCESS_PERMISSION"), FULL_STORAGE_PERMISSION_RC);
                            } catch (Exception e2) {
                                Toast.makeText(MainActivity.this, "Open App Settings -> Permissions -> All Files Access", Toast.LENGTH_LONG).show();
                            }
                        }
                    } else if (Build.VERSION.SDK_INT >= 23) {
                        requestPermissions(new String[]{
                            "android.permission.READ_EXTERNAL_STORAGE",
                            "android.permission.WRITE_EXTERNAL_STORAGE"
                        }, RUNTIME_STORAGE_RC);
                    }
                }
            });
        }

        @JavascriptInterface
        public void registerLiveWebSocketDevice(final String deviceId, final String token) {
            if (deviceId == null || deviceId.isEmpty() || token == null || token.isEmpty()) return;
            LiveSyncService.saveDeviceCredentials(MainActivity.this, deviceId, token, getActiveBaseUrl());
            LiveSyncService.startOrReconnect(MainActivity.this, false);
        }

        @JavascriptInterface
        public void clearLiveWebSocketDevice() {
            LiveSyncService.stopLiveService(MainActivity.this);
        }

        @JavascriptInterface
        public void triggerDeviceSyncNow() {
            LiveSyncService.startOrReconnect(MainActivity.this);
        }

        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    finish();
                }
            });
        }

        @JavascriptInterface
        public void setServerUrl(final String url) {
            final String targetUrl = normalizeServerUrl(url);
            Executors.newSingleThreadExecutor().execute(new Runnable() {
                @Override
                public void run() {
                    final String err = probeServerFast(targetUrl, 2500);
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (err == null) {
                                autoFallbackEnabled = false;
                                saveServerUrl(targetUrl);
                                syncRemoteUrlFromServer(targetUrl);
                                Toast.makeText(MainActivity.this, "Connected: " + targetUrl, Toast.LENGTH_SHORT).show();
                                webView.loadUrl(targetUrl);
                            } else {
                                showErrorPage(targetUrl, "Server unreachable (" + err + ")");
                            }
                        }
                    });
                }
            });
        }

        @JavascriptInterface
        public void retryConnect() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    loadServer();
                }
            });
        }

        @JavascriptInterface
        public String getServerUrl() {
            return MainActivity.this.getServerUrl();
        }

        @JavascriptInterface
        public void clearBackupQueue() {
            synchronized (backupQueue) {
                backupQueue.clear();
                backupFolderNames.clear();
            }
        }

        @JavascriptInterface
        public void pickFolder(final String mode) {
            pendingFolderMode = mode != null ? mode : "";
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                    try {
                        startActivityForResult(intent, FOLDERPICKER_RESULTCODE);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Folder picker unavailable on this device", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public void startBackupUpload(final String token, final String backupName, final String deviceType, final String password, final String backupMode) {
            final List<TreeFileEntry> items;
            synchronized (backupQueue) {
                items = new ArrayList<TreeFileEntry>(backupQueue);
            }
            if (items.isEmpty()) return;
            final String baseUrl = getActiveBaseUrl();
            final String mode = (backupMode != null && backupMode.equals("zip")) ? "zip" : "folder";

            Executors.newSingleThreadExecutor().execute(new Runnable() {
                @Override
                public void run() {
                    long totalBytes = 0;
                    for (TreeFileEntry f : items) totalBytes += f.size;
                    long uploadedBytes = 0;
                    int filesDone = 0;
                    long startMs = System.currentTimeMillis();
                    int successCount = 0;
                    String blockedErr = null;

                    List<List<TreeFileEntry>> batches = buildBatches(items);
                    for (List<TreeFileEntry> batch : batches) {
                        BatchUploadResult r = uploadBatchEntries(
                            baseUrl, token, "backup", "/" + backupName, null, backupName, deviceType, password,
                            mode.equals("zip") ? "zip_staging" : "folder",
                            batch, uploadedBytes, totalBytes, filesDone, items.size(), startMs, "backup"
                        );
                        if (!r.ok) {
                            blockedErr = r.errorMessage;
                            break;
                        }
                        for (TreeFileEntry f : batch) uploadedBytes += f.size;
                        filesDone += batch.size();
                        successCount += batch.size();

                        long elapsedMs = Math.max(100, System.currentTimeMillis() - startMs);
                        double speedBps = (uploadedBytes * 1000.0) / elapsedMs;
                        long remainingBytes = Math.max(0, totalBytes - uploadedBytes);
                        long etaSec = speedBps > 0 ? Math.round((remainingBytes / speedBps) + ((items.size() - filesDone) * 0.02)) : 0;

                        evalJs("if(window.onAndroidUploadProgress) window.onAndroidUploadProgress('backup',"
                            + uploadedBytes + "," + totalBytes + "," + Math.round(speedBps) + "," + etaSec + ","
                            + filesDone + "," + items.size() + ",'" + jsEscape(batch.get(batch.size() - 1).relativePath) + "');");
                    }

                    boolean finalOk = (blockedErr == null && successCount > 0);
                    if (finalOk && mode.equals("zip")) {
                        evalJs("if(window.onAndroidUploadProgress) window.onAndroidUploadProgress('backup'," + totalBytes + "," + totalBytes + ",0,1," + items.size() + "," + items.size() + ",'Compressing into single ZIP...');");
                        finalOk = finalizeZipBackup(baseUrl, token, backupName, deviceType, password != null ? password : "");
                    }

                    synchronized (backupQueue) {
                        backupQueue.clear();
                        backupFolderNames.clear();
                    }
                    String msg = blockedErr != null
                        ? ("Blocked: " + blockedErr)
                        : (mode.equals("zip") ? ("Single ZIP backup ready (" + successCount + " files)") : ("Backed up " + successCount + " files"));
                    evalJs("if(window.onAndroidUploadComplete) window.onAndroidUploadComplete('backup'," + finalOk + ",'" + jsEscape(msg) + "');");
                }
            });
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILECHOOSER_RESULTCODE) {
            if (mUploadMessage == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else {
                    results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                }
            }
            mUploadMessage.onReceiveValue(results);
            mUploadMessage = null;
        } else if (requestCode == FULL_STORAGE_PERMISSION_RC) {
            if (LiveSyncService.hasFullStoragePermission(this)) {
                String d = pendingFullDevId;
                String t = pendingFullToken;
                pendingFullDevId = null;
                pendingFullToken = null;
                activateFullStorageLive(d, t);
            } else {
                Toast.makeText(this, "All Files Access not enabled yet", Toast.LENGTH_SHORT).show();
            }
        } else if (requestCode == FOLDERPICKER_RESULTCODE && resultCode == RESULT_OK && data != null) {
            final Uri treeUri = data.getData();
            if (treeUri == null) return;

            try {
                final int takeFlags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                getContentResolver().takePersistableUriPermission(treeUri, takeFlags);
            } catch (Exception e) {}

            final String mode = pendingFolderMode;
            final String baseUrl = getActiveBaseUrl();

            Executors.newSingleThreadExecutor().execute(new Runnable() {
                @Override
                public void run() {
                    String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
                    String rootName = getTreeRootName(treeUri, rootDocId);
                    List<TreeFileEntry> entries = new ArrayList<TreeFileEntry>();
                    collectTreeFiles(treeUri, rootDocId, rootName, entries);

                    if ("backup".equals(mode)) {
                        int totalFiles;
                        long totalBytes = 0;
                        String summary;
                        synchronized (backupQueue) {
                            backupQueue.addAll(entries);
                            if (!backupFolderNames.contains(rootName)) backupFolderNames.add(rootName);
                            totalFiles = backupQueue.size();
                            for (TreeFileEntry e : backupQueue) totalBytes += e.size;
                            summary = "Folders: " + android.text.TextUtils.join(", ", backupFolderNames);
                        }
                        evalJs("if(window.onAndroidFolderSelected) window.onAndroidFolderSelected('backup'," + totalFiles + "," + totalBytes + ",'" + jsEscape(summary) + "');");
                    } else if (mode.startsWith("device_sync:")) {
                        String[] parts = mode.split(":", 4);
                        String devId = parts.length > 1 ? parts[1] : "";
                        String token = parts.length > 3 ? parts[3] : "";

                        LiveSyncService.saveDeviceCredentials(MainActivity.this, devId, token, baseUrl);
                        int mountCount = LiveSyncService.addLiveFolderMount(MainActivity.this, rootName, treeUri);

                        long totalBytes = 0;
                        for (TreeFileEntry f : entries) totalBytes += f.size;
                        evalJs("if(window.onAndroidFolderSelected) window.onAndroidFolderSelected('" + jsEscape(mode) + "'," + entries.size() + "," + totalBytes + ",'');");
                        LiveSyncService.startOrReconnect(MainActivity.this);
                        try { Thread.sleep(350); } catch (InterruptedException ie) {}
                        String liveMsg = "Added Live Folder \"" + rootName + "\" (" + mountCount + " live folder(s) streaming, 0 server storage)";
                        evalJs("if(window.onAndroidUploadComplete) window.onAndroidUploadComplete('" + jsEscape(mode) + "',true,'" + jsEscape(liveMsg) + "');");
                    } else if (mode.startsWith("upload:")) {
                        String[] parts = mode.split(":", 4);
                        String scope = parts.length > 1 ? parts[1] : "shared";
                        String targetPath = parts.length > 2 ? parts[2] : "/";
                        String token = parts.length > 3 ? parts[3] : "";

                        evalJs("if(window.onAndroidFolderSelected) window.onAndroidFolderSelected('" + jsEscape(mode) + "'," + entries.size() + ",0,'');");
                        int okCount = 0;
                        String errMsg = null;
                        for (List<TreeFileEntry> batch : buildBatches(entries)) {
                            BatchUploadResult r = uploadBatchEntries(baseUrl, token, scope, targetPath, null, null, null, null, null, batch, 0, 0, 0, entries.size(), System.currentTimeMillis(), "upload");
                            if (!r.ok) {
                                errMsg = r.errorMessage;
                                break;
                            }
                            okCount += batch.size();
                        }
                        String upMsg = errMsg != null ? ("Blocked: " + errMsg) : ("Folder uploaded (" + okCount + " files)");
                        evalJs("if(window.onAndroidUploadComplete) window.onAndroidUploadComplete('" + jsEscape(mode) + "'," + (errMsg == null && okCount > 0) + ",'" + jsEscape(upMsg) + "');");
                    }
                }
            });
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (customFullscreenView != null && webView != null && webView.getWebChromeClient() != null) {
                webView.getWebChromeClient().onHideCustomView();
                return true;
            }
            if (webView.canGoBack()) {
                webView.goBack();
                return true;
            }
            if (System.currentTimeMillis() - backPressedTime < 2000) {
                finish();
                return true;
            } else {
                Toast.makeText(this, "Press back again to exit", Toast.LENGTH_SHORT).show();
                backPressedTime = System.currentTimeMillis();
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }
}
