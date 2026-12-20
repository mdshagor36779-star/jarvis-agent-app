package com.jarvis.agent;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Environment;
import android.os.Process;
import android.os.StatFs;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import androidx.core.app.ActivityCompat;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Native Android bridge for JARVIS AI:
 * - Real CPU / GPU / battery & thermal telemetry
 * - Real Mobile Storage browser, permissions & file transfer
 * - External browser OAuth launcher & safe double-back app exit
 */
public class JarvisNative {
    private final Context ctx;
    private final Activity activity;
    private long lastCpuTotal = -1;
    private long lastCpuIdle = -1;
    private long lastProcCpuMs = -1;
    private long lastWallMs = -1;
    private ServerSocket oauthServer = null;

    public JarvisNative(Context context) {
        this.activity = (context instanceof Activity) ? (Activity) context : null;
        this.ctx = context.getApplicationContext();
    }

    @JavascriptInterface
    public String read() {
        double cpu = cpuLoad();
        Double gpu = gpuLoad();
        String[] temp = temperatureC();
        return String.format(Locale.US,
                "{\"cpuLoad\":%s,\"gpuLoad\":%s,\"tempC\":%s,\"tempSource\":\"%s\"}",
                num(cpu), num(gpu), num(temp == null ? null : parseOrNull(temp[0])), temp == null ? "" : temp[1]);
    }

    /** Alias kept for older web bundles that used getTelemetry(). */
    @JavascriptInterface
    public String getTelemetry() {
        return read();
    }

    /* ================= MOBILE STORAGE BRIDGE ================= */

    @JavascriptInterface
    public String storageState() {
        boolean all = false;
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                all = Environment.isExternalStorageManager();
            } else {
                all = ctx.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE)
                        == PackageManager.PERMISSION_GRANTED;
            }
        } catch (Exception ignored) { }
        File root = Environment.getExternalStorageDirectory();
        String rootPath = root != null ? root.getAbsolutePath() : "/storage/emulated/0";
        long totalBytes = 0;
        long freeBytes = 0;
        try {
            StatFs sf = new StatFs(rootPath);
            totalBytes = sf.getTotalBytes();
            freeBytes = sf.getAvailableBytes();
        } catch (Exception ignored) { }
        return "{\"ok\":true,\"allFiles\":" + all
                + ",\"root\":\"" + esc(rootPath) + "\""
                + ",\"totalBytes\":" + totalBytes
                + ",\"freeBytes\":" + freeBytes + "}";
    }

    /** Request phone storage permission safely without crashing the activity. */
    @JavascriptInterface
    public boolean requestStoragePermission() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                return openAllFilesSettings();
            }
            if (activity != null) {
                activity.runOnUiThread(() -> ActivityCompat.requestPermissions(
                        activity,
                        new String[]{
                                Manifest.permission.READ_EXTERNAL_STORAGE,
                                Manifest.permission.WRITE_EXTERNAL_STORAGE
                        },
                        1002
                ));
                return true;
            }
            return openAllFilesSettings();
        } catch (Exception e) {
            return false;
        }
    }

    /** Open the system screen where the user allows "All files access". */
    @JavascriptInterface
    public boolean openAllFilesSettings() {
        try {
            Intent i;
            if (Build.VERSION.SDK_INT >= 30) {
                i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
                i.setData(Uri.parse("package:" + ctx.getPackageName()));
                if (i.resolveActivity(ctx.getPackageManager()) == null) {
                    i = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                }
            } else {
                i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                i.setData(Uri.parse("package:" + ctx.getPackageName()));
            }
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            return true;
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(fallback);
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }

    /** Open a URL in the device browser (used for real Google Drive OAuth). */
    @JavascriptInterface
    public boolean openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(String.valueOf(url)));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** Exit app when double-back is confirmed in JS. */
    @JavascriptInterface
    public void exitApp() {
        if (activity != null) {
            activity.runOnUiThread(() -> {
                try { activity.finish(); } catch (Exception ignored) { }
            });
        }
    }

    /** List one folder as JSON: files and directories with size and mtime. */
    @JavascriptInterface
    public String listDir(String path) {
        try {
            File dir = (path == null || path.trim().isEmpty())
                    ? Environment.getExternalStorageDirectory()
                    : new File(path);
            if (!dir.exists() || !dir.isDirectory()) {
                return "{\"ok\":false,\"error\":\"Folder not found\"}";
            }
            File[] items = dir.listFiles();
            if (items == null) {
                return "{\"ok\":false,\"error\":\"Permission required to read this folder.\"}";
            }
            StringBuilder sb = new StringBuilder(4096);
            sb.append("{\"ok\":true,\"path\":\"").append(esc(dir.getAbsolutePath())).append("\",\"entries\":[");
            java.util.Arrays.sort(items, (a, b) -> {
                if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                return a.getName().compareToIgnoreCase(b.getName());
            });
            boolean first = true;
            for (File f : items) {
                if (!first) sb.append(',');
                first = false;
                sb.append("{\"name\":\"").append(esc(f.getName()))
                  .append("\",\"path\":\"").append(esc(f.getAbsolutePath()))
                  .append("\",\"dir\":").append(f.isDirectory())
                  .append(",\"size\":").append(f.isDirectory() ? 0 : f.length())
                  .append(",\"mtime\":").append(f.lastModified())
                  .append('}');
            }
            sb.append("]}");
            return sb.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Read a text file for in-app preview (max 1.5 MB, UTF-8). */
    @JavascriptInterface
    public String readTextFile(String path) {
        try {
            File f = new File(path);
            if (!f.exists() || !f.isFile()) return "{\"ok\":false,\"error\":\"File not found\"}";
            if (f.length() > 1572864) return "{\"ok\":false,\"error\":\"File is too large for text preview\"}";
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
                char[] buf = new char[8192];
                int n;
                while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
            }
            return "{\"ok\":true,\"text\":\"" + esc(sb.toString()) + "\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Read a mobile file as Base64 for uploading or archive/media preview (max 32 MB). */
    @JavascriptInterface
    public String readFileBase64(String path) {
        try {
            File f = new File(path);
            if (!f.exists() || !f.isFile()) return "{\"ok\":false,\"error\":\"File not found\"}";
            if (f.length() > 33554432) return "{\"ok\":false,\"error\":\"File exceeds 32 MB viewer limit\"}";
            byte[] data = new byte[(int) f.length()];
            try (FileInputStream fis = new FileInputStream(f)) {
                int off = 0;
                while (off < data.length) {
                    int n = fis.read(data, off, data.length - off);
                    if (n < 0) break;
                    off += n;
                }
            }
            String b64 = Base64.encodeToString(data, Base64.NO_WRAP);
            return "{\"ok\":true,\"name\":\"" + esc(f.getName()) + "\",\"size\":" + data.length + ",\"base64\":\"" + b64 + "\"}";
        } catch (OutOfMemoryError oom) {
            return "{\"ok\":false,\"error\":\"File is too large for device memory\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Save a Base64 file from Google Drive into the phone's Download folder. */
    @JavascriptInterface
    public String writeDownloadBase64(String fileName, String base64) {
        try {
            String safe = String.valueOf(fileName == null ? "file" : fileName).replaceAll("[\\\\/:*?\"<>|]", "_");
            if (safe.trim().isEmpty()) safe = "download.bin";
            File dl = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dl.exists()) dl.mkdirs();
            File out = new File(dl, safe);
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            try (FileOutputStream fos = new FileOutputStream(out)) {
                fos.write(bytes);
            }
            return "{\"ok\":true,\"path\":\"" + esc(out.getAbsolutePath()) + "\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Rename, delete, copy or move a real mobile file/folder from the Storage menu. */
    @JavascriptInterface
    public String fileAction(String action, String path, String target) {
        try {
            File f = new File(String.valueOf(path == null ? "" : path));
            if (!f.exists()) return "{\"ok\":false,\"error\":\"File not found\"}";
            String act = String.valueOf(action == null ? "" : action).toLowerCase();
            if (act.equals("rename")) {
                String name = String.valueOf(target == null ? "" : target).replaceAll("[\\\\/]", "_").trim();
                if (name.isEmpty()) return "{\"ok\":false,\"error\":\"Enter a name\"}";
                File dest = new File(f.getParentFile(), name);
                if (dest.exists()) return "{\"ok\":false,\"error\":\"A file with that name exists\"}";
                if (!f.renameTo(dest)) return "{\"ok\":false,\"error\":\"Rename failed\"}";
                return "{\"ok\":true,\"path\":\"" + esc(dest.getAbsolutePath()) + "\"}";
            }
            if (act.equals("delete")) {
                if (!deleteRec(f)) return "{\"ok\":false,\"error\":\"Delete failed\"}";
                return "{\"ok\":true}";
            }
            File dst = new File(String.valueOf(target == null ? "" : target));
            if (dst.isDirectory()) dst = new File(dst, f.getName());
            if (dst.getAbsolutePath().equals(f.getAbsolutePath())) return "{\"ok\":false,\"error\":\"Same location\"}";
            if (dst.exists()) return "{\"ok\":false,\"error\":\"Destination already exists\"}";
            copyRec(f, dst);
            if (act.equals("move") && !deleteRec(f)) return "{\"ok\":false,\"error\":\"Copied, but could not remove the original\"}";
            return "{\"ok\":true,\"path\":\"" + esc(dst.getAbsolutePath()) + "\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    private static boolean deleteRec(File f) {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) if (!deleteRec(k)) return false;
        }
        return f.delete();
    }

    private static void copyRec(File src, File dst) throws Exception {
        if (src.isDirectory()) {
            dst.mkdirs();
            File[] kids = src.listFiles();
            if (kids != null) for (File k : kids) copyRec(k, new File(dst, k.getName()));
            return;
        }
        File parent = dst.getParentFile();
        if (parent != null) parent.mkdirs();
        try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static String esc(String s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.toString();
    }

    private static Double parseOrNull(String s) {
        try { return Double.parseDouble(s); } catch (Exception e) { return null; }
    }

    private static String num(Double v) {
        if (v == null || v.isNaN() || v.isInfinite()) return "null";
        return String.format(Locale.US, "%.1f", v);
    }

    private static double clamp(double v) {
        return Math.max(0, Math.min(100, v));
    }

    /** Start a temporary localhost OAuth callback server for Google Desktop clients. */
    @JavascriptInterface
    public String startLoopbackOAuth() {
        try {
            if (oauthServer != null && !oauthServer.isClosed()) {
                try { oauthServer.close(); } catch (Exception ignored) { }
            }
            ServerSocket srv = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
            srv.setSoTimeout(180000);
            oauthServer = srv;
            int port = srv.getLocalPort();
            Thread t = new Thread(() -> {
                try (ServerSocket server = srv; Socket sock = server.accept()) {
                    BufferedReader br = new BufferedReader(new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8));
                    String firstLine = br.readLine();
                    String pathAndQuery = "/";
                    if (firstLine != null) {
                        String[] parts = firstLine.split("\\s+");
                        if (parts.length >= 2) pathAndQuery = parts[1];
                    }
                    int qIdx = pathAndQuery.indexOf('?');
                    String query = qIdx >= 0 ? pathAndQuery.substring(qIdx) : "";
                    String appLink = "com.jarvis.assistant.android://oauth2redirect" + query;
                    String safeHref = appLink.replace("\"", "&quot;");
                    String html = "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
                        + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                        + "<title>Sign in successful</title>"
                        + "<meta http-equiv=\"refresh\" content=\"0;url=" + safeHref + "\">"
                        + "</head><body style=\"margin:0;min-height:100vh;background:#000;color:#fff;"
                        + "display:flex;flex-direction:column;align-items:center;justify-content:center;"
                        + "font-family:Arial,sans-serif;text-align:center;padding:24px;gap:10px\">"
                        + "<div style=\"font-size:28px;font-weight:700;line-height:1.2;\">Sign in successful</div>"
                        + "<div style=\"font-size:16px;line-height:1.5;max-width:340px;\">Your JARVIS Drive storage connecting<br>Go back to app</div>"
                        + "<a href=\"" + safeHref + "\" style=\"margin-top:18px;color:#fff;text-decoration:underline;font-size:16px\">Go back to app</a>"
                        + "</body></html>";
                    byte[] body = html.getBytes(StandardCharsets.UTF_8);
                    String hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
                        + "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
                    OutputStream os = sock.getOutputStream();
                    os.write(hdr.getBytes(StandardCharsets.US_ASCII));
                    os.write(body);
                    os.flush();
                } catch (Exception ignored) { }
            }, "jarvis-oauth-loopback");
            t.setDaemon(true);
            t.start();
            return "{\"ok\":true,\"redirectUri\":\"http://127.0.0.1:" + port + "\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Real CPU load from /proc/stat with Process CPU fallback on Android 8+. */
    private double cpuLoad() {
        try (BufferedReader r = new BufferedReader(new FileReader("/proc/stat"))) {
            String line = r.readLine();
            if (line != null) {
                String[] p = line.trim().split("\\s+");
                long idle = Long.parseLong(p[4]) + Long.parseLong(p[5]);
                long total = 0;
                for (int i = 1; i < p.length; i++) total += Long.parseLong(p[i]);
                double pct = Double.NaN;
                if (lastCpuTotal >= 0 && total > lastCpuTotal) {
                    long dTotal = total - lastCpuTotal;
                    long dIdle = idle - lastCpuIdle;
                    pct = clamp((1.0 - (double) dIdle / dTotal) * 100.0);
                }
                lastCpuTotal = total;
                lastCpuIdle = idle;
                if (!Double.isNaN(pct)) return pct;
            }
        } catch (Exception ignored) { }

        long nowWall = SystemClock.elapsedRealtime();
        long nowCpu = Process.getElapsedCpuTime();
        double pct = Double.NaN;
        if (lastWallMs > 0 && nowWall > lastWallMs && lastProcCpuMs >= 0 && nowCpu >= lastProcCpuMs) {
            int cores = Math.max(1, Runtime.getRuntime().availableProcessors());
            double capMs = (double) (nowWall - lastWallMs) * cores;
            pct = clamp(((nowCpu - lastProcCpuMs) / capMs) * 100.0);
        }
        lastWallMs = nowWall;
        lastProcCpuMs = nowCpu;
        return pct;
    }

    /** GPU busy percentage on drivers that expose it (Adreno/Mali/others). */
    private Double gpuLoad() {
        String[] paths = {
                "/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage",
                "/sys/class/kgsl/kgsl-3d0/gpubusy",
                "/sys/kernel/gpu/gpu_busy",
                "/sys/class/misc/mali0/device/utilisation",
                "/sys/devices/platform/mali.0/utilisation"
        };
        for (String path : paths) {
            try (BufferedReader r = new BufferedReader(new FileReader(path))) {
                String text = r.readLine();
                if (text == null) continue;
                String first = text.trim().split("\\s+")[0];
                double v = Double.parseDouble(first);
                if (path.endsWith("gpubusy")) {
                    String[] two = text.trim().split("\\s+");
                    if (two.length >= 2) {
                        double busy = Double.parseDouble(two[0]);
                        double all = Double.parseDouble(two[1]);
                        if (all > 0) return clamp(busy / all * 100.0);
                    }
                    continue;
                }
                return clamp(v <= 100 ? v : v / 10.0);
            } catch (Exception ignored) { }
        }
        return null;
    }

    private static Double readTempFile(String path) {
        try (BufferedReader r = new BufferedReader(new FileReader(path))) {
            String text = r.readLine();
            if (text == null) return null;
            double v = Double.parseDouble(text.trim());
            double c;
            if (Math.abs(v) > 1000) c = v / 1000.0;
            else if (Math.abs(v) > 200) c = v / 10.0;
            else c = v;
            if (c > -20 && c < 125) return c;
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    private String[] temperatureC() {
        double best = -1000;
        String source = "";
        File dir = new File("/sys/class/thermal");
        File[] zones = dir.listFiles();
        if (zones != null) {
            for (File zone : zones) {
                String name = zone.getName();
                if (!name.startsWith("thermal_zone")) continue;
                File f = new File(zone, "temp");
                if (!f.canRead()) continue;
                Double c = readTempFile(f.getAbsolutePath());
                if (c != null && c > 12 && c < 95 && c > best) {
                    best = c;
                    source = "thermal";
                }
            }
        }
        if (best > -1000) return new String[]{ String.format(Locale.US, "%.1f", best), source };

        try {
            Intent bat = ctx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (bat != null) {
                int tenths = bat.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
                if (tenths != Integer.MIN_VALUE && tenths > -200 && tenths < 1250) {
                    return new String[]{ String.format(Locale.US, "%.1f", tenths / 10.0), "battery" };
                }
            }
        } catch (Exception ignored) { }

        String[] batteryTempFiles = {
                "/sys/class/power_supply/battery/temp",
                "/sys/class/power_supply/battery/batt_temp",
                "/sys/class/power_supply/bms/temp"
        };
        for (String path : batteryTempFiles) {
            Double c = readTempFile(path);
            if (c != null) return new String[]{ String.format(Locale.US, "%.1f", c), "battery-sysfs" };
        }
        return null;
    }
}
