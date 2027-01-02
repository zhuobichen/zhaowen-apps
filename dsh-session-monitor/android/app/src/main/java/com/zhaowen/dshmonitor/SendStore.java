package com.zhaowen.dshmonitor;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * 持久化发送队列与最近发送结果：消息一按下就先落盘，真正的 HTTP 投递交给前台服务，
 * 这样用户点发送后立刻退出页面/划掉最近任务，消息也不会丢。
 */
public class SendStore {
    private static final String PREFS = "dshmonitor";
    private static final String PENDING_KEY = "pendingSendsV1";
    private static final String OUTCOME_KEY = "sendOutcomesV1";
    private static final int MAX_OUTCOMES = 60;

    public static class Pending {
        public String requestId = "";
        public String source = "dsh";
        public String sessionId = "";
        public String computerId = "";
        public String text = "";
        public long at;
        public String attachmentPath = "";
        public String attachmentName = "";
        public String attachmentMime = "";
        public String attachmentKind = "";
        public long attachmentBytes;
        public String attachmentsJson = "[]";
    }

    public static class Outcome {
        public String requestId = "";
        public String source = "dsh";
        public String sessionId = "";
        public String computerId = "";
        public String text = "";
        public String state = "";
        public String error = "";
        public String messageId = "";
        public long at;
        public String attachmentPath = "";
        public String attachmentName = "";
        public String attachmentMime = "";
        public String attachmentKind = "";
        public long attachmentBytes;
        public String attachmentsJson = "[]";
    }

    /** One attachment staged in the app's private outbox for a queued message. */
    public static class Attachment {
        public String path = "";
        public String name = "";
        public String mime = "";
        public String kind = "file";
        public long bytes;

        public JSONObject toJson() throws Exception {
            JSONObject o = new JSONObject();
            o.put("path", path == null ? "" : path);
            o.put("name", name == null ? "" : name);
            o.put("mime", mime == null ? "" : mime);
            o.put("kind", "image".equals(kind) ? "image" : "file");
            o.put("bytes", bytes);
            return o;
        }

        public static Attachment fromJson(JSONObject o) {
            Attachment a = new Attachment();
            if (o == null) return a;
            a.path = o.optString("path", "");
            a.name = o.optString("name", "");
            a.mime = o.optString("mime", "");
            a.kind = "image".equals(o.optString("kind", "file")) ? "image" : "file";
            a.bytes = o.optLong("bytes", 0);
            return a;
        }
    }

    public static String encodeAttachments(List<Attachment> list) {
        JSONArray arr = new JSONArray();
        if (list != null) {
            for (Attachment a : list) {
                if (a == null || a.path == null || a.path.isEmpty()) continue;
                try { arr.put(a.toJson()); } catch (Exception ignored) { }
            }
        }
        return arr.toString();
    }

    public static List<Attachment> decodeAttachments(String raw) {
        List<Attachment> out = new ArrayList<>();
        if (raw == null || raw.trim().isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Attachment a = Attachment.fromJson(o);
                if (a.path != null && !a.path.isEmpty()) out.add(a);
            }
        } catch (Exception ignored) { }
        return out;
    }

    /** New queue items carry attachmentsJson; older single-attachment items fall back to legacy fields. */
    public static List<Attachment> attachmentsOf(Pending p) {
        List<Attachment> out = decodeAttachments(p == null ? null : p.attachmentsJson);
        if (out.isEmpty() && p != null && p.attachmentPath != null && !p.attachmentPath.isEmpty()) {
            Attachment a = new Attachment();
            a.path = p.attachmentPath;
            a.name = p.attachmentName;
            a.mime = p.attachmentMime;
            a.kind = "image".equals(p.attachmentKind) ? "image" : "file";
            a.bytes = p.attachmentBytes;
            out.add(a);
        }
        return out;
    }

    public static List<Attachment> attachmentsOf(Outcome o) {
        List<Attachment> out = decodeAttachments(o == null ? null : o.attachmentsJson);
        if (out.isEmpty() && o != null && o.attachmentPath != null && !o.attachmentPath.isEmpty()) {
            Attachment a = new Attachment();
            a.path = o.attachmentPath;
            a.name = o.attachmentName;
            a.mime = o.attachmentMime;
            a.kind = "image".equals(o.attachmentKind) ? "image" : "file";
            a.bytes = o.attachmentBytes;
            out.add(a);
        }
        return out;
    }

    private static SharedPreferences sp(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static synchronized List<Pending> pending(Context ctx) {
        List<Pending> out = new ArrayList<>();
        String raw = sp(ctx).getString(PENDING_KEY, "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Pending p = new Pending();
                p.requestId = o.optString("requestId", "");
                p.source = o.optString("source", "dsh");
                p.sessionId = o.optString("sessionId", "");
                p.computerId = o.optString("computerId", "");
                p.text = o.optString("text", "");
                p.at = o.optLong("at", 0);
                p.attachmentPath = o.optString("attachmentPath", "");
                p.attachmentName = o.optString("attachmentName", "");
                p.attachmentMime = o.optString("attachmentMime", "");
                p.attachmentKind = o.optString("attachmentKind", "");
                p.attachmentBytes = o.optLong("attachmentBytes", 0);
                p.attachmentsJson = o.optString("attachmentsJson", "[]");
                if (!p.requestId.isEmpty()) out.add(p);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private static synchronized void savePending(Context ctx, List<Pending> list) {
        JSONArray arr = new JSONArray();
        for (Pending p : list) {
            try {
                JSONObject o = new JSONObject();
                o.put("requestId", p.requestId);
                o.put("source", p.source);
                o.put("sessionId", p.sessionId);
                o.put("computerId", p.computerId == null ? "" : p.computerId);
                o.put("text", p.text);
                o.put("at", p.at);
                o.put("attachmentPath", p.attachmentPath);
                o.put("attachmentName", p.attachmentName);
                o.put("attachmentMime", p.attachmentMime);
                o.put("attachmentKind", p.attachmentKind);
                o.put("attachmentBytes", p.attachmentBytes);
                o.put("attachmentsJson", p.attachmentsJson == null ? "[]" : p.attachmentsJson);
                arr.put(o);
            } catch (Exception ignored) { }
        }
        sp(ctx).edit().putString(PENDING_KEY, arr.toString()).commit();
    }

    public static synchronized void enqueue(Context ctx, Pending item) {
        List<Pending> list = pending(ctx);
        List<Pending> next = new ArrayList<>();
        for (Pending p : list) if (!p.requestId.equals(item.requestId)) next.add(p);
        next.add(item);
        savePending(ctx, next);
    }

    public static synchronized void removePending(Context ctx, String requestId) {
        List<Pending> list = pending(ctx);
        List<Pending> next = new ArrayList<>();
        for (Pending p : list) if (!p.requestId.equals(requestId)) next.add(p);
        savePending(ctx, next);
    }

    public static synchronized List<Outcome> outcomes(Context ctx) {
        List<Outcome> out = new ArrayList<>();
        String raw = sp(ctx).getString(OUTCOME_KEY, "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Outcome x = new Outcome();
                x.requestId = o.optString("requestId", "");
                x.source = o.optString("source", "dsh");
                x.sessionId = o.optString("sessionId", "");
                x.computerId = o.optString("computerId", "");
                x.text = o.optString("text", "");
                x.state = o.optString("state", "failed");
                x.error = o.optString("error", "");
                x.messageId = o.optString("messageId", "");
                x.at = o.optLong("at", 0);
                x.attachmentPath = o.optString("attachmentPath", "");
                x.attachmentName = o.optString("attachmentName", "");
                x.attachmentMime = o.optString("attachmentMime", "");
                x.attachmentKind = o.optString("attachmentKind", "");
                x.attachmentBytes = o.optLong("attachmentBytes", 0);
                x.attachmentsJson = o.optString("attachmentsJson", "[]");
                if (!x.requestId.isEmpty()) out.add(x);
            }
        } catch (Exception ignored) { }
        return out;
    }

    public static synchronized void putOutcome(Context ctx, Outcome item) {
        List<Outcome> list = outcomes(ctx);
        List<Outcome> next = new ArrayList<>();
        for (Outcome o : list) if (!o.requestId.equals(item.requestId)) next.add(o);
        next.add(item);
        while (next.size() > MAX_OUTCOMES) next.remove(0);
        JSONArray arr = new JSONArray();
        for (Outcome o : next) {
            try {
                JSONObject j = new JSONObject();
                j.put("requestId", o.requestId);
                j.put("source", o.source);
                j.put("sessionId", o.sessionId);
                j.put("computerId", o.computerId == null ? "" : o.computerId);
                j.put("text", o.text);
                j.put("state", o.state);
                j.put("error", o.error);
                j.put("messageId", o.messageId);
                j.put("at", o.at);
                j.put("attachmentPath", o.attachmentPath);
                j.put("attachmentName", o.attachmentName);
                j.put("attachmentMime", o.attachmentMime);
                j.put("attachmentKind", o.attachmentKind);
                j.put("attachmentBytes", o.attachmentBytes);
                j.put("attachmentsJson", o.attachmentsJson == null ? "[]" : o.attachmentsJson);
                arr.put(j);
            } catch (Exception ignored) { }
        }
        sp(ctx).edit().putString(OUTCOME_KEY, arr.toString()).commit();
    }

    public static synchronized void removeOutcome(Context ctx, String requestId) {
        List<Outcome> list = outcomes(ctx);
        List<Outcome> next = new ArrayList<>();
        for (Outcome o : list) if (!o.requestId.equals(requestId)) next.add(o);
        JSONArray arr = new JSONArray();
        for (Outcome o : next) {
            try {
                JSONObject j = new JSONObject();
                j.put("requestId", o.requestId);
                j.put("source", o.source);
                j.put("sessionId", o.sessionId);
                j.put("computerId", o.computerId == null ? "" : o.computerId);
                j.put("text", o.text);
                j.put("state", o.state);
                j.put("error", o.error);
                j.put("messageId", o.messageId);
                j.put("at", o.at);
                j.put("attachmentPath", o.attachmentPath);
                j.put("attachmentName", o.attachmentName);
                j.put("attachmentMime", o.attachmentMime);
                j.put("attachmentKind", o.attachmentKind);
                j.put("attachmentBytes", o.attachmentBytes);
                j.put("attachmentsJson", o.attachmentsJson == null ? "[]" : o.attachmentsJson);
                arr.put(j);
            } catch (Exception ignored) { }
        }
        sp(ctx).edit().putString(OUTCOME_KEY, arr.toString()).commit();
    }
}
