package com.zhaowen.dshmonitor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 发送队列前台服务：Activity 提交后即可退出，服务用持久化的 clientRequestId 完成投递。
 * - 明确“没发出去”（连接失败）的消息留在队列里，稍后/下次打开重试；
 * - 电脑返回“结果未知”的消息绝不自动重发，只记录状态；
 * - 服务器端按 clientRequestId 幂等，重试不会重复发送。
 */
public class SendQueueService extends Service {
    public static final String ACTION_START = "com.zhaowen.dshmonitor.action.SEND_QUEUE";
    private static final String CHANNEL = "send_queue";
    private static final int NOTIF_ID = 41002;

    private ExecutorService executor;
    private ScheduledExecutorService scheduler;
    private final AtomicBoolean processing = new AtomicBoolean(false);
    private int attempts = 0;

    public static void start(Context ctx) {
        try {
            ContextCompat.startForegroundService(ctx, new Intent(ctx, SendQueueService.class).setAction(ACTION_START));
        } catch (Exception ignored) {
            /* 后台启动受限时下次打开 App 再处理 */
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        createChannel();
        executor = Executors.newSingleThreadExecutor();
        scheduler = Executors.newSingleThreadScheduledExecutor();
    }

    private void createChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "消息发送队列", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("保证发送消息在退出页面后仍能完成");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("会话监视器")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pi)
                .build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(NOTIF_ID, buildNotification("正在发送消息…"));
        attempts = 0;
        schedule(0);
        return START_STICKY;
    }

    private void schedule(long delayMs) {
        if (scheduler == null || scheduler.isShutdown()) return;
        scheduler.schedule(this::processQueue, delayMs, TimeUnit.MILLISECONDS);
    }

    private String activeBase(Prefs prefs) {
        List<String> servers = prefs.serverList();
        String base = prefs.activeServer();
        if (base == null || base.isEmpty()) base = servers.isEmpty() ? "" : servers.get(0);
        return base;
    }

    private String baseFor(Prefs prefs, Prefs.Computer c) {
        if (c == null) return activeBase(prefs);
        String base = c.activeServer;
        if (base == null || base.isEmpty()) {
            List<String> servers = prefs.serverList(c);
            base = servers.isEmpty() ? "" : servers.get(0);
        }
        return base;
    }

    private void processQueue() {
        if (!processing.compareAndSet(false, true)) return;
        boolean retryable = false;
        try {
            List<SendStore.Pending> queue = SendStore.pending(this);
            if (queue.isEmpty()) {
                stopSafely();
                return;
            }
            Prefs prefs = new Prefs(this);
            for (SendStore.Pending p : queue) {
                Prefs.Computer comp = p.computerId != null && !p.computerId.isEmpty()
                        ? prefs.computer(p.computerId) : prefs.activeComputer();
                String base = baseFor(prefs, comp);
                String token = comp != null ? comp.deviceToken : prefs.token();
                DshApi.SendResult result;
                List<SendStore.Attachment> attachments = SendStore.attachmentsOf(p);
                if (comp == null && p.computerId != null && !p.computerId.isEmpty()) {
                    result = new DshApi.SendResult();
                    result.ok = false;
                    result.code = "COMPUTER_REMOVED";
                    result.state = "failed";
                    result.error = "原来配对的电脑已从本机移除";
                } else if (!attachments.isEmpty()) {
                    result = DshApi.sendAttachments(base, token, p.source, p.sessionId, p.text, attachments, p.requestId);
                } else {
                    result = DshApi.send(base, token, p.source, p.sessionId, p.text, p.requestId);
                }
                if (result.ok) {
                    SendStore.removePending(this, p.requestId);
                    for (SendStore.Attachment a : attachments) deleteAttachment(a.path);
                    SendStore.Outcome o = new SendStore.Outcome();
                    o.requestId = p.requestId;
                    o.source = p.source;
                    o.sessionId = p.sessionId;
                    o.computerId = p.computerId == null ? "" : p.computerId;
                    o.text = p.text;
                    applyLegacyAttachmentFields(o, attachments);
                    o.attachmentsJson = SendStore.encodeAttachments(attachments);
                    o.state = result.state == null || result.state.isEmpty() ? "queued" : result.state;
                    o.messageId = result.messageId == null ? "" : result.messageId;
                    o.at = System.currentTimeMillis();
                    SendStore.putOutcome(this, o);
                } else if ("SEND_UNREACHABLE".equals(result.code) || "NO_SERVER".equals(result.code) || "REQUEST_IN_PROGRESS".equals(result.code)) {
                    retryable = true;
                } else {
                    SendStore.removePending(this, p.requestId);
                    SendStore.Outcome o = new SendStore.Outcome();
                    o.requestId = p.requestId;
                    o.source = p.source;
                    o.sessionId = p.sessionId;
                    o.computerId = p.computerId == null ? "" : p.computerId;
                    o.text = p.text;
                    applyLegacyAttachmentFields(o, attachments);
                    o.attachmentsJson = SendStore.encodeAttachments(attachments);
                    o.state = "unknown".equals(result.state) ? "unknown" : "failed";
                    o.error = result.error == null ? "" : result.error;
                    o.at = System.currentTimeMillis();
                    SendStore.putOutcome(this, o);
                }
            }
            if (retryable && attempts < 5) {
                attempts++;
                try {
                    NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    nm.notify(NOTIF_ID, buildNotification("暂时连不上电脑，稍后重试发送…"));
                } catch (Exception ignored) { }
                schedule(3000L * attempts);
            } else {
                stopSafely();
            }
        } catch (Throwable error) {
            if (attempts < 5) {
                attempts++;
                schedule(3000L * attempts);
            } else {
                stopSafely();
            }
        } finally {
            processing.set(false);
        }
    }

    private void deleteAttachment(String path) {
        if (path == null || path.isEmpty()) return;
        try {
            java.io.File f = new java.io.File(path);
            if (f.isFile()) f.delete();
        } catch (Exception ignored) { }
    }

    private void applyLegacyAttachmentFields(SendStore.Outcome o, List<SendStore.Attachment> attachments) {
        if (attachments == null || attachments.isEmpty()) return;
        SendStore.Attachment first = attachments.get(0);
        o.attachmentPath = first.path == null ? "" : first.path;
        o.attachmentName = first.name == null ? "" : first.name;
        o.attachmentMime = first.mime == null ? "" : first.mime;
        o.attachmentKind = first.kind == null ? "file" : first.kind;
        o.attachmentBytes = first.bytes;
    }

    private void stopSafely() {
        try { stopForeground(true); } catch (Exception ignored) { }
        stopSelf();
    }

    @Override public void onDestroy() {
        if (executor != null) executor.shutdown();
        if (scheduler != null) scheduler.shutdownNow();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
