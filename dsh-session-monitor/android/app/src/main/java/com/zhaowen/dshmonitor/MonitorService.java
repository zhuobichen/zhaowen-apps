package com.zhaowen.dshmonitor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 前台服务：定时向电脑端拉取精简快照，发现新的 turn/end 就发本地通知。
 * 关掉页面/退到后台也能收到提醒，只要服务还活着。
 */
public class MonitorService extends Service {
    public static final String ACTION_STOP = "com.zhaowen.dshmonitor.action.STOP";
    private static final String CHANNEL_ONGOING = "monitor";
    private static final String CHANNEL_DONE = "completions";
    private static final int ONGOING_ID = 1;
    private static final long POLL_MS = 4000;

    private Prefs prefs;
    private HandlerThread thread;
    private Handler handler;
    private volatile boolean running;
    private NotificationManager nm;

    private final Runnable pollTask = new Runnable() {
        @Override public void run() {
            if (!running) return;
            try {
                doPoll();
            } catch (Throwable ignored) {
                /* 下一轮再试 */
            }
            if (running) handler.postDelayed(this, POLL_MS);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        prefs = new Prefs(this);
        nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        createChannels();
        thread = new HandlerThread("dsh-monitor");
        thread.start();
        handler = new Handler(thread.getLooper());
    }

    private void createChannels() {
        NotificationChannel ongoing = new NotificationChannel(CHANNEL_ONGOING, "后台监视", NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("保持与电脑的连接，发现会话完成");
        ongoing.setShowBadge(false);
        nm.createNotificationChannel(ongoing);
        NotificationChannel done = new NotificationChannel(CHANNEL_DONE, "会话完成提醒", NotificationManager.IMPORTANCE_HIGH);
        done.setDescription("DSH 会话完成 / 出错时的通知");
        done.enableVibration(true);
        nm.createNotificationChannel(done);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            prefs.setMonitorEnabled(false);
            running = false;
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!prefs.monitorEnabled()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            startForeground(ONGOING_ID, buildOngoing("正在连接电脑…"));
            handler.removeCallbacks(pollTask);
            handler.post(pollTask);
        }
        return START_STICKY;
    }

    private Notification buildOngoing(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ONGOING)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("DSH 会话监视")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(pi)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    private void doPoll() {
        List<String> servers = prefs.serverList();
        if (servers.isEmpty()) {
            prefs.setLastError("未配置电脑地址");
            updateOngoing("未配置电脑地址 · 点开设置");
            return;
        }
        DshApi.Result result = DshApi.fetch(servers, prefs.token());
        if (!result.ok) {
            prefs.setLastError(result.error);
            updateOngoing("连接不上电脑 · 重试中");
            return;
        }
        DshApi.Snapshot snap = result.snapshot;
        if (snap.loading) {
            prefs.setLastError("");
            prefs.setLastOkAt(System.currentTimeMillis());
            prefs.setActiveServer(snap.server);
            updateOngoing("正在读取电脑上的会话…");
            return;
        }
        long now = System.currentTimeMillis();
        prefs.setLastError("");
        prefs.setLastOkAt(now);
        prefs.setActiveServer(snap.server);
        prefs.setLastSnapshot(toJson(snap, now));
        checkCompletions(snap);
        updateOngoing("运行中 " + snap.running.size() + " · " + hostOf(snap.server));
    }

    private static String hostOf(String url) {
        if (url == null) return "";
        try {
            return new URL(url).getHost();
        } catch (Exception e) {
            return url;
        }
    }

    private String toJson(DshApi.Snapshot snap, long now) {
        try {
            JSONObject root = new JSONObject();
            root.put("updatedAt", snap.updatedAt);
            root.put("server", snap.server);
            root.put("fetchedAt", now);
            JSONArray run = new JSONArray();
            for (DshApi.Item it : snap.running) {
                JSONObject o = new JSONObject();
                o.put("source", it.source);
                o.put("sessionId", it.sessionId);
                o.put("title", it.title);
                o.put("workspace", it.workspace);
                o.put("runningSince", it.runningSince);
                o.put("lastActivityAt", it.lastActivityAt);
                o.put("quietMs", it.quietMs);
                run.put(o);
            }
            JSONArray done = new JSONArray();
            for (DshApi.Item it : snap.completed) {
                JSONObject o = new JSONObject();
                o.put("source", it.source);
                o.put("sessionId", it.sessionId);
                o.put("title", it.title);
                o.put("workspace", it.workspace);
                o.put("reason", it.reason);
                o.put("endedAt", it.endedAt);
                if (it.hasDuration) o.put("durationMs", it.durationMs);
                else o.put("durationMs", JSONObject.NULL);
                done.put(o);
            }
            JSONArray sessions = new JSONArray();
            for (DshApi.Item it : snap.sessions) {
                JSONObject o = new JSONObject();
                o.put("source", it.source);
                o.put("sessionId", it.sessionId);
                o.put("title", it.title);
                o.put("workspace", it.workspace);
                o.put("status", it.status);
                o.put("runningSince", it.runningSince);
                o.put("lastActivityAt", it.lastActivityAt);
                o.put("quietMs", it.quietMs);
                o.put("endedAt", it.endedAt);
                o.put("reason", it.reason == null ? "" : it.reason);
                o.put("durationMs", it.hasDuration ? it.durationMs : JSONObject.NULL);
                o.put("childrenCount", it.childrenCount);
                o.put("runningChildren", it.runningChildren);
                sessions.put(o);
            }
            JSONArray subs = new JSONArray();
            for (DshApi.Item it : snap.subagents) {
                JSONObject o = new JSONObject();
                o.put("source", it.source);
                o.put("sessionId", it.sessionId);
                o.put("parentId", it.parentId);
                o.put("title", it.title);
                o.put("workspace", it.workspace);
                o.put("running", it.running);
                o.put("runningSince", it.runningSince);
                o.put("lastActivityAt", it.lastActivityAt);
                o.put("quietMs", it.quietMs);
                subs.put(o);
            }
            root.put("running", run);
            root.put("completed", done);
            root.put("sessions", sessions);
            root.put("subagents", subs);
            return root.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private void checkCompletions(DshApi.Snapshot snap) {
        Set<String> seen = prefs.seen();
        if (!prefs.baselineReady()) {
            for (DshApi.Item it : snap.completed) seen.add(DshApi.completionKey(it));
            prefs.setSeen(seen);
            prefs.setBaselineReady(true);
            return;
        }
        boolean changed = false;
        for (DshApi.Item it : snap.completed) {
            String key = DshApi.completionKey(it);
            if (seen.contains(key)) continue;
            seen.add(key);
            changed = true;
            notifyCompleted(it);
        }
        if (changed) {
            if (seen.size() > 400) {
                Set<String> trimmed = new HashSet<>();
                for (DshApi.Item it : snap.completed) trimmed.add(DshApi.completionKey(it));
                seen = trimmed;
            }
            prefs.setSeen(seen);
        }
    }

    private void notifyCompleted(DshApi.Item it) {
        String sourceTag = "codex".equals(it.source) ? "[Codex] " : "";
        String title = sourceTag + DshApi.kindLabel(it.reason) + " · " + it.title;
        StringBuilder body = new StringBuilder();
        if (it.workspace != null && !it.workspace.isEmpty()) body.append(it.workspace);
        if (it.hasDuration) {
            if (body.length() > 0) body.append(" · ");
            body.append("用时 ").append(DshApi.formatDuration(it.durationMs));
        }
        if (body.length() == 0) body.append(it.title);
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_DONE)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build();
        try {
            nm.notify(DshApi.completionKey(it).hashCode(), n);
        } catch (SecurityException e) {
            /* 通知权限没开 */
        }
    }

    private void updateOngoing(String text) {
        try {
            nm.notify(ONGOING_ID, buildOngoing(text));
        } catch (SecurityException e) {
            /* ignore */
        }
    }

    @Override public void onDestroy() {
        running = false;
        if (handler != null) handler.removeCallbacks(pollTask);
        if (thread != null) thread.quitSafely();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
