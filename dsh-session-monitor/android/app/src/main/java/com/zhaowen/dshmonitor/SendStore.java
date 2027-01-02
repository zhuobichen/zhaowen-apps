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
        public String text = "";
        public long at;
        public String attachmentPath = "";
        public String attachmentName = "";
        public String attachmentMime = "";
        public String attachmentKind = "";
        public long attachmentBytes;
    }

    public static class Outcome {
        public String requestId = "";
        public String source = "dsh";
        public String sessionId = "";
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
                p.text = o.optString("text", "");
                p.at = o.optLong("at", 0);
                p.attachmentPath = o.optString("attachmentPath", "");
                p.attachmentName = o.optString("attachmentName", "");
                p.attachmentMime = o.optString("attachmentMime", "");
                p.attachmentKind = o.optString("attachmentKind", "");
                p.attachmentBytes = o.optLong("attachmentBytes", 0);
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
                o.put("text", p.text);
                o.put("at", p.at);
                o.put("attachmentPath", p.attachmentPath);
                o.put("attachmentName", p.attachmentName);
                o.put("attachmentMime", p.attachmentMime);
                o.put("attachmentKind", p.attachmentKind);
                o.put("attachmentBytes", p.attachmentBytes);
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
                arr.put(j);
            } catch (Exception ignored) { }
        }
        sp(ctx).edit().putString(OUTCOME_KEY, arr.toString()).commit();
    }
}
