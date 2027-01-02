package com.zhaowen.dshmonitor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.util.List;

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
        List<Prefs.Computer> computers = prefs.computers();
        if (computers.isEmpty()) {
            prefs.setLastError("未配置电脑地址");
            updateOngoing("未连接电脑 · 点开设置配对");
            return;
        }
        int online = 0;
        int runningTotal = 0;
        for (Prefs.Computer c : computers) {
            List<String> servers = prefs.serverList(c);
            if (servers.isEmpty()) {
                prefs.setComputerLastError(c.id, "未配置电脑地址");
                continue;
            }
            DshApi.Result result = DshApi.fetch(servers, c.deviceToken);
            if (!result.ok) {
                prefs.setComputerLastError(c.id, result.error);
                continue;
            }
            DshApi.Snapshot snap = result.snapshot;
            long now = System.currentTimeMillis();
            prefs.setComputerLastError(c.id, "");
            prefs.setComputerLastOkAt(c.id, now);
            prefs.setComputerActiveServer(c.id, snap.server);
            if (snap.loading) continue;
            prefs.setComputerLastSnapshot(c.id, toJson(snap, now));
            DshApi.BalanceResult bal = DshApi.fetchBalance(snap.server, c.deviceToken);
            if (bal.ok) prefs.setComputerBalanceJson(c.id, balanceToJson(bal));
            checkEvents(c, snap);
            online++;
            runningTotal += snap.running.size();
        }
        String activeName = prefs.serverName();
        updateOngoing(online + "/" + computers.size() + " 台电脑在线"
                + (runningTotal > 0 ? " · 运行中 " + runningTotal : "")
                + (activeName.isEmpty() ? "" : " · 当前 " + activeName));
    }

    private String balanceToJson(DshApi.BalanceResult b) {
        try {
            JSONObject o = new JSONObject();
            o.put("available", b.available);
            o.put("kind", b.kind == null ? "" : b.kind);
            o.put("amount", b.amount == null ? "" : b.amount);
            o.put("atMs", b.atMs);
            o.put("note", b.note == null ? "" : b.note);
            o.put("line", b.line == null ? "" : b.line);
            o.put("fetchedAt", System.currentTimeMillis());
            return o.toString();
        } catch (Exception e) {
            return "";
        }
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
            JSONObject scan = new JSONObject();
            scan.put("ok", snap.scanOk);
            scan.put("lastSuccessAt", snap.scanLastSuccessAt > 0 ? snap.scanLastSuccessAt : now);
            scan.put("error", snap.scanError == null ? "" : snap.scanError);
            root.put("scan", scan);
            JSONArray run = new JSONArray();
            for (DshApi.Item it : snap.running) {
                JSONObject o = new JSONObject();
                o.put("source", it.source);
                o.put("sessionId", it.sessionId);
                o.put("title", it.title);
                o.put("workspace", it.workspace);
                o.put("workspaceId", it.workspaceId);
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
                o.put("workspaceId", it.workspaceId);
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
                o.put("workspaceId", it.workspaceId);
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
                o.put("workspaceId", it.workspaceId);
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

    /** 通过服务端结束事件游标补收通知：断线重连不会漏，首次配对只建基线；每台电脑独立游标。 */
    private void checkEvents(Prefs.Computer c, DshApi.Snapshot snap) {
        long cursor = prefs.lastEventId(c.id);
        DshApi.EventsResult ev = DshApi.fetchEvents(snap.server, c.deviceToken, cursor);
        if (!ev.ok) return;
        if (cursor < 0 || ev.baseline) {
            prefs.setComputerLastEventId(c.id, ev.latestId);
            return;
        }
        if (ev.items.isEmpty()) {
            if (ev.latestId > cursor) prefs.setComputerLastEventId(c.id, ev.latestId);
            return;
        }
        if (ev.items.size() > 3) {
            notifySummary(c, ev.items);
        } else {
            for (DshApi.EventItem it : ev.items) notifyCompleted(c, it);
        }
        prefs.setComputerLastEventId(c.id, Math.max(ev.latestId, cursor));
    }

    private int notificationKey(Prefs.Computer c, DshApi.EventItem it) {
        return (c.id + "|" + it.source + "|" + it.sessionId + "|" + it.id).hashCode() & 0x7fffffff;
    }

    private PendingIntent detailIntent(Prefs.Computer c, DshApi.EventItem it, int requestCode) {
        Intent open = new Intent(this, SessionDetailActivity.class);
        open.putExtra(SessionDetailActivity.EXTRA_SOURCE, it.source);
        open.putExtra(SessionDetailActivity.EXTRA_SESSION_ID, it.sessionId);
        open.putExtra(SessionDetailActivity.EXTRA_TITLE, it.title);
        open.putExtra(SessionDetailActivity.EXTRA_WORKSPACE, it.workspace);
        open.putExtra(SessionDetailActivity.EXTRA_COMPUTER_ID, c.id);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.setData(Uri.parse("dsm://session/" + Uri.encode(c.id) + "/" + it.source + "/" + it.sessionId + "/" + it.id));
        return PendingIntent.getActivity(this, requestCode, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private String computerTag(Prefs.Computer c) {
        return prefs.computers().size() > 1 && c.serverName != null && !c.serverName.isEmpty() ? "[" + c.serverName + "] " : "";
    }

    private void notifyCompleted(Prefs.Computer c, DshApi.EventItem it) {
        String sourceTag = "codex".equals(it.source) ? "[Codex] " : "";
        String title = computerTag(c) + sourceTag + DshApi.kindLabel(it.reason) + " · " + it.title;
        StringBuilder body = new StringBuilder();
        if (it.workspace != null && !it.workspace.isEmpty()) body.append(it.workspace);
        if (it.hasDuration) {
            if (body.length() > 0) body.append(" · ");
            body.append("用时 ").append(DshApi.formatDuration(it.durationMs));
        }
        if (body.length() == 0) body.append(it.title);
        int key = notificationKey(c, it);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_DONE)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(detailIntent(c, it, key))
                .build();
        try {
            nm.notify(100000 + (key % 1000000), n);
        } catch (SecurityException e) {
            /* 通知权限没开 */
        }
    }

    /** 一次补到多条结束事件时合并成一条摘要通知，点开进列表并切到对应电脑。 */
    private void notifySummary(Prefs.Computer c, List<DshApi.EventItem> items) {
        String title = computerTag(c) + items.size() + " 个会话已结束";
        StringBuilder body = new StringBuilder();
        NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle();
        for (int i = 0; i < items.size() && i < 6; i++) {
            DshApi.EventItem it = items.get(i);
            String line = DshApi.sourceLabel(it.source) + " · " + DshApi.kindLabel(it.reason) + " · " + it.title;
            if (i > 0) body.append("\n");
            body.append(line);
            style.addLine(line);
        }
        if (items.size() > 6) style.setSummaryText("共 " + items.size() + " 个会话");
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.putExtra(MainActivity.EXTRA_SWITCH_COMPUTER, c.id);
        int base = Math.abs(c.id.hashCode());
        PendingIntent pi = PendingIntent.getActivity(this, 900100 + (base % 90000), open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_DONE)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body.toString())
                .setStyle(style)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build();
        try {
            nm.notify(900100 + (base % 90000), n);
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
