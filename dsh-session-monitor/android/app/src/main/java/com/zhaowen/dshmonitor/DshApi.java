package com.zhaowen.dshmonitor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;

/** 与电脑端 dsh-session-monitor 的 HTTP 接口通信（只读）。 */
public class DshApi {

    public static class Item {
        public String sessionId = "";
        public String title = "";
        public String workspace = "";
        public String reason = "";
        public long runningSince;
        public long lastActivityAt;
        public long quietMs;
        public long endedAt;
        public boolean hasDuration;
        public long durationMs;
    }

    public static class Snapshot {
        public boolean loading;
        public long updatedAt;
        public String server = "";
        public final List<Item> running = new ArrayList<>();
        public final List<Item> completed = new ArrayList<>();
    }

    public static class Result {
        public boolean ok;
        public Snapshot snapshot;
        public String error = "";
    }

    public static Result fetch(List<String> servers, String token) {
        Result result = new Result();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(base + "/api/mobile/snapshot").openConnection();
                c.setConnectTimeout(3000);
                c.setReadTimeout(5000);
                c.setRequestMethod("GET");
                c.setRequestProperty("Authorization", "Bearer " + token);
                int code = c.getResponseCode();
                if (code != 200) {
                    lastError = "HTTP " + code + " · " + base;
                    continue;
                }
                String body = readAll(c.getInputStream());
                Snapshot snap = parse(new JSONObject(body));
                snap.server = base;
                result.ok = true;
                result.snapshot = snap;
                return result;
            } catch (Exception e) {
                String msg = e.getMessage();
                lastError = (msg == null || msg.isEmpty() ? e.getClass().getSimpleName() : msg) + " · " + base;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        result.error = lastError;
        return result;
    }

    public static Snapshot parse(JSONObject obj) throws Exception {
        Snapshot snap = new Snapshot();
        snap.loading = obj.optBoolean("loading", false);
        snap.updatedAt = obj.optLong("updatedAt", 0);
        JSONArray run = obj.optJSONArray("running");
        if (run != null) {
            for (int i = 0; i < run.length(); i++) {
                JSONObject o = run.getJSONObject(i);
                Item it = new Item();
                it.sessionId = o.optString("sessionId", "");
                it.title = o.optString("title", "未命名会话");
                it.workspace = o.optString("workspace", "");
                it.runningSince = o.optLong("runningSince", 0);
                it.lastActivityAt = o.optLong("lastActivityAt", 0);
                it.quietMs = o.optLong("quietMs", 0);
                snap.running.add(it);
            }
        }
        JSONArray done = obj.optJSONArray("completed");
        if (done != null) {
            for (int i = 0; i < done.length(); i++) {
                JSONObject o = done.getJSONObject(i);
                Item it = new Item();
                it.sessionId = o.optString("sessionId", "");
                it.title = o.optString("title", "未命名会话");
                it.workspace = o.optString("workspace", "");
                it.reason = o.optString("reason", "unknown");
                it.endedAt = o.optLong("endedAt", 0);
                if (o.has("durationMs") && !o.isNull("durationMs")) {
                    it.hasDuration = true;
                    it.durationMs = o.optLong("durationMs", 0);
                }
                snap.completed.add(it);
            }
        }
        return snap;
    }

    private static String readAll(InputStream in) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    public static String kindLabel(String reason) {
        if ("completed".equals(reason)) return "会话完成";
        if ("error".equals(reason)) return "会话出错";
        if ("aborted".equals(reason) || "interrupted".equals(reason)) return "会话中断";
        return "会话结束";
    }

    public static String completionKey(Item item) {
        return item.sessionId + "|" + item.endedAt + "|" + item.reason;
    }

    public static String formatDuration(long ms) {
        long sec = Math.max(0, Math.round(ms / 1000.0));
        if (sec < 60) return sec + " 秒";
        long min = sec / 60;
        if (min < 60) return min + " 分 " + (sec % 60) + " 秒";
        long hour = min / 60;
        return hour + " 小时 " + (min % 60) + " 分";
    }

    public static String formatClock(long ms) {
        long sec = Math.max(0, ms / 1000);
        long min = sec / 60;
        if (min < 60) return min + ":" + pad2(sec % 60);
        long hour = min / 60;
        return hour + ":" + pad2(min % 60) + ":" + pad2(sec % 60);
    }

    public static String formatRelative(long ts, long now) {
        long diff = Math.max(0, now - ts);
        if (diff < 5000) return "刚刚";
        if (diff < 60000) return (diff / 1000) + " 秒前";
        if (diff < 3600000) return (diff / 60000) + " 分钟前";
        if (diff < 86400000) return (diff / 3600000) + " 小时前";
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(ts);
        return (c.get(Calendar.MONTH) + 1) + " 月 " + c.get(Calendar.DAY_OF_MONTH) + " 日";
    }

    private static String pad2(long n) {
        return n < 10 ? "0" + n : String.valueOf(n);
    }
}
