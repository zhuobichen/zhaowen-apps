package com.zhaowen.dshmonitor;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** 本机偏好：电脑地址、访问令牌、后台监视开关、最近一次同步结果。 */
public class Prefs {
    private final SharedPreferences sp;

    public Prefs(Context ctx) {
        sp = ctx.getSharedPreferences("dshmonitor", Context.MODE_PRIVATE);
    }

    public String serversRaw() {
        return sp.getString("servers", BuildConfig.DEFAULT_SERVERS);
    }

    public String token() {
        return sp.getString("token", BuildConfig.DEFAULT_TOKEN);
    }

    public void save(String servers, String token) {
        sp.edit()
                .putString("servers", servers == null ? "" : servers.trim())
                .putString("token", token == null ? "" : token.trim())
                .apply();
    }

    public List<String> serverList() {
        List<String> out = new ArrayList<>();
        String raw = serversRaw();
        if (raw == null) return out;
        for (String part : raw.split("[\\s,，]+")) {
            String s = part.trim();
            if (s.isEmpty()) continue;
            while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
            if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
            if (!out.contains(s)) out.add(s);
        }
        return out;
    }

    public boolean monitorEnabled() {
        return sp.getBoolean("monitor", true);
    }

    public void setMonitorEnabled(boolean on) {
        sp.edit().putBoolean("monitor", on).apply();
    }

    public String lastSnapshot() {
        return sp.getString("lastSnapshot", "");
    }

    public void setLastSnapshot(String json) {
        sp.edit().putString("lastSnapshot", json == null ? "" : json).apply();
    }

    public long lastOkAt() {
        return sp.getLong("lastOkAt", 0);
    }

    public void setLastOkAt(long t) {
        sp.edit().putLong("lastOkAt", t).apply();
    }

    public String lastError() {
        return sp.getString("lastError", "");
    }

    public void setLastError(String e) {
        sp.edit().putString("lastError", e == null ? "" : e).apply();
    }

    public String activeServer() {
        return sp.getString("activeServer", "");
    }

    public void setActiveServer(String s) {
        sp.edit().putString("activeServer", s == null ? "" : s).apply();
    }

    public Set<String> seen() {
        return new HashSet<>(sp.getStringSet("seenCompletions", new HashSet<String>()));
    }

    public void setSeen(Set<String> seen) {
        sp.edit().putStringSet("seenCompletions", new HashSet<>(seen)).apply();
    }

    public String sourceTab() {
        return sp.getString("sourceTab", "dsh");
    }

    public void setSourceTab(String source) {
        sp.edit().putString("sourceTab", "codex".equals(source) ? "codex" : "dsh").apply();
    }

    public boolean baselineReady() {
        return sp.getBoolean("baselineReady", false);
    }

    public void setBaselineReady(boolean v) {
        sp.edit().putBoolean("baselineReady", v).apply();
    }
}
