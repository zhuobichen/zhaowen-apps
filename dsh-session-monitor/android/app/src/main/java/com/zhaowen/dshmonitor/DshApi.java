package com.zhaowen.dshmonitor;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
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
        public String workspaceId = "";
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
        public long scanLastSuccessAt = 0;
        public boolean scanOk = true;
        public String scanError = "";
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
        public String rpcId = "";
        public boolean pending = false;
        public String localRequestId = "";
        public String localState = "";
        public String localError = "";
        public final List<SendStore.Attachment> localAttachments = new ArrayList<>();
        public final List<FileRef> files = new ArrayList<>();
        public final List<ImageRef> images = new ArrayList<>();
    }

    public static class FileRef {
        public String attachmentId = "";
        public String name = "";
        public long bytes;
    }

    public static class ImageRef {
        public String attachmentId = "";
        public String name = "";
        public long bytes;
        public int width;
        public int height;
        public String mediaType = "";
    }

    public static class ModelEffort {
        public String id = "";
        public String name = "";
    }

    public static class ModelChoice {
        public String providerId = "";
        public String providerName = "";
        public String modelId = "";
        public String modelName = "";
        public String defaultEffort = "";
        public final List<ModelEffort> efforts = new ArrayList<>();
    }

    public static class ModelGroup {
        public String id = "";
        public String name = "";
        public final List<ModelChoice> models = new ArrayList<>();
    }

    public static class ModelSelection {
        public String provider = "";
        public String model = "";
        public String reasoningEffort = "";
    }

    public static class ModelsResult {
        public boolean ok;
        public boolean bridgeAvailable;
        public String error = "";
        public String code = "";
        public ModelSelection current;
        public final List<ModelGroup> groups = new ArrayList<>();
        public final List<String> failures = new ArrayList<>();
    }

    public static class SelectModelResult {
        public boolean ok;
        public String error = "";
        public String code = "";
        public ModelSelection selected;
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
        public boolean truncated;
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
        public String state = "";
        public String requestId = "";
        public String messageId = "";
        public String via = "";
    }

    public static class FileInfo {
        public boolean ok;
        public boolean allowed;
        public String code = "";
        public String error = "";
        public String name = "";
        public String check = "";
        public String kind = "";
        public long bytes;
    }

    public static class BalanceResult {
        public boolean ok;
        public boolean available;
        public String kind = "";
        public String amount = "";
        public double total;
        public long atMs;
        public String note = "";
        public String line = "";
        public String error = "";
        public String code = "";
    }

    /** 读取电脑端 DSH 余额插件落盘的当前读数；不直接访问 DeepSeek 余额 API。 */
    public static BalanceResult fetchBalance(String base, String token) {
        BalanceResult result = new BalanceResult();
        if (base == null || base.isEmpty()) {
            result.error = "未配置电脑地址";
            result.code = "NO_SERVER";
            return result;
        }
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/api/mobile/balance").openConnection();
            c.setConnectTimeout(3500);
            c.setReadTimeout(8000);
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", "Bearer " + token);
            int code = c.getResponseCode();
            InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = null;
            try {
                obj = new JSONObject(body);
            } catch (Exception ignored) { }
            if (obj != null) {
                result.ok = code == 200 && obj.optBoolean("ok", false);
                result.available = obj.optBoolean("available", false);
                result.kind = obj.optString("kind", "");
                result.amount = obj.optString("amount", "");
                result.total = obj.optDouble("total", 0);
                result.atMs = obj.optLong("atMs", 0);
                result.note = obj.optString("note", "");
                result.line = obj.optString("line", "");
                result.code = obj.optString("code", "");
                result.error = obj.optString("error", "");
                if (!result.ok && result.error.isEmpty()) result.error = "HTTP " + code;
                return result;
            }
            result.error = "HTTP " + code;
            result.code = "HTTP_" + code;
            return result;
        } catch (Exception e) {
            result.ok = false;
            result.error = e.getMessage() == null || e.getMessage().isEmpty() ? e.getClass().getSimpleName() : e.getMessage();
            result.code = "BALANCE_UNREACHABLE";
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    public static class PairInfo {
        public boolean ok;
        public String error = "";
        public String code = "";
        public String serverName = "";
        public String version = "";
    }

    public static class PairResult {
        public boolean ok;
        public String error = "";
        public String code = "";
        public String serverName = "";
        public String deviceId = "";
        public String deviceToken = "";
        public String role = "";
    }

    public static class EventItem {
        public long id;
        public String source = "dsh";
        public String sessionId = "";
        public String title = "";
        public String workspace = "";
        public long endedAt;
        public boolean hasDuration;
        public long durationMs;
        public String reason = "completed";
    }

    public static class EventsResult {
        public boolean ok;
        public boolean baseline;
        public long latestId;
        public String error = "";
        public final List<EventItem> items = new ArrayList<>();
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
                if (code == 401) {
                    lastError = "未配对或凭据已失效（HTTP 401），请重新配对";
                    continue;
                }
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
        JSONObject scan = obj.optJSONObject("scan");
        if (scan != null) {
            snap.scanLastSuccessAt = scan.optLong("lastSuccessAt", 0);
            snap.scanOk = scan.optBoolean("ok", true);
            snap.scanError = scan.optString("error", "");
        }
        JSONArray run = obj.optJSONArray("running");
        if (run != null) {
            for (int i = 0; i < run.length(); i++) {
                JSONObject o = run.getJSONObject(i);
                Item it = new Item();
                it.source = o.optString("source", "dsh");
                it.sessionId = o.optString("sessionId", "");
                it.title = o.optString("title", "未命名会话");
                it.workspace = o.optString("workspace", "");
                it.workspaceId = o.optString("workspaceId", "");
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
        it.workspaceId = o.optString("workspaceId", "");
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
                result.truncated = obj.optBoolean("truncated", false);
                result.oldestSeq = obj.optLong("oldestSeq", 0);
                JSONArray arr = obj.optJSONArray("messages");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject o = arr.getJSONObject(i);
                        HistoryMessage m = parseHistoryMessage(o);
                        m.pending = false;
                        if ((!m.text.isEmpty() || !m.files.isEmpty() || !m.images.isEmpty()) && ("user".equals(m.role) || "assistant".equals(m.role))) result.messages.add(m);
                    }
                }
                JSONArray pendingArr = obj.optJSONArray("pending");
                if (pendingArr != null) {
                    for (int i = 0; i < pendingArr.length(); i++) {
                        JSONObject o = pendingArr.getJSONObject(i);
                        HistoryMessage m = parseHistoryMessage(o);
                        m.pending = true;
                        if ((!m.text.isEmpty() || !m.files.isEmpty() || !m.images.isEmpty()) && "user".equals(m.role)) result.pending.add(m);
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
        m.rpcId = o.optString("rpcId", "");
        m.pending = o.optBoolean("pending", false);
        JSONArray files = o.optJSONArray("files");
        if (files != null) {
            for (int i = 0; i < files.length(); i++) {
                JSONObject f = files.optJSONObject(i);
                if (f == null) continue;
                FileRef ref = new FileRef();
                ref.attachmentId = f.optString("attachmentId", "");
                ref.name = f.optString("name", "");
                ref.bytes = f.optLong("bytes", 0);
                if (!ref.attachmentId.isEmpty()) m.files.add(ref);
            }
        }
        JSONArray images = o.optJSONArray("images");
        if (images != null) {
            for (int i = 0; i < images.length(); i++) {
                JSONObject f = images.optJSONObject(i);
                if (f == null) continue;
                ImageRef ref = new ImageRef();
                ref.attachmentId = f.optString("attachmentId", "");
                ref.name = f.optString("name", "");
                ref.bytes = f.optLong("bytes", 0);
                ref.width = f.optInt("width", 0);
                ref.height = f.optInt("height", 0);
                ref.mediaType = f.optString("mediaType", "");
                if (!ref.attachmentId.isEmpty()) m.images.add(ref);
            }
        }
        return m;
    }

    /** 发送消息：只对配对的那一个地址尝试一次；结果不明时绝不自动换地址重发。 */
    public static SendResult send(String base, String token, String source, String sessionId, String text, String clientRequestId) {
        SendResult result = new SendResult();
        result.requestId = clientRequestId == null ? "" : clientRequestId;
        if (base == null || base.isEmpty()) {
            result.error = "未配置电脑地址";
            result.code = "NO_SERVER";
            result.state = "failed";
            return result;
        }
        HttpURLConnection c = null;
        boolean requestMaybeSent = false;
        try {
            JSONObject payload = new JSONObject();
            payload.put("source", source == null ? "dsh" : source);
            payload.put("sessionId", sessionId == null ? "" : sessionId);
            payload.put("text", text == null ? "" : text);
            payload.put("clientRequestId", clientRequestId == null ? "" : clientRequestId);
            byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            c = (HttpURLConnection) new URL(base + "/api/mobile/send").openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(45000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setFixedLengthStreamingMode(bytes.length);
            try (java.io.OutputStream out = c.getOutputStream()) {
                out.write(bytes);
            }
            requestMaybeSent = true;
            int code = c.getResponseCode();
            InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = null;
            try {
                obj = new JSONObject(body);
            } catch (Exception ignored) { }
            if (obj != null) {
                result.ok = obj.optBoolean("ok", false);
                result.accepted = obj.optBoolean("accepted", false);
                result.error = obj.optString("error", "");
                result.code = obj.optString("code", "");
                result.state = obj.optString("state", "");
                result.messageId = obj.optString("messageId", "");
                result.via = obj.optString("via", "");
                String rid = obj.optString("requestId", "");
                if (!rid.isEmpty()) result.requestId = rid;
                if (result.ok) return result;
                if (result.state.isEmpty()) result.state = "failed";
                return result;
            }
            // 非 JSON 应答：HTTP 4xx 视为明确拒绝；5xx 或 2xx 无回执视为结果未知
            result.ok = false;
            if (code >= 400 && code < 500) {
                result.error = "发送失败（HTTP " + code + "）";
                result.code = "HTTP_" + code;
                result.state = "failed";
            } else {
                result.error = "电脑端返回异常（HTTP " + code + "），投递结果未知（未自动重发）";
                result.code = "UNKNOWN_DELIVERY";
                result.state = "unknown";
            }
            return result;
        } catch (Exception e) {
            String msg = e.getMessage();
            result.ok = false;
            String detail = msg == null || msg.isEmpty() ? e.getClass().getSimpleName() : msg;
            if (requestMaybeSent) {
                result.error = "连接中断（" + detail + "），投递结果未知（未自动重发）";
                result.code = "UNKNOWN_DELIVERY";
                result.state = "unknown";
            } else {
                result.error = "连接不上电脑（" + detail + "），消息未发送";
                result.code = "SEND_UNREACHABLE";
                result.state = "failed";
            }
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /**
     * 上传多个本地文件/图片并合并成同一条消息发送到当前 DSH 会话。
     * 请求体 = "DSM2"(4) + 元数据长度(4, 大端) + 元数据 JSON + 按顺序拼接的文件字节；
     * 以固定长度流式发送，不把大文件整体读进内存，也不把长文字放进 URL。
     */
    public static SendResult sendAttachments(String base, String token, String source, String sessionId, String text,
                                             List<SendStore.Attachment> attachments, String clientRequestId) {
        SendResult result = new SendResult();
        result.requestId = clientRequestId == null ? "" : clientRequestId;
        if (base == null || base.isEmpty()) {
            result.error = "未配置电脑地址";
            result.code = "NO_SERVER";
            result.state = "failed";
            return result;
        }
        if (attachments == null || attachments.isEmpty()) {
            result.error = "没有可发送的附件";
            result.code = "ATTACHMENT_MISSING";
            result.state = "failed";
            return result;
        }
        List<File> files = new ArrayList<>();
        for (SendStore.Attachment a : attachments) {
            File file = new File(a == null || a.path == null ? "" : a.path);
            if (!file.isFile() || file.length() <= 0) {
                result.error = "附件文件不存在或为空" + (a != null && a.name != null && !a.name.isEmpty() ? "：" + a.name : "");
                result.code = "ATTACHMENT_MISSING";
                result.state = "failed";
                return result;
            }
            files.add(file);
        }
        HttpURLConnection c = null;
        boolean requestMaybeSent = false;
        try {
            JSONArray fileArr = new JSONArray();
            long totalFileBytes = 0;
            for (int i = 0; i < attachments.size(); i++) {
                SendStore.Attachment a = attachments.get(i);
                File file = files.get(i);
                JSONObject f = new JSONObject();
                f.put("kind", "image".equals(a.kind) ? "image" : "file");
                f.put("name", a.name == null ? "" : a.name);
                f.put("mediaType", a.mime == null ? "" : a.mime);
                f.put("bytes", file.length());
                fileArr.put(f);
                totalFileBytes += file.length();
            }
            if (totalFileBytes > 100L * 1024 * 1024) {
                result.error = "附件总大小超过 100 MB";
                result.code = "UPLOAD_TOO_LARGE";
                result.state = "failed";
                return result;
            }
            JSONObject meta = new JSONObject();
            meta.put("source", source == null ? "dsh" : source);
            meta.put("sessionId", sessionId == null ? "" : sessionId);
            meta.put("text", text == null ? "" : text);
            meta.put("clientRequestId", clientRequestId == null ? "" : clientRequestId);
            meta.put("files", fileArr);
            byte[] metaBytes = meta.toString().getBytes(StandardCharsets.UTF_8);
            byte[] prefix = new byte[8 + metaBytes.length];
            prefix[0] = 'D'; prefix[1] = 'S'; prefix[2] = 'M'; prefix[3] = '2';
            prefix[4] = (byte) ((metaBytes.length >>> 24) & 0xff);
            prefix[5] = (byte) ((metaBytes.length >>> 16) & 0xff);
            prefix[6] = (byte) ((metaBytes.length >>> 8) & 0xff);
            prefix[7] = (byte) (metaBytes.length & 0xff);
            System.arraycopy(metaBytes, 0, prefix, 8, metaBytes.length);
            long total = (long) prefix.length + totalFileBytes;
            c = (HttpURLConnection) new URL(base + "/api/mobile/send-attachments").openConnection();
            c.setConnectTimeout(5000);
            c.setReadTimeout(300000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("Content-Type", "application/octet-stream");
            c.setFixedLengthStreamingMode(total);
            try (OutputStream out = c.getOutputStream()) {
                requestMaybeSent = true;
                out.write(prefix);
                byte[] buf = new byte[64 * 1024];
                for (int i = 0; i < files.size(); i++) {
                    try (FileInputStream in = new FileInputStream(files.get(i))) {
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    }
                }
                out.flush();
            }
            int code = c.getResponseCode();
            InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = null;
            try {
                obj = new JSONObject(body);
            } catch (Exception ignored) { }
            if (obj != null) {
                result.ok = obj.optBoolean("ok", false);
                result.accepted = obj.optBoolean("accepted", false);
                result.error = obj.optString("error", "");
                result.code = obj.optString("code", "");
                result.state = obj.optString("state", "");
                result.messageId = obj.optString("messageId", "");
                result.via = obj.optString("via", "");
                String rid = obj.optString("requestId", "");
                if (!rid.isEmpty()) result.requestId = rid;
                if (result.ok) return result;
                if (result.state.isEmpty()) result.state = "failed";
                return result;
            }
            result.ok = false;
            if (code >= 400 && code < 500) {
                result.error = "上传发送失败（HTTP " + code + "）";
                result.code = "HTTP_" + code;
                result.state = "failed";
            } else {
                result.error = "电脑端返回异常（HTTP " + code + "），投递结果未知（未自动重发）";
                result.code = "UNKNOWN_DELIVERY";
                result.state = "unknown";
            }
            return result;
        } catch (Exception e) {
            String msg = e.getMessage();
            result.ok = false;
            String detail = msg == null || msg.isEmpty() ? e.getClass().getSimpleName() : msg;
            if (requestMaybeSent) {
                result.error = "上传中断（" + detail + "），投递结果未知（未自动重发）";
                result.code = "UNKNOWN_DELIVERY";
                result.state = "unknown";
            } else {
                result.error = "连接不上电脑（" + detail + "），附件未发送";
                result.code = "SEND_UNREACHABLE";
                result.state = "failed";
            }
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Backward-compatible single-attachment wrapper. */
    public static SendResult sendAttachment(String base, String token, String source, String sessionId, String text,
                                            String filePath, String name, String mediaType, String kind, String clientRequestId) {
        List<SendStore.Attachment> list = new ArrayList<>();
        SendStore.Attachment a = new SendStore.Attachment();
        a.path = filePath == null ? "" : filePath;
        a.name = name == null ? "" : name;
        a.mime = mediaType == null ? "" : mediaType;
        a.kind = "image".equals(kind) ? "image" : "file";
        list.add(a);
        return sendAttachments(base, token, source, sessionId, text, list, clientRequestId);
    }

    /** 下载前向电脑端确认：文件大小、名称，以及是否通过本会话白名单校验。 */
    public static FileInfo fetchFileInfo(List<String> servers, String token, String source, String sessionId,
                                         String attachmentId, String path) {
        FileInfo result = new FileInfo();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            result.code = "NO_SERVER";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            boolean gotResponse = false;
            try {
                String q = "/api/mobile/file-info?source=" + URLEncoder.encode(source == null ? "dsh" : source, "UTF-8")
                        + "&sessionId=" + URLEncoder.encode(sessionId == null ? "" : sessionId, "UTF-8");
                if (attachmentId != null && !attachmentId.isEmpty()) {
                    q += "&attachmentId=" + URLEncoder.encode(attachmentId, "UTF-8");
                } else {
                    q += "&path=" + URLEncoder.encode(path == null ? "" : path, "UTF-8");
                }
                c = (HttpURLConnection) new URL(base + q).openConnection();
                c.setConnectTimeout(3500);
                c.setReadTimeout(8000);
                c.setRequestMethod("GET");
                c.setRequestProperty("Authorization", "Bearer " + token);
                int code = c.getResponseCode();
                InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
                String body = stream == null ? "" : readAll(stream);
                gotResponse = true;
                if (code == 401) {
                    lastError = "未配对或凭据已失效（HTTP 401）";
                    continue;
                }
                JSONObject obj = null;
                try {
                    obj = new JSONObject(body);
                } catch (Exception ignored) { }
                if (obj == null) {
                    lastError = "HTTP " + code + " · " + base;
                    continue;
                }
                result.ok = code == 200 && obj.optBoolean("ok", false);
                result.allowed = obj.optBoolean("allowed", false);
                result.code = obj.optString("code", "");
                result.error = obj.optString("error", "");
                result.name = obj.optString("name", "");
                result.check = obj.optString("check", "");
                result.kind = obj.optString("kind", "");
                result.bytes = obj.optLong("bytes", 0);
                if (result.ok && result.allowed) return result;
                if (result.ok && !result.allowed) return result;
                lastError = result.error.isEmpty() ? ("HTTP " + code + " · " + base) : result.error;
                if (gotResponse && code >= 400 && code < 500) return result;
            } catch (Exception e) {
                String msg = e.getMessage();
                lastError = msg == null || msg.isEmpty() ? e.getClass().getSimpleName() : msg;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        result.ok = false;
        result.allowed = false;
        result.error = lastError;
        return result;
    }

    /** 读取回执状态（按客户端请求编号幂等查询）。 */
    public static SendResult sendStatus(String base, String token, String source, String sessionId, String requestId) {
        SendResult result = new SendResult();
        result.requestId = requestId == null ? "" : requestId;
        HttpURLConnection c = null;
        try {
            String q = "/api/mobile/send-status?source=" + URLEncoder.encode(source == null ? "dsh" : source, "UTF-8")
                    + "&sessionId=" + URLEncoder.encode(sessionId == null ? "" : sessionId, "UTF-8")
                    + "&requestId=" + URLEncoder.encode(requestId == null ? "" : requestId, "UTF-8");
            c = (HttpURLConnection) new URL(base + q).openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(6000);
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", "Bearer " + token);
            int code = c.getResponseCode();
            InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = new JSONObject(body);
            result.ok = code == 200 && obj.optBoolean("ok", false);
            result.state = obj.optString("state", "");
            result.error = obj.optString("error", "");
            result.code = obj.optString("code", "");
            result.messageId = obj.optString("messageId", "");
            result.accepted = "queued".equals(result.state) || "accepted".equals(result.state) || "delivered".equals(result.state);
            return result;
        } catch (Exception e) {
            result.ok = false;
            result.error = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            result.code = "STATUS_UNREACHABLE";
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    public static String normalizeBase(String base) {
        String s = base == null ? "" : base.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        if (!s.isEmpty() && !s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
        return s;
    }

    /** 配对第一步：用一次性配对码确认电脑身份（不发送设备信息）。 */
    public static PairInfo pairInfo(String base, String code) {
        PairInfo result = new PairInfo();
        String b = normalizeBase(base);
        if (b.isEmpty()) {
            result.error = "请填写电脑地址";
            return result;
        }
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(b + "/api/pair/info?code=" + URLEncoder.encode(code == null ? "" : code.trim(), "UTF-8")).openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(8000);
            c.setRequestMethod("GET");
            int status = c.getResponseCode();
            InputStream stream = status >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = new JSONObject(body);
            result.ok = status == 200 && obj.optBoolean("ok", false);
            result.error = obj.optString("error", "");
            result.code = obj.optString("code", "");
            result.serverName = obj.optString("serverName", "");
            result.version = obj.optString("version", "");
            if (!result.ok && result.error.isEmpty()) result.error = "配对码无效（HTTP " + status + "）";
            return result;
        } catch (Exception e) {
            result.ok = false;
            result.error = "连不上电脑：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** 配对第二步：换取本设备独立凭据（服务端默认只授予「监视」）。 */
    public static PairResult pair(String base, String code, String name, String platform) {
        PairResult result = new PairResult();
        String b = normalizeBase(base);
        if (b.isEmpty()) {
            result.error = "请填写电脑地址";
            return result;
        }
        HttpURLConnection c = null;
        try {
            JSONObject payload = new JSONObject();
            payload.put("code", code == null ? "" : code.trim());
            payload.put("name", name == null ? "Android" : name);
            payload.put("platform", platform == null ? "Android" : platform);
            byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            c = (HttpURLConnection) new URL(b + "/api/pair").openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(10000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setFixedLengthStreamingMode(bytes.length);
            try (java.io.OutputStream out = c.getOutputStream()) {
                out.write(bytes);
            }
            int status = c.getResponseCode();
            InputStream stream = status >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            JSONObject obj = new JSONObject(body);
            result.ok = status == 200 && obj.optBoolean("ok", false);
            result.error = obj.optString("error", "");
            result.code = obj.optString("code", "");
            result.serverName = obj.optString("serverName", "");
            result.deviceId = obj.optString("deviceId", "");
            result.deviceToken = obj.optString("deviceToken", "");
            result.role = obj.optString("role", "watch");
            if (result.ok && result.deviceToken.isEmpty()) {
                result.ok = false;
                result.error = "电脑端没有返回设备凭据";
            }
            if (!result.ok && result.error.isEmpty()) result.error = "配对失败（HTTP " + status + "）";
            return result;
        } catch (Exception e) {
            result.ok = false;
            result.error = "配对失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** 会话结束事件游标：since < 0 只取基线（首次配对不补发历史）。 */
    public static EventsResult fetchEvents(String base, String token, long since) {
        EventsResult result = new EventsResult();
        if (base == null || base.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        HttpURLConnection c = null;
        try {
            String q = since < 0 ? "/api/mobile/events?since=baseline" : "/api/mobile/events?since=" + since;
            c = (HttpURLConnection) new URL(base + q).openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(6000);
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", "Bearer " + token);
            int status = c.getResponseCode();
            if (status != 200) {
                result.error = "HTTP " + status;
                return result;
            }
            JSONObject obj = new JSONObject(readAll(c.getInputStream()));
            result.ok = obj.optBoolean("ok", false);
            result.baseline = obj.optBoolean("baseline", false);
            result.latestId = obj.optLong("latestId", 0);
            result.error = obj.optString("error", "");
            JSONArray arr = obj.optJSONArray("items");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    EventItem it = new EventItem();
                    it.id = o.optLong("id", 0);
                    it.source = o.optString("source", "dsh");
                    it.sessionId = o.optString("sessionId", "");
                    it.title = o.optString("title", "未命名会话");
                    it.workspace = o.optString("workspace", "");
                    it.endedAt = o.optLong("endedAt", 0);
                    if (o.has("durationMs") && !o.isNull("durationMs")) {
                        it.hasDuration = true;
                        it.durationMs = o.optLong("durationMs", 0);
                    }
                    it.reason = o.optString("reason", "completed");
                    result.items.add(it);
                }
            }
            return result;
        } catch (Exception e) {
            result.error = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            return result;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static String readAll(InputStream in) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    public static String fileDownloadUrl(String base, String source, String sessionId, String attachmentId, String path) throws Exception {
        String q = "/api/mobile/file?source=" + URLEncoder.encode(source == null ? "dsh" : source, "UTF-8")
                + "&sessionId=" + URLEncoder.encode(sessionId == null ? "" : sessionId, "UTF-8");
        if (attachmentId != null && !attachmentId.isEmpty()) {
            q += "&attachmentId=" + URLEncoder.encode(attachmentId, "UTF-8");
        } else {
            q += "&path=" + URLEncoder.encode(path == null ? "" : path, "UTF-8");
        }
        return base + q;
    }

    private static ModelSelection parseSelection(JSONObject o) {
        if (o == null) return null;
        ModelSelection s = new ModelSelection();
        s.provider = o.optString("provider", "");
        s.model = o.optString("model", "");
        s.reasoningEffort = o.optString("reasoningEffort", "");
        return (s.provider.isEmpty() || s.model.isEmpty()) ? null : s;
    }

    public static ModelsResult fetchModels(List<String> servers, String token, String source, String sessionId) {
        ModelsResult result = new ModelsResult();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            try {
                String q = "/api/mobile/models?source=" + URLEncoder.encode(source == null ? "dsh" : source, "UTF-8")
                        + "&sessionId=" + URLEncoder.encode(sessionId == null ? "" : sessionId, "UTF-8");
                c = (HttpURLConnection) new URL(base + q).openConnection();
                c.setConnectTimeout(3000);
                c.setReadTimeout(20000);
                c.setRequestMethod("GET");
                c.setRequestProperty("Authorization", "Bearer " + token);
                int code = c.getResponseCode();
                if (code != 200) {
                    lastError = "HTTP " + code + " · " + base;
                    continue;
                }
                JSONObject obj = new JSONObject(readAll(c.getInputStream()));
                result.ok = obj.optBoolean("ok", false);
                result.bridgeAvailable = obj.optBoolean("bridgeAvailable", false);
                result.error = obj.optString("error", "");
                result.code = obj.optString("code", "");
                result.current = parseSelection(obj.optJSONObject("current"));
                JSONArray groups = obj.optJSONArray("groups");
                if (groups != null) {
                    for (int i = 0; i < groups.length(); i++) {
                        JSONObject g = groups.optJSONObject(i);
                        if (g == null) continue;
                        ModelGroup group = new ModelGroup();
                        group.id = g.optString("id", "");
                        group.name = g.optString("name", group.id);
                        JSONArray models = g.optJSONArray("models");
                        if (models != null) {
                            for (int j = 0; j < models.length(); j++) {
                                JSONObject m = models.optJSONObject(j);
                                if (m == null) continue;
                                ModelChoice choice = new ModelChoice();
                                choice.providerId = group.id;
                                choice.providerName = group.name;
                                choice.modelId = m.optString("id", "");
                                choice.modelName = m.optString("name", choice.modelId);
                                JSONObject reasoning = m.optJSONObject("reasoning");
                                if (reasoning != null) {
                                    choice.defaultEffort = reasoning.optString("defaultEffort", "");
                                    JSONArray efforts = reasoning.optJSONArray("efforts");
                                    if (efforts != null) {
                                        for (int k = 0; k < efforts.length(); k++) {
                                            JSONObject e = efforts.optJSONObject(k);
                                            if (e == null) continue;
                                            ModelEffort effort = new ModelEffort();
                                            effort.id = e.optString("id", "");
                                            effort.name = e.optString("name", effort.id);
                                            if (!effort.id.isEmpty()) choice.efforts.add(effort);
                                        }
                                    }
                                }
                                if (!choice.modelId.isEmpty()) group.models.add(choice);
                            }
                        }
                        if (!group.models.isEmpty()) result.groups.add(group);
                    }
                }
                JSONArray failures = obj.optJSONArray("failures");
                if (failures != null) {
                    for (int i = 0; i < failures.length(); i++) {
                        JSONObject f = failures.optJSONObject(i);
                        if (f != null) result.failures.add(f.optString("name", f.optString("id", "模型来源")) + "：" + f.optString("message", "不可用"));
                    }
                }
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

    public static SelectModelResult selectModel(List<String> servers, String token, String source, String sessionId,
                                                String provider, String model, String reasoningEffort) {
        SelectModelResult result = new SelectModelResult();
        if (servers == null || servers.isEmpty()) {
            result.error = "未配置电脑地址";
            return result;
        }
        String lastError = "连不上电脑";
        for (String base : servers) {
            HttpURLConnection c = null;
            try {
                JSONObject payload = new JSONObject();
                payload.put("source", source == null ? "dsh" : source);
                payload.put("sessionId", sessionId == null ? "" : sessionId);
                payload.put("provider", provider == null ? "" : provider);
                payload.put("model", model == null ? "" : model);
                payload.put("reasoningEffort", reasoningEffort == null ? "" : reasoningEffort);
                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                c = (HttpURLConnection) new URL(base + "/api/mobile/select-model").openConnection();
                c.setConnectTimeout(4000);
                c.setReadTimeout(20000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Authorization", "Bearer " + token);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                c.setFixedLengthStreamingMode(bytes.length);
                try (java.io.OutputStream out = c.getOutputStream()) {
                    out.write(bytes);
                }
                int code = c.getResponseCode();
                InputStream stream = code >= 400 ? c.getErrorStream() : c.getInputStream();
                String body = stream == null ? "" : readAll(stream);
                JSONObject obj = null;
                try { obj = new JSONObject(body); } catch (Exception ignored) { }
                if (obj != null) {
                    result.ok = code >= 200 && code < 300 && obj.optBoolean("ok", false);
                    result.error = obj.optString("error", "");
                    result.code = obj.optString("code", "");
                    result.selected = parseSelection(obj.optJSONObject("selected"));
                    if (result.ok || code < 500) return result;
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
