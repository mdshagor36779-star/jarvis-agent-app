package com.jarvis.agent;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.BatteryManager;
import android.webkit.JavascriptInterface;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.util.Locale;

/**
 * Real device telemetry for the Android APK.
 *
 * The web HUD calls window.JarvisNative.read() and receives JSON:
 *   {"cpuLoad": 12.4, "gpuLoad": 8.0, "tempC": 38.2, "tempSource": "battery"}
 * Any value that cannot be read on the device is returned as null.
 *
 * Install (after `npx cap add android`), in
 * android/app/src/main/java/com/jarvis/agent/MainActivity.java:
 *
 *   getBridge().getWebView().addJavascriptInterface(
 *       new JarvisNative(this), "JarvisNative");
 */
public class JarvisNative {
    private final Context ctx;
    private long lastCpuTotal = -1;
    private long lastCpuIdle = -1;

    public JarvisNative(Context context) {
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

    /** True when the app may list the phone's shared storage. */
    @JavascriptInterface
    public String storageState() {
        boolean all = true;
        try {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                all = android.os.Environment.isExternalStorageManager();
            } else {
                all = ctx.checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE)
                        == android.content.pm.PackageManager.PERMISSION_GRANTED;
            }
        } catch (Exception ignored) { }
        File root = android.os.Environment.getExternalStorageDirectory();
        return "{\"ok\":true,\"allFiles\":" + all
                + ",\"root\":\"" + esc(root != null ? root.getAbsolutePath() : "/storage/emulated/0") + "\"}";
    }

    /** Open the system screen where the user allows "All files access". */
    @JavascriptInterface
    public boolean openAllFilesSettings() {
        try {
            Intent i;
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                i = new Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
                i.setData(android.net.Uri.parse("package:" + ctx.getPackageName()));
            } else {
                i = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                i.setData(android.net.Uri.parse("package:" + ctx.getPackageName()));
            }
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** List one folder as JSON: files and directories with size and mtime. */
    @JavascriptInterface
    public String listDir(String path) {
        try {
            File dir = (path == null || path.trim().isEmpty())
                    ? android.os.Environment.getExternalStorageDirectory()
                    : new File(path);
            if (!dir.exists() || !dir.isDirectory()) {
                return "{\"ok\":false,\"error\":\"Folder not found\"}";
            }
            File[] items = dir.listFiles();
            StringBuilder sb = new StringBuilder(4096);
            sb.append("{\"ok\":true,\"path\":\"").append(esc(dir.getAbsolutePath())).append("\",\"entries\":[");
            if (items != null) {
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
            }
            sb.append("]}");
            return sb.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
        }
    }

    /** Read a small text file for the in-app preview (max 512 KB). */
    @JavascriptInterface
    public String readTextFile(String path) {
        try {
            File f = new File(path);
            if (!f.exists() || !f.isFile()) return "{\"ok\":false,\"error\":\"File not found\"}";
            if (f.length() > 524288) return "{\"ok\":false,\"error\":\"File is too large to preview\"}";
            StringBuilder sb = new StringBuilder();
            BufferedReader r = new BufferedReader(new FileReader(f));
            char[] buf = new char[4096];
            int n;
            while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
            r.close();
            return "{\"ok\":true,\"text\":\"" + esc(sb.toString()) + "\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}";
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

    /** Real CPU load from the kernel's /proc/stat counters. */
    private double cpuLoad() {
        try (BufferedReader r = new BufferedReader(new FileReader("/proc/stat"))) {
            String line = r.readLine();
            if (line == null) return Double.NaN;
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
            return pct;
        } catch (Exception e) {
            return Double.NaN;
        }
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
                // Adreno "gpubusy" reports "busy total" instead of a percent.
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
            } catch (Exception ignored) {
                // Try the next driver path.
            }
        }
        return null;
    }

    /** Reads a temperature in Celsius from a sysfs file, or null. */
    private static Double readTempFile(String path) {
        try (BufferedReader r = new BufferedReader(new FileReader(path))) {
            String text = r.readLine();
            if (text == null) return null;
            double v = Double.parseDouble(text.trim());
            // Most kernels report millidegrees; a few report tenths or degrees.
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

    /**
     * Device temperature: the hottest readable thermal zone, then the battery
     * sensor. The battery sensor is available on virtually every phone and is
     * the fallback when SELinux hides /sys/class/thermal from apps.
     */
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
                if (c != null && c > best && c < 100) {
                    best = c;
                    source = "thermal";
                }
            }
        }
        if (best > -1000) return new String[]{ String.format(Locale.US, "%.1f", best), source };

        String[] batteryTempFiles = {
                "/sys/class/power_supply/battery/temp",
                "/sys/class/power_supply/battery/batt_temp",
                "/sys/class/power_supply/bms/temp"
        };
        for (String path : batteryTempFiles) {
            Double c = readTempFile(path);
            if (c != null) return new String[]{ String.format(Locale.US, "%.1f", c), "battery-sysfs" };
        }

        try {
            Intent bat = ctx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (bat != null) {
                int tenths = bat.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
                if (tenths != Integer.MIN_VALUE && tenths > -200 && tenths < 1250) {
                    return new String[]{ String.format(Locale.US, "%.1f", tenths / 10.0), "battery" };
                }
            }
        } catch (Exception ignored) {
            // No battery temperature either.
        }
        return null;
    }
}
