package com.zhaowen.dshmonitor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;

/** 与电脑端 dsh-session-monitor 的 HTTP 接口通信（只读）。 */
public class DshApi {

    public static class Item {
        public String source = "dsh";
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
        public String status = "idle";
        public int childrenCount = 0;
        public int runningChildren = 0;
        public boolean running = false;
        public String parentId = "";
    }

    public static class Snapshot {
        public boolean loading;
        public long updatedAt;
        public String server = "";
        public final List<Item> running = new ArrayList<>();
        public final List<Item> completed = new ArrayList<>();
        public final List<Item> sessions = new ArrayList<>();
        public final List<Item> subagents = new ArrayList<>();
    }

    public static class Result {
        public boolean ok;
        public Snapshot snapshot;
        public String error = "";
    }

    public static class HistoryMessage {
        public String role = "";
        public String text = "";
        public long at;
        public long seq;
        public String id = "";
        public String msgId = "";
        public boolean pending = false;
    }

    public static class Progress {
        public boolean ok = false;
        public boolean running = false;
        public String activity = "idle";
        public String label = "";
        public String detail = "";
        public int step = 0;
        public int steps = 0;
        public int toolCalls = 0;
        public long runningSince = 0;
        public long turnStartedAt = 0;
        public String lastEndReason = "";
        public String pendingToolName = "";
        public String pendingToolArgs = "";
        public long pendingToolStartedAt = 0;
        public String lastToolName = "";
        public long lastToolDurationMs = 0;
        public long lastAssistantAt = 0;
        public String lastAssistantPreview = "";
        public long lastEventAt = 0;
        public long lastUserAt = 0;
        public long quietMs = 0;
        public long elapsedMs = 0;
    }

    public static class HistoryResult {
        public boolean ok;
        public String error = "";
        public String code = "";
        public String title = "";
        public String workspace = "";
        public boolean hasMore;
        public long oldestSeq;
        public final List<HistoryMessage> messages = new ArrayList<>();
        public final List<HistoryMessage> pending = new ArrayList<>();
        public Progress progress = null;
    }

    public static class SendResult {
        public boolean ok;
        public boolean accepted;
        public String error = "";
        public String code = "";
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
                it.source = o.optString("source", "dsh");
                it.sessionId = o.optString("sessionId", "");
                it.title = o.optString("title", "未命名会话");
                it.workspace = o.optString("workspace", "");
                it.runningSince = o.optLong("runningSince", 0);
                it.lastActivityAt = o.optLong("lastActivityAt", 0);
                it.quietMs = o.optLong("quietMs", 0);
                it.status = "running";
                it.childrenCount = o.optInt("childrenCount", 0);
                it.runningChildren = o.optInt("runningChildren", 0);
                snap.running.add(it);
            }
        }
        JSONArray done = obj.optJSONArray("completed");
        if (done != null) {
            for (int i = 0; i < done.length(); i++) {
                JSONObject o = done.getJSONObject(i);
                Item it = parseSessionItem(o);
                it.reason = o.optString("reason", "unknown");
                if (o.has("durationMs") && !o.isNull("durationMs")) {
                    it.hasDuration = true;
                    it.durationMs = o.optLong("durationMs", 0);
                }
                snap.completed.add(it);
            }
        }
        JSONArray all = obj.optJSONArray("sessions");
        if (all != null) {
            for (int i = 0; i < all.length(); i++) {
                JSONObject o = all.getJSONObject(i);
                Item it = parseSessionItem(o);
                it.status = o.optString("status", "idle");
                it.endedAt = o.optLong("endedAt", 0);
                it.reason = o.optString("reason", "");
                if (o.has("durationMs") && !o.isNull("durationMs")) {
                    it.hasDuration = true;
                    it.durationMs = o.optLong("durationMs", 0);
                }
                snap.sessions.add(it);
            }
        }
        JSONArray children = obj.optJSONArray("subagents");
        if (children != null) {
            for (int i = 0; i < children.length(); i++) {
                JSONObject o = children.getJSONObject(i);
                Item it = parseSessionItem(o);
                it.parentId = o.optString("parentId", "");
                it.running = o.optBoolean("running", false);
                it.status = it.running ? "running" : "idle";
                snap.subagents.add(it);
            }
        }
        return snap;
    }

    private static Item parseSessionItem(JSONObject o) {
        Item it = new Item();
        it.source = o.optString("source", "dsh");
        it.sessionId = o.optString("sessionId", "");
        it.title = o.optString("title", "未命名会话");
        it.workspace = o.optString("workspace", "");
        it.runningSince = o.optLong("runningSince", 0);
        it.lastActivityAt = o.optLong("lastActivityAt", 0);
        it.quietMs = o.optLong("quietMs", 0);
        it.childrenCount = o.optInt("childrenCount", 0);
        it.runningChildren = o.optInt("runningChildren", 0);
        return it;
    }

    public static Progress parseProgress(JSONObject o) {
        if (o == null) return null;
        Progress p = new Progress();
        p.ok = true;
        p.running = o.optBoolean("running", false);
        p.activity = o.optString("activity", "idle");
        p.label = o.optString("label", "");
        p.detail = o.optString("detail", "");
        p.step = o.optInt("step", 0);
        p.steps = o.optInt("steps", 0);
        p.toolCalls = o.optInt("toolCalls", 0);
        p.runningSince = o.optLong("runningSince", 0);
        p.turnStartedAt = o.optLong("turnStartedAt", 0);
        p.lastEndReason = o.optString("lastEndReason", "");
        JSONObject pt = o.optJSONObject("pendingTool");
        if (pt != null) {
            p.pendingToolName = pt.optString("name", "");
            p.pendingToolArgs = pt.optString("argsPreview", "");
            p.pendingToolStartedAt = pt.optLong("startedAt", 0);
        }
        JSONObject lt = o.optJSONObject("lastTool");
        if (lt != null) {
            p.lastToolName = lt.optString("name", "");
            p.lastToolDurationMs = lt.optLong("durationMs", 0);
        }
        JSONObject la = o.optJSONObject("lastAssistant");
        if (la != null) {
            p.lastAssistantAt = la.optLong("at", 0);
            p.lastAssistantPreview = la.optString("textPreview", "");
        }
        p.lastEventAt = o.optLong("lastEventAt", 0);
        p.lastUserAt = o.optLong("lastUserAt", 0);
        p.quietMs = o.optLong("quietMs", 0);
        p.elapsedMs = o.optLong("elapsedMs", 0);
        return p;
    }

    public static HistoryResult fetchHistory(List<String> servers, String token, String source, String sessionId, int limit) {
        return fetchHistory(servers, token, source, sessionId, limit, -1);
    }

    public static HistoryResult fetchHistory(List<String> servers, String token, String source, String sessionId, int limit, long beforeSeq) {
        HistoryResult result = new HistoryResult();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            try {
                String q = "/api/mobile/history?source=" + URLEncoder.encode(source == null ? "dsh" : source, "UTF-8")
                        + "&sessionId=" + URLEncoder.encode(sessionId == null ? "" : sessionId, "UTF-8")
                        + "&limit=" + limit
                        + (beforeSeq > 0 ? "&before=" + beforeSeq : "");
                c = (HttpURLConnection) new URL(base + q).openConnection();
                c.setConnectTimeout(3000);
                c.setReadTimeout(12000);
                c.setRequestMethod("GET");
                c.setRequestProperty("Authorization", "Bearer " + token);
                int code = c.getResponseCode();
                if (code != 200) {
                    lastError = "HTTP " + code + " · " + base;
                    continue;
                }
                JSONObject obj = new JSONObject(readAll(c.getInputStream()));
                result.ok = obj.optBoolean("ok", false);
                result.code = obj.optString("code", "");
                result.error = obj.optString("error", "");
                result.title = obj.optString("title", "");
                result.workspace = obj.optString("workspace", "");
                result.hasMore = obj.optBoolean("hasMore", false);
                result.oldestSeq = obj.optLong("oldestSeq", 0);
                JSONArray arr = obj.optJSONArray("messages");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject o = arr.getJSONObject(i);
                        HistoryMessage m = parseHistoryMessage(o);
                        m.pending = false;
                        if (!m.text.isEmpty() && ("user".equals(m.role) || "assistant".equals(m.role))) result.messages.add(m);
                    }
                }
                JSONArray pendingArr = obj.optJSONArray("pending");
                if (pendingArr != null) {
                    for (int i = 0; i < pendingArr.length(); i++) {
                        JSONObject o = pendingArr.getJSONObject(i);
                        HistoryMessage m = parseHistoryMessage(o);
                        m.pending = true;
                        if (!m.text.isEmpty() && "user".equals(m.role)) result.pending.add(m);
                    }
                }
                JSONObject progressObj = obj.optJSONObject("progress");
                if (progressObj != null) result.progress = parseProgress(progressObj);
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

    private static HistoryMessage parseHistoryMessage(JSONObject o) {
        HistoryMessage m = new HistoryMessage();
        m.role = o.optString("role", "");
        m.text = o.optString("text", "");
        m.at = o.optLong("at", 0);
        m.seq = o.optLong("seq", 0);
        m.id = o.optString("id", "");
        m.msgId = o.optString("msgId", "");
        m.pending = o.optBoolean("pending", false);
        return m;
    }

    public static SendResult send(List<String> servers, String token, String source, String sessionId, String text) {
        SendResult result = new SendResult();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(base + "/api/mobile/send").openConnection();
                c.setConnectTimeout(4000);
                c.setReadTimeout(15000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Authorization", "Bearer " + token);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                JSONObject payload = new JSONObject();
                payload.put("source", source == null ? "dsh" : source);
                payload.put("sessionId", sessionId == null ? "" : sessionId);
                payload.put("text", text == null ? "" : text);
                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                c.setFixedLengthStreamingMode(bytes.length);
                try (java.io.OutputStream out = c.getOutputStream()) {
                    out.write(bytes);
                }
                int code = c.getResponseCode();
                InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
                String body = stream == null ? "" : readAll(stream);
                if (code >= 200 && code < 300) {
                    JSONObject obj = new JSONObject(body);
                    result.ok = obj.optBoolean("ok", false);
                    result.accepted = obj.optBoolean("accepted", false);
                    result.error = obj.optString("error", "");
                    result.code = obj.optString("code", "");
                    if (result.ok) return result;
                    lastError = result.error.isEmpty() ? "发送失败" : result.error;
                    continue;
                }
                // 4xx/409 is a real refusal from the target computer; do not
                // retry against a second address and risk duplicate delivery.
                if (code == 400 || code == 401 || code == 409) {
                    try {
                        JSONObject obj = new JSONObject(body);
                        result.error = obj.optString("error", "发送失败");
                        result.code = obj.optString("code", "");
                    } catch (Exception ignored) {
                        result.error = "发送失败（HTTP " + code + "）";
                    }
                    return result;
                }
                lastError = "HTTP " + code + " · " + base;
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
        // Keep the pre-Codex key shape for DSH so an app upgrade does not
        // re-notify every already-seen DSH completion once.
        return ("codex".equals(item.source) ? "codex|" : "") + item.sessionId + "|" + item.endedAt + "|" + item.reason;
    }

    public static String sourceLabel(String source) {
        return "codex".equals(source) ? "Codex" : "DSH";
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
