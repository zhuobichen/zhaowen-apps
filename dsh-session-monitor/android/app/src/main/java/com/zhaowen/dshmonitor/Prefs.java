package com.zhaowen.dshmonitor;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 本机偏好：多台电脑的地址/设备凭据/权限、当前选中的电脑、每台电脑独立的同步状态与通知游标。
 * 旧版单电脑数据在首次读取时自动迁移成一台电脑，不需要重新配对。
 */
public class Prefs {
    private static final String KEY_COMPUTERS = "computersV1";
    private static final String KEY_ACTIVE = "activeComputerId";
    private final SharedPreferences sp;

    /** One connected computer: pairing profile + its own sync/notification state. */
    public static class Computer {
        public String id = "";
        public String serverName = "";
        public String urls = "";
        public String deviceToken = "";
        public String deviceId = "";
        public String deviceName = "";
        public String role = "watch";
        // Per-computer state
        public String activeServer = "";
        public String lastSnapshot = "";
        public long lastOkAt = 0;
        public String lastError = "";
        public long lastEventId = -1;
        public boolean baselineReady = false;
        public Set<String> seen = new HashSet<>();
        public String balanceJson = "";
    }

    public Prefs(Context ctx) {
        sp = ctx.getSharedPreferences("dshmonitor", Context.MODE_PRIVATE);
        migrateLegacy();
    }

    private static String stateKey(String id, String field) {
        return "comp." + id + "." + field;
    }

    private static String computeId(String deviceId, String urls, String serverName) {
        String id = deviceId == null ? "" : deviceId.trim();
        if (id.isEmpty()) {
            String seed = (urls == null ? "" : urls) + "|" + (serverName == null ? "" : serverName);
            id = "c-" + Integer.toHexString(seed.hashCode()) + "-" + (serverName == null ? "" : serverName.replaceAll("[^A-Za-z0-9_-]", "")).substring(0, Math.min(8, (serverName == null ? "" : serverName.replaceAll("[^A-Za-z0-9_-]", "")).length()));
        }
        return id;
    }

    private void migrateLegacy() {
        List<Computer> list = readProfiles();
        if (list.isEmpty()) {
            String legacyToken = sp.getString("deviceToken", "");
            if (legacyToken != null && !legacyToken.isEmpty()) {
                Computer c = new Computer();
                c.deviceToken = legacyToken;
                c.deviceId = sp.getString("deviceId", "");
                c.serverName = sp.getString("serverName", "");
                c.urls = sp.getString("servers", BuildConfig.DEFAULT_SERVERS);
                c.deviceName = sp.getString("deviceName", "");
                c.role = sp.getString("deviceRole", "watch");
                c.id = computeId(c.deviceId, c.urls, c.serverName);
                // Seed per-computer state from legacy single-computer keys.
                c.lastSnapshot = sp.getString("lastSnapshot", "");
                c.lastOkAt = sp.getLong("lastOkAt", 0);
                c.lastError = sp.getString("lastError", "");
                c.lastEventId = sp.getLong("lastEventId", -1);
                c.baselineReady = sp.getBoolean("baselineReady", false);
                c.seen = new HashSet<>(sp.getStringSet("seenCompletions", new HashSet<String>()));
                c.activeServer = sp.getString("activeServer", "");
                c.balanceJson = sp.getString("balanceJson", "");
                writeProfile(c);
                writeState(c);
                sp.edit().putString(KEY_ACTIVE, c.id).apply();
                // Legacy state keys are no longer read after migration.
                sp.edit()
                        .remove("deviceToken").remove("deviceId").remove("serverName")
                        .remove("deviceRole").remove("deviceName")
                        .remove("lastSnapshot").remove("lastOkAt").remove("lastError")
                        .remove("lastEventId").remove("baselineReady").remove("seenCompletions")
                        .remove("activeServer").remove("balanceJson").remove("servers").remove("token")
                        .apply();
            }
        } else {
            String active = sp.getString(KEY_ACTIVE, "");
            if (active == null || active.isEmpty() || findProfile(list, active) == null) {
                sp.edit().putString(KEY_ACTIVE, list.get(0).id).apply();
            }
        }
    }

    private static Computer findProfile(List<Computer> list, String id) {
        if (id == null) return null;
        for (Computer c : list) if (id.equals(c.id)) return c;
        return null;
    }

    /** Read profiles (without state) from SharedPreferences. */
    private List<Computer> readProfiles() {
        List<Computer> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(sp.getString(KEY_COMPUTERS, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Computer c = new Computer();
                c.id = o.optString("id", "");
                c.serverName = o.optString("serverName", "");
                c.urls = o.optString("urls", "");
                c.deviceToken = o.optString("deviceToken", "");
                c.deviceId = o.optString("deviceId", "");
                c.deviceName = o.optString("deviceName", "");
                c.role = o.optString("role", "watch");
                if (!c.id.isEmpty() && !c.deviceToken.isEmpty()) out.add(c);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private void saveProfiles(List<Computer> list) {
        JSONArray arr = new JSONArray();
        for (Computer c : list) {
            try {
                JSONObject o = new JSONObject();
                o.put("id", c.id);
                o.put("serverName", c.serverName);
                o.put("urls", c.urls);
                o.put("deviceToken", c.deviceToken);
                o.put("deviceId", c.deviceId);
                o.put("deviceName", c.deviceName);
                o.put("role", c.role);
                arr.put(o);
            } catch (Exception ignored) { }
        }
        sp.edit().putString(KEY_COMPUTERS, arr.toString()).apply();
    }

    private void writeProfile(Computer c) {
        List<Computer> list = readProfiles();
        List<Computer> next = new ArrayList<>();
        boolean replaced = false;
        for (Computer old : list) {
            if (old.id.equals(c.id)) {
                next.add(c);
                replaced = true;
            } else {
                next.add(old);
            }
        }
        if (!replaced) next.add(c);
        saveProfiles(next);
    }

    private void writeState(Computer c) {
        sp.edit()
                .putString(stateKey(c.id, "activeServer"), c.activeServer == null ? "" : c.activeServer)
                .putString(stateKey(c.id, "snapshot"), c.lastSnapshot == null ? "" : c.lastSnapshot)
                .putLong(stateKey(c.id, "lastOkAt"), c.lastOkAt)
                .putString(stateKey(c.id, "lastError"), c.lastError == null ? "" : c.lastError)
                .putLong(stateKey(c.id, "lastEventId"), c.lastEventId)
                .putBoolean(stateKey(c.id, "baselineReady"), c.baselineReady)
                .putStringSet(stateKey(c.id, "seen"), new HashSet<>(c.seen))
                .putString(stateKey(c.id, "balance"), c.balanceJson == null ? "" : c.balanceJson)
                .apply();
    }

    private void readState(Computer c) {
        c.activeServer = sp.getString(stateKey(c.id, "activeServer"), "");
        c.lastSnapshot = sp.getString(stateKey(c.id, "snapshot"), "");
        c.lastOkAt = sp.getLong(stateKey(c.id, "lastOkAt"), 0);
        c.lastError = sp.getString(stateKey(c.id, "lastError"), "");
        c.lastEventId = sp.getLong(stateKey(c.id, "lastEventId"), -1);
        c.baselineReady = sp.getBoolean(stateKey(c.id, "baselineReady"), false);
        c.seen = new HashSet<>(sp.getStringSet(stateKey(c.id, "seen"), new HashSet<String>()));
        c.balanceJson = sp.getString(stateKey(c.id, "balance"), "");
    }

    public synchronized List<Computer> computers() {
        List<Computer> list = readProfiles();
        for (Computer c : list) readState(c);
        return list;
    }

    public synchronized Computer computer(String id) {
        if (id == null || id.isEmpty()) return null;
        List<Computer> list = readProfiles();
        Computer c = findProfile(list, id);
        if (c == null) return null;
        readState(c);
        return c;
    }

    public synchronized String activeComputerId() {
        String id = sp.getString(KEY_ACTIVE, "");
        if (id == null || id.isEmpty()) return "";
        return findProfile(readProfiles(), id) == null ? "" : id;
    }

    public synchronized Computer activeComputer() {
        List<Computer> list = readProfiles();
        if (list.isEmpty()) return null;
        Computer c = findProfile(list, sp.getString(KEY_ACTIVE, ""));
        if (c == null) c = list.get(0);
        readState(c);
        return c;
    }

    public synchronized void setActiveComputer(String id) {
        if (id != null && !id.isEmpty() && findProfile(readProfiles(), id) != null) {
            sp.edit().putString(KEY_ACTIVE, id).apply();
        }
    }

    /** Add or refresh one computer and make it active; existing computers stay untouched. */
    public synchronized Computer addOrUpdateComputer(String url, String serverName, String deviceToken, String deviceId, String role, String deviceName) {
        String cleanUrl = url == null ? "" : url.trim();
        Computer c = new Computer();
        c.deviceId = deviceId == null ? "" : deviceId;
        c.id = computeId(c.deviceId, cleanUrl, serverName);
        c.serverName = serverName == null ? "" : serverName;
        c.urls = cleanUrl;
        c.deviceToken = deviceToken == null ? "" : deviceToken;
        c.deviceName = deviceName == null ? "" : deviceName;
        c.role = role == null || role.isEmpty() ? "watch" : role;
        // If re-pairing this exact computer, keep the existing state (cursor/snapshot); reset only connection errors.
        Computer old = computer(c.id);
        if (old != null) {
            c.lastSnapshot = old.lastSnapshot;
            c.lastOkAt = old.lastOkAt;
            c.lastError = "";
            c.lastEventId = old.lastEventId;
            c.baselineReady = old.baselineReady;
            c.seen = old.seen;
            c.activeServer = cleanUrl;
            c.balanceJson = old.balanceJson;
        }
        writeProfile(c);
        writeState(c);
        sp.edit().putString(KEY_ACTIVE, c.id).apply();
        return c;
    }

    /** Legacy name used by pairing flow; now adds/switches to that computer instead of overwriting. */
    public void savePairing(String url, String serverName, String deviceToken, String deviceId, String role, String deviceName) {
        addOrUpdateComputer(url, serverName, deviceToken, deviceId, role, deviceName);
    }

    public synchronized void removeComputer(String id) {
        if (id == null || id.isEmpty()) return;
        List<Computer> list = readProfiles();
        List<Computer> next = new ArrayList<>();
        for (Computer c : list) if (!c.id.equals(id)) next.add(c);
        saveProfiles(next);
        sp.edit()
                .remove(stateKey(id, "activeServer"))
                .remove(stateKey(id, "snapshot"))
                .remove(stateKey(id, "lastOkAt"))
                .remove(stateKey(id, "lastError"))
                .remove(stateKey(id, "lastEventId"))
                .remove(stateKey(id, "baselineReady"))
                .remove(stateKey(id, "seen"))
                .remove(stateKey(id, "balance"))
                .apply();
        String active = sp.getString(KEY_ACTIVE, "");
        if (id.equals(active)) {
            sp.edit().putString(KEY_ACTIVE, next.isEmpty() ? "" : next.get(0).id).apply();
        }
    }

    /** Remove the currently selected computer (the old single-pairing "取消配对" action). */
    public void clearPairing() {
        String id = activeComputerId();
        if (!id.isEmpty()) removeComputer(id);
    }

    public synchronized void clearAllComputers() {
        for (Computer c : readProfiles()) removeComputer(c.id);
        sp.edit().putString(KEY_COMPUTERS, "[]").putString(KEY_ACTIVE, "").apply();
    }

    public static List<String> parseServerList(String raw) {
        List<String> out = new ArrayList<>();
        if (raw == null) return out;
        for (String part : raw.split("[\\s,，;；]+")) {
            String s = part.trim();
            if (s.isEmpty()) continue;
            while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
            if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
            if (!out.contains(s)) out.add(s);
        }
        return out;
    }

    public List<String> serverList(Computer c) {
        return parseServerList(c == null ? "" : c.urls);
    }

    /* ---------------- active computer convenience methods ---------------- */

    public String serversRaw() {
        Computer c = activeComputer();
        return c == null ? "" : c.urls;
    }

    public String token() {
        Computer c = activeComputer();
        return c == null ? "" : c.deviceToken;
    }

    public boolean isPaired() {
        Computer c = activeComputer();
        return c != null && c.deviceToken != null && !c.deviceToken.isEmpty();
    }

    public String deviceToken() { Computer c = activeComputer(); return c == null ? "" : c.deviceToken; }
    public String deviceId() { Computer c = activeComputer(); return c == null ? "" : c.deviceId; }
    public String deviceName() { Computer c = activeComputer(); return c == null ? "" : c.deviceName; }
    public String serverName() { Computer c = activeComputer(); return c == null ? "" : c.serverName; }
    public String deviceRole() { Computer c = activeComputer(); return c == null ? "watch" : c.role; }
    public String activeServer() { Computer c = activeComputer(); return c == null ? "" : c.activeServer; }
    public String balanceJson() { Computer c = activeComputer(); return c == null ? "" : c.balanceJson; }

    public void setActiveServer(String s) {
        String id = activeComputerId();
        if (!id.isEmpty()) setComputerActiveServer(id, s);
    }

    public List<String> serverList() {
        return serverList(activeComputer());
    }

    public long lastEventId() { Computer c = activeComputer(); return c == null ? -1 : c.lastEventId; }
    public void setLastEventId(long id) { String a = activeComputerId(); if (!a.isEmpty()) setComputerLastEventId(a, id); }
    public String lastSnapshot() { Computer c = activeComputer(); return c == null ? "" : c.lastSnapshot; }
    public void setLastSnapshot(String json) { String a = activeComputerId(); if (!a.isEmpty()) setComputerLastSnapshot(a, json); }
    public long lastOkAt() { Computer c = activeComputer(); return c == null ? 0 : c.lastOkAt; }
    public void setLastOkAt(long t) { String a = activeComputerId(); if (!a.isEmpty()) setComputerLastOkAt(a, t); }
    public String lastError() { Computer c = activeComputer(); return c == null ? "" : c.lastError; }
    public void setLastError(String e) { String a = activeComputerId(); if (!a.isEmpty()) setComputerLastError(a, e); }
    public Set<String> seen() { Computer c = activeComputer(); return c == null ? new HashSet<String>() : new HashSet<>(c.seen); }
    public void setSeen(Set<String> seen) { String a = activeComputerId(); if (!a.isEmpty()) setComputerSeen(a, seen); }
    public boolean baselineReady() { Computer c = activeComputer(); return c != null && c.baselineReady; }
    public void setBaselineReady(boolean v) { String a = activeComputerId(); if (!a.isEmpty()) setComputerBaselineReady(a, v); }

    /* ---------------- per-computer state accessors ---------------- */

    public String lastSnapshot(String id) { Computer c = computer(id); return c == null ? "" : c.lastSnapshot; }
    public void setComputerLastSnapshot(String id, String json) { sp.edit().putString(stateKey(id, "snapshot"), json == null ? "" : json).apply(); }
    public long lastOkAt(String id) { Computer c = computer(id); return c == null ? 0 : c.lastOkAt; }
    public void setComputerLastOkAt(String id, long t) { sp.edit().putLong(stateKey(id, "lastOkAt"), t).apply(); }
    public String lastError(String id) { Computer c = computer(id); return c == null ? "" : c.lastError; }
    public void setComputerLastError(String id, String e) { sp.edit().putString(stateKey(id, "lastError"), e == null ? "" : e).apply(); }
    public long lastEventId(String id) { Computer c = computer(id); return c == null ? -1 : c.lastEventId; }
    public void setComputerLastEventId(String id, long cursor) { sp.edit().putLong(stateKey(id, "lastEventId"), cursor).apply(); }
    public boolean baselineReady(String id) { Computer c = computer(id); return c != null && c.baselineReady; }
    public void setComputerBaselineReady(String id, boolean v) { sp.edit().putBoolean(stateKey(id, "baselineReady"), v).apply(); }
    public Set<String> seen(String id) { Computer c = computer(id); return c == null ? new HashSet<String>() : new HashSet<>(c.seen); }
    public void setComputerSeen(String id, Set<String> seen) { sp.edit().putStringSet(stateKey(id, "seen"), new HashSet<>(seen == null ? new HashSet<String>() : seen)).apply(); }
    public String activeServer(String id) { Computer c = computer(id); return c == null ? "" : c.activeServer; }
    public void setComputerActiveServer(String id, String server) { sp.edit().putString(stateKey(id, "activeServer"), server == null ? "" : server).apply(); }
    public String balanceJson(String id) { Computer c = computer(id); return c == null ? "" : c.balanceJson; }
    public void setComputerBalanceJson(String id, String json) { sp.edit().putString(stateKey(id, "balance"), json == null ? "" : json).apply(); }

    /* ---------------- other preferences ---------------- */

    public Set<String> collapsedGroups() {
        return new HashSet<>(sp.getStringSet("collapsedGroups", new HashSet<String>()));
    }

    public void setCollapsedGroups(Set<String> groups) {
        sp.edit().putStringSet("collapsedGroups", new HashSet<>(groups)).apply();
    }

    public void save(String servers, String token) {
        // Legacy API: keep it working for the active computer.
        Computer c = activeComputer();
        if (c == null) return;
        c.urls = servers == null ? "" : servers.trim();
        c.deviceToken = token == null ? "" : token.trim();
        writeProfile(c);
    }

    public boolean monitorEnabled() {
        return sp.getBoolean("monitor", true);
    }

    public void setMonitorEnabled(boolean on) {
        sp.edit().putBoolean("monitor", on).apply();
    }

    public String sourceTab() {
        return sp.getString("sourceTab", "dsh");
    }

    public void setSourceTab(String source) {
        sp.edit().putString("sourceTab", "codex".equals(source) ? "codex" : "dsh").apply();
    }
}
