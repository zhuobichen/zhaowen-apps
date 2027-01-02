package com.zhaowen.dshmonitor;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.text.TextUtils;
import android.text.method.LinkMovementMethod;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 会话详情：Markdown 渲染的历史对话（仅用户与助手文字）、实时进展条、可确认的发送回执。
 * 每 2 秒刷新最新一页与进展；已加载消息按稳定编号合并，不因追加新消息而丢页；
 * 新页与已加载范围有缺口时自动向前补齐。
 */
public class SessionDetailActivity extends AppCompatActivity {
    public static final String EXTRA_SOURCE = "source";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_WORKSPACE = "workspace";
    public static final String EXTRA_COMPUTER_ID = "computerId";

    private static final long POLL_MS = 1000;
    private static final int PAGE_SIZE = 60;

    private Prefs prefs;
    private String computerId = "";
    private String source;
    private String sessionId;
    private String workspace;
    private String titleText;
    private TextView titleView, subtitleView, banner, progressLabel, progressMeta;
    private View progressBox;
    private LinearLayout messageList;
    private ScrollView scroll;
    private EditText input;
    private MaterialButton btnSend, btnNewHint, btnModel, btnAttach, btnRemoveAttachment, downloadCancel;
    private LinearLayout attachmentBar, downloadBox;
    private TextView attachmentChip, downloadLabel;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean loadingHistory = new AtomicBoolean(false);
    private final AtomicBoolean loadingOlder = new AtomicBoolean(false);
    private final AtomicBoolean sending = new AtomicBoolean(false);

    private final Map<String, DshApi.HistoryMessage> loaded = new HashMap<>();
    private long maxSeq = 0;
    private boolean reachedStart = false;
    private boolean truncated = false;
    private boolean initialized = false;
    private int newCount = 0;
    private final List<DshApi.HistoryMessage> serverPending = new ArrayList<>();
    private final List<LocalEcho> localEchoes = new ArrayList<>();
    private DshApi.Progress progress = null;
    private String lastSignature = "";
    private boolean bannerIsStale = false;
    private DshApi.ModelsResult models = null;
    private String pendingDownloadUrl = null;
    private String pendingDownloadName = null;
    private long pendingDownloadBytes = 0;
    private static final int REQ_STORAGE_DOWNLOAD = 2101;
    private static final int REQ_PICK_IMAGE = 2201;
    private static final int REQ_PICK_FILE = 2202;
    private static final long MAX_ATTACHMENT_BYTES = 100L * 1024 * 1024;
    private static final long IMAGE_MAX_BYTES = 50L * 1024 * 1024;
    private static final int MAX_ATTACHMENTS = 10;
    private final List<SendStore.Attachment> pendingAttachments = new ArrayList<>();
    private long activeDownloadId = -1;
    private long downloadTotalBytes = 0;
    private long downloadLastBytes = 0;
    private long downloadLastAt = 0;
    private double downloadSpeed = 0;
    private String downloadFileName = "";
    private long downloadStartedAt = 0;
    private boolean downloadDone = false;

    private static class LocalEcho {
        String requestId;
        String text;
        long at;
        String state = "sending";
        String error = "";
        String messageId = "";
        final List<SendStore.Attachment> attachments = new ArrayList<>();
    }

    private final Runnable downloadTick = new Runnable() {
        @Override public void run() {
            pollDownload();
        }
    };

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            loadHistory();
            handler.postDelayed(this, POLL_MS);
        }
    };

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (progress != null) progressMeta.setText(buildProgressMeta(progress));
            updateStaleBanner();
            updateSendEnabled();
            handler.postDelayed(this, 1000);
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_session);
        prefs = new Prefs(this);
        Intent intent = getIntent();
        String targetComputer = intent.getStringExtra(EXTRA_COMPUTER_ID);
        if (targetComputer != null && !targetComputer.isEmpty()) prefs.setActiveComputer(targetComputer);
        computerId = prefs.activeComputerId();
        source = intent.getStringExtra(EXTRA_SOURCE);
        if (source == null || source.isEmpty()) source = "dsh";
        sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        if (sessionId == null) sessionId = "";
        workspace = intent.getStringExtra(EXTRA_WORKSPACE);
        if (workspace == null) workspace = "";
        titleText = intent.getStringExtra(EXTRA_TITLE);
        if (titleText == null || titleText.isEmpty()) titleText = sessionId.length() > 8 ? sessionId.substring(0, 8) : sessionId;

        titleView = findViewById(R.id.title);
        subtitleView = findViewById(R.id.subtitle);
        banner = findViewById(R.id.banner);
        progressBox = findViewById(R.id.progressBox);
        progressLabel = findViewById(R.id.progressLabel);
        progressMeta = findViewById(R.id.progressMeta);
        messageList = findViewById(R.id.messageList);
        scroll = findViewById(R.id.historyScroll);
        input = findViewById(R.id.inputMessage);
        btnSend = findViewById(R.id.btnSend);
        btnNewHint = findViewById(R.id.btnNewHint);
        btnModel = findViewById(R.id.btnModel);
        btnAttach = findViewById(R.id.btnAttach);
        btnRemoveAttachment = findViewById(R.id.btnRemoveAttachment);
        attachmentBar = findViewById(R.id.attachmentBar);
        attachmentChip = findViewById(R.id.attachmentChip);
        downloadBox = findViewById(R.id.downloadBox);
        downloadLabel = findViewById(R.id.downloadLabel);
        downloadCancel = findViewById(R.id.downloadCancel);
        applyHeader();
        btnSend.setOnClickListener(v -> sendMessage());
        btnModel.setOnClickListener(v -> loadModels(true));
        btnAttach.setOnClickListener(v -> showAttachPicker());
        btnRemoveAttachment.setOnClickListener(v -> clearPendingAttachments());
        attachmentChip.setOnClickListener(v -> showAttachmentListDialog());
        attachmentBar.setOnClickListener(v -> showAttachmentListDialog());
        downloadCancel.setOnClickListener(v -> cancelActiveDownload());
        btnAttach.setVisibility("dsh".equals(source) ? View.VISIBLE : View.GONE);
        if (!"dsh".equals(source)) btnModel.setVisibility(View.GONE);
        btnNewHint.setOnClickListener(v -> {
            newCount = 0;
            btnNewHint.setVisibility(View.GONE);
            scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        });
        findViewById(R.id.btnBack).setOnClickListener(v -> finish());
    }

    private void applyHeader() {
        titleView.setText(titleText);
        StringBuilder sub = new StringBuilder(DshApi.sourceLabel(source));
        if (!workspace.isEmpty()) sub.append(" · ").append(workspace);
        sub.append(" · 每 1 秒刷新进展");
        subtitleView.setText(sub.toString());
    }

    @Override protected void onResume() {
        super.onResume();
        syncStoredSends();
        if (!SendStore.pending(this).isEmpty()) SendQueueService.start(this);
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
        handler.post(poll);
        handler.post(tick);
        updateSendEnabled();
        if ("dsh".equals(source)) loadModels(false);
        updateAttachmentUi();
    }

    @Override protected void onPause() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
        super.onPause();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
        handler.removeCallbacks(downloadTick);
        for (SendStore.Attachment a : pendingAttachments) deleteOutboxFile(a.path);
        pendingAttachments.clear();
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    /* ---------------- 同步状态 ---------------- */

    private boolean isFresh() {
        if (!prefs.isPaired()) return false;
        long now = System.currentTimeMillis();
        if (prefs.lastOkAt() <= 0 || now - prefs.lastOkAt() > 15000) return false;
        if (!prefs.lastError().isEmpty()) return false;
        try {
            String snapshot = prefs.lastSnapshot();
            if (!snapshot.isEmpty()) {
                JSONObject root = new JSONObject(snapshot);
                JSONObject scan = root.optJSONObject("scan");
                long scanAt = scan == null ? 0 : scan.optLong("lastSuccessAt", 0);
                if (scanAt > 0 && now - scanAt > 15000) return false;
            }
        } catch (Exception ignored) { }
        return true;
    }

    private void updateSendEnabled() {
        boolean fresh = isFresh();
        boolean can = fresh && !sending.get();
        btnSend.setEnabled(can);
        if (!sending.get()) btnSend.setText(fresh ? "发送" : "已暂停");
    }

    private String staleText() {
        long shownAt = prefs.lastOkAt();
        try {
            String snapshot = prefs.lastSnapshot();
            if (!snapshot.isEmpty()) {
                JSONObject root = new JSONObject(snapshot);
                JSONObject scan = root.optJSONObject("scan");
                long scanAt = scan == null ? 0 : scan.optLong("lastSuccessAt", 0);
                if (scanAt > 0) shownAt = scanAt;
            }
        } catch (Exception ignored) { }
        String clock = "";
        if (shownAt > 0) clock = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(shownAt));
        if (!prefs.isPaired()) return "这台手机还没有连接电脑，请先配对。";
        if (!prefs.lastError().isEmpty()) return "连接不上电脑：" + prefs.lastError();
        return (clock.isEmpty() ? "" : "数据停留在 " + clock + "：") + "电脑端扫描停滞或网络中断，已暂停发送。稍后会自动恢复。";
    }

    private void updateStaleBanner() {
        if (!isFresh()) {
            if (bannerIsStale || banner.getVisibility() != View.VISIBLE) {
                bannerIsStale = true;
                banner.setVisibility(View.VISIBLE);
                banner.setText(staleText());
            }
        } else if (bannerIsStale) {
            bannerIsStale = false;
            banner.setVisibility(View.GONE);
        }
    }

    private void showBanner(boolean stale, String text) {
        bannerIsStale = stale;
        banner.setVisibility(View.VISIBLE);
        banner.setText(text);
    }

    /* ---------------- 消息合并 ---------------- */

    private static String messageKey(DshApi.HistoryMessage m) {
        if (!TextUtils.isEmpty(m.id)) return m.id;
        if (!TextUtils.isEmpty(m.msgId)) return m.role + ":" + m.msgId;
        return m.role + ":" + m.seq + ":" + m.at;
    }

    private static long minSeq(List<DshApi.HistoryMessage> list) {
        long min = 0;
        for (DshApi.HistoryMessage m : list) {
            if (m.seq > 0 && m.seq < Long.MAX_VALUE / 2 && (min == 0 || m.seq < min)) min = m.seq;
        }
        return min;
    }

    private void mergeIntoLoaded(List<DshApi.HistoryMessage> list) {
        for (DshApi.HistoryMessage m : list) {
            if (m == null) continue;
            loaded.put(messageKey(m), m);
            if (m.seq > 0 && m.seq < Long.MAX_VALUE / 2 && m.seq > maxSeq) maxSeq = m.seq;
        }
    }

    private void reconcileEchoes() {
        if (localEchoes.isEmpty()) return;
        Set<String> rpcIds = new HashSet<>();
        Set<String> msgIds = new HashSet<>();
        for (DshApi.HistoryMessage m : loaded.values()) {
            if (!TextUtils.isEmpty(m.rpcId)) rpcIds.add(m.rpcId);
            if (!TextUtils.isEmpty(m.msgId)) msgIds.add(m.msgId);
        }
        for (DshApi.HistoryMessage m : serverPending) {
            if (!TextUtils.isEmpty(m.rpcId)) rpcIds.add(m.rpcId);
            if (!TextUtils.isEmpty(m.msgId)) msgIds.add(m.msgId);
        }
        for (int i = localEchoes.size() - 1; i >= 0; i--) {
            String rid = localEchoes.get(i).requestId;
            if (rpcIds.contains(rid) || msgIds.contains(rid)) {
                for (SendStore.Attachment a : localEchoes.get(i).attachments) deleteOutboxFile(a.path);
                localEchoes.remove(i);
                SendStore.removeOutcome(this, rid);
            }
        }
    }

    /** 把持久化的发送中/最近结果同步进当前页（退出重进后仍能看到并续发）。 */
    private void syncStoredSends() {
        if (source == null || sessionId == null) return;
        Map<String, LocalEcho> byId = new HashMap<>();
        for (LocalEcho e : localEchoes) byId.put(e.requestId, e);
        for (SendStore.Pending p : SendStore.pending(this)) {
            if (!source.equals(p.source) || !sessionId.equals(p.sessionId)) continue;
            String pComputer = p.computerId == null || p.computerId.isEmpty() ? prefs.activeComputerId() : p.computerId;
            if (!pComputer.equals(computerId)) continue;
            LocalEcho e = byId.get(p.requestId);
            if (e == null) {
                e = new LocalEcho();
                e.requestId = p.requestId;
                e.text = p.text;
                e.at = p.at;
                e.state = "sending";
                e.attachments.addAll(SendStore.attachmentsOf(p));
                localEchoes.add(e);
                byId.put(e.requestId, e);
            } else if ("sending".equals(e.state) || e.state.isEmpty()) {
                e.state = "sending";
                if (e.attachments.isEmpty()) e.attachments.addAll(SendStore.attachmentsOf(p));
            }
        }
        for (SendStore.Outcome o : SendStore.outcomes(this)) {
            if (!source.equals(o.source) || !sessionId.equals(o.sessionId)) continue;
            String oComputer = o.computerId == null || o.computerId.isEmpty() ? prefs.activeComputerId() : o.computerId;
            if (!oComputer.equals(computerId)) continue;
            LocalEcho e = byId.get(o.requestId);
            if (e == null) {
                e = new LocalEcho();
                e.requestId = o.requestId;
                e.text = o.text;
                e.at = o.at;
                e.attachments.addAll(SendStore.attachmentsOf(o));
                localEchoes.add(e);
                byId.put(e.requestId, e);
            } else if (e.attachments.isEmpty()) {
                e.attachments.addAll(SendStore.attachmentsOf(o));
            }
            e.state = o.state == null || o.state.isEmpty() ? "failed" : o.state;
            e.error = o.error == null ? "" : o.error;
            e.messageId = o.messageId == null ? "" : o.messageId;
        }
        lastSignature = "";
    }

    private List<DshApi.HistoryMessage> mergedMessages() {
        List<DshApi.HistoryMessage> all = new ArrayList<>(loaded.values());
        Collections.sort(all, (a, b) -> {
            long sa = a.seq > 0 ? a.seq : a.at;
            long sb = b.seq > 0 ? b.seq : b.at;
            int c = Long.compare(sa, sb);
            return c != 0 ? c : Long.compare(a.at, b.at);
        });
        Set<String> msgIds = new HashSet<>();
        Set<String> rpcIds = new HashSet<>();
        for (DshApi.HistoryMessage m : all) {
            if (!TextUtils.isEmpty(m.msgId)) msgIds.add(m.msgId);
            if (!TextUtils.isEmpty(m.rpcId)) rpcIds.add(m.rpcId);
        }
        List<DshApi.HistoryMessage> out = new ArrayList<>(all);
        for (DshApi.HistoryMessage p : serverPending) {
            if (!TextUtils.isEmpty(p.msgId) && msgIds.contains(p.msgId)) continue;
            if (!TextUtils.isEmpty(p.rpcId) && rpcIds.contains(p.rpcId)) continue;
            p.pending = true;
            out.add(p);
        }
        for (LocalEcho e : localEchoes) {
            if (rpcIds.contains(e.requestId) || msgIds.contains(e.requestId)) continue;
            DshApi.HistoryMessage m = new DshApi.HistoryMessage();
            m.role = "user";
            m.text = e.text;
            m.at = e.at;
            m.seq = Long.MAX_VALUE;
            m.id = "local:" + e.requestId;
            m.pending = true;
            m.localRequestId = e.requestId;
            m.localState = e.state;
            m.localError = e.error;
            m.localAttachments.addAll(e.attachments);
            out.add(m);
        }
        return out;
    }

    private boolean hasOlder() {
        return !reachedStart && !loaded.isEmpty();
    }

    private boolean isAtBottom() {
        View child = scroll.getChildAt(0);
        return child == null || child.getBottom() - scroll.getScrollY() - scroll.getHeight() < dp(200);
    }

    private void loadHistory() {
        if (!loadingHistory.compareAndSet(false, true)) return;
        syncStoredSends();
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        final boolean wasInitialized = initialized;
        final long prevMaxSeq = maxSeq;
        final boolean wasAtBottom = isAtBottom();
        new Thread(() -> {
            DshApi.HistoryResult result = DshApi.fetchHistory(servers, token, source, sessionId, PAGE_SIZE);
            if (!result.ok) {
                final String err = result.error;
                runOnUiThread(() -> {
                    loadingHistory.set(false);
                    if (isFinishing() || isDestroyed()) return;
                    if (!bannerIsStale) showBanner(false, "历史对话读取失败：" + err);
                });
                return;
            }
            // 补缺口：上一轮已加载到 prevMaxSeq，新页最老一条若比它新，说明有新消息把旧消息挤出了最新一页。
            // 在后台线程循环向前翻页，直到与已加载范围重叠或到达历史起点。
            List<DshApi.HistoryMessage> fetched = new ArrayList<>(result.messages);
            boolean reached = !result.hasMore;
            boolean trunc = result.truncated;
            long pageOldest = minSeq(result.messages);
            boolean hasMore = result.hasMore;
            boolean bridged = !(wasInitialized && prevMaxSeq > 0 && pageOldest > 0 && prevMaxSeq < pageOldest);
            int guard = 0;
            while (!bridged && hasMore && guard < 10) {
                DshApi.HistoryResult page = DshApi.fetchHistory(servers, token, source, sessionId, PAGE_SIZE, pageOldest);
                if (!page.ok) break;
                fetched.addAll(page.messages);
                if (page.truncated) trunc = true;
                if (!page.hasMore) {
                    reached = true;
                    hasMore = false;
                }
                long oldest = minSeq(page.messages);
                if (oldest <= 0 || oldest >= pageOldest) break;
                pageOldest = oldest;
                bridged = pageOldest <= prevMaxSeq;
                guard++;
            }
            final List<DshApi.HistoryMessage> allFetched = fetched;
            final boolean reachedFinal = reached;
            final boolean truncFinal = trunc;
            runOnUiThread(() -> {
                loadingHistory.set(false);
                if (isFinishing() || isDestroyed()) return;
                if (!TextUtils.isEmpty(result.title)) titleText = result.title;
                if (!TextUtils.isEmpty(result.workspace)) workspace = result.workspace;
                applyHeader();
                Set<String> prevKeys = new HashSet<>(loaded.keySet());
                mergeIntoLoaded(allFetched);
                if (reachedFinal) reachedStart = true;
                if (truncFinal) truncated = true;
                serverPending.clear();
                serverPending.addAll(result.pending);
                progress = result.progress;
                reconcileEchoes();
                if (wasInitialized && !wasAtBottom) {
                    int freshCount = 0;
                    for (Map.Entry<String, DshApi.HistoryMessage> entry : loaded.entrySet()) {
                        if (!prevKeys.contains(entry.getKey()) && entry.getValue().seq > prevMaxSeq) freshCount++;
                    }
                    if (freshCount > 0) {
                        newCount += freshCount;
                        btnNewHint.setText("有 " + newCount + " 条新消息 · 查看最新");
                        btnNewHint.setVisibility(View.VISIBLE);
                    }
                }
                initialized = true;
                if (bannerIsStale) {
                    bannerIsStale = false;
                    banner.setVisibility(View.GONE);
                } else if (banner.getVisibility() == View.VISIBLE
                        && banner.getText() != null && banner.getText().toString().startsWith("历史对话读取失败")) {
                    banner.setVisibility(View.GONE);
                }
                updateProgressUi();
                renderHistory(mergedMessages(), hasOlder(), false, false);
            });
        }, "dsh-history").start();
    }

    private void loadOlder() {
        if (loaded.isEmpty() || reachedStart) return;
        long oldestSeq = minSeq(new ArrayList<>(loaded.values()));
        if (oldestSeq <= 0) return;
        if (!loadingOlder.compareAndSet(false, true)) return;
        final long beforeSeq = oldestSeq;
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        final int oldY = scroll.getScrollY();
        final int oldHeight = scroll.getChildAt(0) == null ? 0 : scroll.getChildAt(0).getHeight();
        lastSignature = "";
        renderHistory(mergedMessages(), hasOlder(), false, true);
        new Thread(() -> {
            DshApi.HistoryResult result = DshApi.fetchHistory(servers, token, source, sessionId, PAGE_SIZE, beforeSeq);
            runOnUiThread(() -> {
                loadingOlder.set(false);
                if (isFinishing() || isDestroyed()) return;
                if (result.ok) {
                    mergeIntoLoaded(result.messages);
                    if (!result.hasMore) reachedStart = true;
                    if (result.truncated) truncated = true;
                    lastSignature = "";
                    renderHistory(mergedMessages(), hasOlder(), false, true);
                    scroll.post(() -> {
                        int newHeight = scroll.getChildAt(0) == null ? 0 : scroll.getChildAt(0).getHeight();
                        scroll.scrollTo(0, Math.max(0, oldY + (newHeight - oldHeight)));
                    });
                    if (banner.getVisibility() == View.VISIBLE && !bannerIsStale
                            && banner.getText() != null && banner.getText().toString().startsWith("加载更早消息失败")) {
                        banner.setVisibility(View.GONE);
                    }
                } else if (!bannerIsStale) {
                    showBanner(false, "加载更早消息失败：" + result.error);
                }
            });
        }, "dsh-history-older").start();
    }

    private void updateProgressUi() {
        if (progress == null) {
            progressBox.setVisibility(View.GONE);
            return;
        }
        progressBox.setVisibility(View.VISIBLE);
        DshApi.Progress p = progress;
        String label = p.label == null || p.label.isEmpty() ? (p.running ? "运行中…" : "空闲") : p.label;
        progressLabel.setText((p.running ? "● " : "○ ") + label);
        progressLabel.setTextColor(getColor(p.running ? R.color.teal : R.color.ink2));
        progressMeta.setText(buildProgressMeta(p));
    }

    private String buildProgressMeta(DshApi.Progress p) {
        long now = System.currentTimeMillis();
        List<String> parts = new ArrayList<>();
        if (p.running) {
            long since = p.runningSince > 0 ? p.runningSince : p.turnStartedAt;
            if (since > 0) parts.add("已运行 " + DshApi.formatClock(Math.max(0, now - since)));
            if (p.step > 0) parts.add("第 " + p.step + " 步");
            if (p.toolCalls > 0) parts.add("工具 " + p.toolCalls + " 次");
            if (p.lastEventAt > 0 && now - p.lastEventAt > 5 * 60 * 1000L) parts.add("暂无更新");
        } else if (!p.lastEndReason.isEmpty()) {
            parts.add("上次：" + DshApi.kindLabel(p.lastEndReason));
        }
        if (p.lastEventAt > 0) parts.add("最后活动 " + DshApi.formatRelative(p.lastEventAt, now));
        String meta = TextUtils.join(" · ", parts);
        if (p.detail != null && !p.detail.isEmpty()) meta = meta + "\n" + p.detail;
        return meta;
    }

    /* ---------------- 渲染 ---------------- */

    private void renderHistory(List<DshApi.HistoryMessage> messages, boolean moreOlder, boolean scrollToTop, boolean skipScroll) {
        StringBuilder sig = new StringBuilder();
        sig.append(moreOlder).append('|').append(loadingOlder.get()).append('|').append(truncated).append('|');
        for (DshApi.HistoryMessage m : messages) {
            sig.append(messageKey(m)).append('|').append(m.role).append('|').append(m.pending ? 'P' : 'D')
                    .append('|').append(m.localState).append('|').append(m.localError)
                    .append('|').append(m.text.hashCode()).append('\n');
        }
        if (sig.toString().equals(lastSignature)) return;
        lastSignature = sig.toString();

        final boolean wasAtBottom = isAtBottom();
        messageList.removeAllViews();
        if (truncated) {
            TextView note = new TextView(this);
            note.setText("仅显示近期历史");
            note.setTextColor(getColor(R.color.ink3));
            note.setTextSize(11.5f);
            note.setGravity(Gravity.CENTER);
            note.setPadding(dp(4), dp(6), dp(4), dp(6));
            messageList.addView(note);
        }
        if (moreOlder) {
            MaterialButton olderBtn = new MaterialButton(this);
            olderBtn.setText(loadingOlder.get() ? "加载中…" : "加载更早消息");
            olderBtn.setEnabled(!loadingOlder.get());
            olderBtn.setTextSize(12);
            olderBtn.setOnClickListener(v -> loadOlder());
            messageList.addView(olderBtn);
        }
        if (messages.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("还没有可显示的文字对话。");
            empty.setTextColor(getColor(R.color.ink3));
            empty.setTextSize(13);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(dp(16), dp(32), dp(16), dp(16));
            messageList.addView(empty);
        } else {
            SimpleDateFormat fmt = new SimpleDateFormat("HH:mm", Locale.getDefault());
            for (DshApi.HistoryMessage m : messages) addBubble(m, fmt);
        }
        if (skipScroll) return;
        scroll.post(() -> {
            if (scrollToTop) scroll.scrollTo(0, 0);
            else if (wasAtBottom) scroll.fullScroll(View.FOCUS_DOWN);
        });
    }

    private String echoLabel(String state) {
        if ("sending".equals(state)) return "我 · 发送中…";
        if ("queued".equals(state)) return "我 · 已排队";
        if ("accepted".equals(state)) return "我 · 送达待确认";
        if ("delivered".equals(state)) return "我 · 已写入会话";
        if ("unknown".equals(state)) return "我 · 投递结果未知（未重发）";
        if ("failed".equals(state)) return "我 · 未发送";
        return "我 · 发送中…";
    }

    private void addBubble(DshApi.HistoryMessage m, SimpleDateFormat fmt) {
        boolean mine = "user".equals(m.role);
        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setGravity(mine ? Gravity.END : Gravity.START);
        wrap.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        wrap.setPadding(0, dp(4), 0, dp(4));

        TextView who = new TextView(this);
        String label;
        if (mine) {
            if (m.pending) {
                if (!TextUtils.isEmpty(m.localRequestId)) label = echoLabel(m.localState);
                else label = "我 · 已排队待处理";
            } else {
                label = "我";
            }
        } else {
            label = "助手";
        }
        if (m.at > 0 && !m.pending) label += " · " + fmt.format(new Date(m.at));
        who.setText(label);
        who.setTextColor(getColor(R.color.ink3));
        who.setTextSize(13);
        who.setGravity(mine ? Gravity.END : Gravity.START);
        wrap.addView(who);

        final boolean failed = mine && m.pending && !TextUtils.isEmpty(m.localRequestId)
                && ("failed".equals(m.localState) || "unknown".equals(m.localState));
        if (!TextUtils.isEmpty(m.text)) {
            TextView body = new TextView(this);
            CharSequence rendered = MarkdownRenderer.render(this, m.text, this::handleLinkClick);
            body.setText(rendered);
            body.setTextSize(16);
            body.setTextColor(getColor(R.color.ink));
            // Match the 1.55 em baseline distance at the current font scale.
            body.setLineSpacing(Math.max(0f, body.getTextSize() * 1.55f - body.getPaint().getFontSpacing()), 1f);
            // 只有真的含链接时才启用 LinkMovementMethod，避免普通气泡抢走 ScrollView 的拖动手势
            if (rendered instanceof android.text.Spanned
                    && ((android.text.Spanned) rendered).getSpans(0, rendered.length(), android.text.style.ClickableSpan.class).length > 0) {
                body.setMovementMethod(LinkMovementMethod.getInstance());
                body.setHighlightColor(0x00000000);
            } else {
                body.setTextIsSelectable(true);
            }
            // 长按任意消息打开「选择并复制」面板：里面是可自由选区的整段文字，
            // 也提供一键复制全文，避免 LinkMovementMethod 抢走长按手势。
            body.setOnLongClickListener(v -> {
                showTextSelectionDialog(m.text);
                return true;
            });
            body.setBackgroundResource(mine ? R.drawable.bg_bubble_user : R.drawable.bg_bubble_assistant);
            body.setPadding(dp(12), dp(9), dp(12), dp(9));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.topMargin = dp(3);
            body.setLayoutParams(lp);
            body.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * (mine ? 0.86f : 0.94f)));
            wrap.addView(body);
        }

        if (m.pending) {
            for (SendStore.Attachment a : m.localAttachments) {
                if (a == null) continue;
                TextView localFile = new TextView(this);
                String kind = "image".equals(a.kind) ? "🖼 " : "📎 ";
                localFile.setText(kind + (a.name == null ? "附件" : a.name)
                        + (a.bytes > 0 ? " · " + formatFileSize(a.bytes) : "")
                        + " · " + ("sending".equals(m.localState) ? "发送中…" : "待发送"));
                localFile.setTextSize(13);
                localFile.setTextColor(getColor(R.color.teal));
                localFile.setPadding(dp(10), dp(6), dp(10), dp(6));
                localFile.setBackgroundResource(R.drawable.bg_bubble_assistant);
                LinearLayout.LayoutParams flp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                flp.topMargin = dp(4);
                localFile.setLayoutParams(flp);
                localFile.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * 0.9f));
                wrap.addView(localFile);
            }
        }

        for (DshApi.ImageRef img : m.images) {
            TextView image = new TextView(this);
            StringBuilder imageLabel = new StringBuilder("🖼 ").append(TextUtils.isEmpty(img.name) ? "图片" : img.name);
            if (img.bytes > 0) imageLabel.append(" · ").append(formatFileSize(img.bytes));
            if (img.width > 0 && img.height > 0) imageLabel.append(" · ").append(img.width).append("×").append(img.height);
            imageLabel.append(" · 点击下载");
            image.setText(imageLabel.toString());
            image.setTextSize(13);
            image.setTextColor(getColor(R.color.teal));
            image.setPadding(dp(10), dp(6), dp(10), dp(6));
            image.setBackgroundResource(R.drawable.bg_bubble_assistant);
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            ilp.topMargin = dp(4);
            image.setLayoutParams(ilp);
            image.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * 0.9f));
            image.setOnClickListener(v -> preflightAndDownload(img.attachmentId, null, img.name));
            wrap.addView(image);
        }

        for (DshApi.FileRef f : m.files) {
            TextView file = new TextView(this);
            String size = f.bytes > 0 ? " · " + formatFileSize(f.bytes) : "";
            file.setText("📎 " + f.name + size + " · 点击下载");
            file.setTextSize(13);
            file.setTextColor(getColor(R.color.teal));
            file.setPadding(dp(10), dp(6), dp(10), dp(6));
            file.setBackgroundResource(R.drawable.bg_bubble_assistant);
            LinearLayout.LayoutParams flp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            flp.topMargin = dp(4);
            file.setLayoutParams(flp);
            file.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * 0.9f));
            file.setOnClickListener(v -> preflightAndDownload(f.attachmentId, null, f.name));
            wrap.addView(file);
        }

        if (failed) {
            TextView state = new TextView(this);
            String err = m.localError == null || m.localError.isEmpty()
                    ? ("unknown".equals(m.localState) ? "投递结果未知，未自动重发" : "未发送")
                    : m.localError;
            state.setText(err);
            state.setTextColor(getColor("unknown".equals(m.localState) ? R.color.warn : R.color.bad));
            state.setTextSize(11.5f);
            state.setGravity(Gravity.END);
            state.setPadding(0, dp(2), dp(2), 0);
            wrap.addView(state);
            if ("failed".equals(m.localState)) {
                MaterialButton retry = new MaterialButton(this);
                retry.setText("重试");
                retry.setTextSize(11.5f);
                final String rid = m.localRequestId;
                retry.setOnClickListener(v -> retryEcho(rid));
                wrap.addView(retry);
            }
        }
        messageList.addView(wrap);
    }

    /* ---------------- 发送 ---------------- */

    /** 长按消息：弹出可自由选定文字的只读面板，也可一键复制全文。 */
    private void showTextSelectionDialog(final String text) {
        if (TextUtils.isEmpty(text)) return;
        final TextView selectable = new TextView(this);
        selectable.setText(text);
        selectable.setTextSize(15);
        selectable.setTextColor(getColor(R.color.ink));
        selectable.setLineSpacing(dp(3), 1f);
        selectable.setPadding(dp(18), dp(12), dp(18), dp(12));
        selectable.setTextIsSelectable(true);
        selectable.setFocusable(true);
        selectable.setFocusableInTouchMode(true);
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.addView(selectable);
        new MaterialAlertDialogBuilder(this)
                .setTitle("选择并复制文字")
                .setView(sv)
                .setPositiveButton("复制全文", (d, w) -> {
                    try {
                        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                        if (cm != null) {
                            cm.setPrimaryClip(ClipData.newPlainText("消息文字", text));
                            Toast.makeText(this, "已复制全文", Toast.LENGTH_SHORT).show();
                        }
                    } catch (Exception e) {
                        Toast.makeText(this, "复制失败", Toast.LENGTH_SHORT).show();
                    }
                })
                .setNegativeButton("关闭", null)
                .show();
    }

    private void retryEcho(String requestId) {
        LocalEcho old = null;
        for (int i = localEchoes.size() - 1; i >= 0; i--) {
            if (requestId.equals(localEchoes.get(i).requestId)) {
                old = localEchoes.get(i);
                localEchoes.remove(i);
            }
        }
        SendStore.removeOutcome(this, requestId);
        lastSignature = "";
        renderHistory(mergedMessages(), hasOlder(), false, false);
        if (old == null) return;
        if (!isFresh()) {
            showBanner(true, staleText());
            return;
        }
        if (!sending.compareAndSet(false, true)) return;
        List<SendStore.Attachment> atts = new ArrayList<>(old.attachments);
        for (SendStore.Attachment a : atts) {
            if (!new File(a.path).isFile()) {
                sending.set(false);
                Toast.makeText(this, "原附件已不存在，无法重试；请重新选择附件", Toast.LENGTH_LONG).show();
                return;
            }
        }
        startSend(old.text, atts);
    }

    private void sendMessage() {
        final String text = input.getText().toString().trim();
        final List<SendStore.Attachment> atts = new ArrayList<>(pendingAttachments);
        if (TextUtils.isEmpty(text) && atts.isEmpty()) return;
        if (!isFresh()) {
            showBanner(true, staleText());
            Toast.makeText(this, "数据已过期，已暂停发送；请等同步恢复或重新配对", Toast.LENGTH_LONG).show();
            return;
        }
        if (!sending.compareAndSet(false, true)) return;
        for (SendStore.Attachment a : atts) {
            if (!new File(a.path).isFile()) {
                sending.set(false);
                Toast.makeText(this, "有附件文件已不存在，请重新选择", Toast.LENGTH_LONG).show();
                clearPendingAttachments();
                return;
            }
        }
        // 只清空本次提交的文字；之后用户新输入的草稿不会被失败结果覆盖
        startSend(text, atts);
        input.setText("");
        pendingAttachments.clear();
        updateAttachmentUi();
    }

    private void startSend(final String text, final List<SendStore.Attachment> atts) {
        for (SendStore.Attachment a : atts) {
            if (!new File(a.path).isFile()) {
                sending.set(false);
                Toast.makeText(this, "有附件文件已不存在，请重新选择", Toast.LENGTH_LONG).show();
                return;
            }
        }
        updateSendEnabled();
        btnSend.setText("发送中…");
        final String requestId = UUID.randomUUID().toString();
        final LocalEcho echo = new LocalEcho();
        echo.requestId = requestId;
        echo.text = text;
        echo.at = System.currentTimeMillis();
        echo.state = "sending";
        echo.attachments.addAll(atts);
        localEchoes.add(echo);
        final SendStore.Pending pending = new SendStore.Pending();
        pending.requestId = requestId;
        pending.source = source;
        pending.sessionId = sessionId;
        pending.computerId = computerId;
        pending.text = text;
        pending.at = echo.at;
        pending.attachmentsJson = SendStore.encodeAttachments(atts);
        if (!atts.isEmpty()) {
            SendStore.Attachment first = atts.get(0);
            pending.attachmentPath = first.path == null ? "" : first.path;
            pending.attachmentName = first.name == null ? "" : first.name;
            pending.attachmentMime = first.mime == null ? "" : first.mime;
            pending.attachmentKind = first.kind == null ? "file" : first.kind;
            pending.attachmentBytes = first.bytes;
        }
        SendStore.enqueue(getApplicationContext(), pending);
        SendQueueService.start(getApplicationContext());
        sending.set(false);
        lastSignature = "";
        updateSendEnabled();
        renderHistory(mergedMessages(), hasOlder(), false, false);
        Toast.makeText(this, atts.isEmpty()
                ? "已加入发送队列，退出本页也会继续发送"
                : "已加入发送队列，共 " + atts.size() + " 个附件，退出本页也会继续上传", Toast.LENGTH_SHORT).show();
    }

    /* ---------------- 手机选文件 / 相册上传 ---------------- */

    private void showAttachPicker() {
        if (!"dsh".equals(source)) {
            Toast.makeText(this, "目前只支持给 DSH 会话上传附件", Toast.LENGTH_SHORT).show();
            return;
        }
        String[] items = {"从相册选择图片（可多选）", "选择文件（可多选）"};
        new MaterialAlertDialogBuilder(this)
                .setTitle("添加附件")
                .setItems(items, (dialog, which) -> {
                    if (which == 0) pickImage();
                    else pickFile();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void pickImage() {
        try {
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.setType("image/*");
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(Intent.createChooser(intent, "选择图片"), REQ_PICK_IMAGE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开相册：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()), Toast.LENGTH_LONG).show();
        }
    }

    private void pickFile() {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.setType("*/*");
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_PICK_FILE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开文件选择器：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()), Toast.LENGTH_LONG).show();
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_IMAGE && requestCode != REQ_PICK_FILE) return;
        if (resultCode != RESULT_OK || data == null) return;
        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        if (uris.isEmpty() && data.getData() != null) uris.add(data.getData());
        if (uris.isEmpty()) {
            Toast.makeText(this, "没有选中文件", Toast.LENGTH_SHORT).show();
            return;
        }
        importPickedUris(uris);
    }

    private String sanitizeAttachmentName(String raw, String fallback) {
        String name = raw == null ? "" : raw;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_").trim();
        name = name.replaceAll("[. ]+$", "");
        if (name.isEmpty()) name = fallback;
        if (name.length() > 110) {
            int dot = name.lastIndexOf('.');
            String ext = dot > 0 ? name.substring(dot) : "";
            name = name.substring(0, Math.max(1, 100 - ext.length())) + ext;
        }
        return name;
    }

    private String guessMimeFromName(String name) {
        String n = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".gif")) return "image/gif";
        return "";
    }

    private void importPickedUris(final List<Uri> uris) {
        new Thread(() -> {
            final List<SendStore.Attachment> picked = new ArrayList<>();
            final List<String> errors = new ArrayList<>();
            File dir = new File(getFilesDir(), "outbox");
            try {
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("无法创建附件缓存目录");
            } catch (Exception e) {
                final String msg = e.getMessage() == null || e.getMessage().isEmpty() ? e.getClass().getSimpleName() : e.getMessage();
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed()) Toast.makeText(this, "添加附件失败：" + msg, Toast.LENGTH_LONG).show();
                });
                return;
            }
            for (Uri uri : uris) {
                if (picked.size() >= MAX_ATTACHMENTS) {
                    errors.add("一次最多添加 " + MAX_ATTACHMENTS + " 个附件");
                    break;
                }
                String displayName = "";
                long declared = -1;
                try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        int si = c.getColumnIndex(OpenableColumns.SIZE);
                        if (ni >= 0) displayName = c.getString(ni) == null ? "" : c.getString(ni);
                        if (si >= 0 && !c.isNull(si)) declared = c.getLong(si);
                    }
                } catch (Exception ignored) { }
                String mime = "";
                try {
                    mime = getContentResolver().getType(uri);
                } catch (Exception ignored) { }
                if (mime == null) mime = "";
                mime = mime.toLowerCase(Locale.ROOT);
                if (mime.isEmpty()) {
                    String guessed = guessMimeFromName(displayName);
                    if (!guessed.isEmpty()) mime = guessed;
                }
                String kind = ("image/png".equals(mime) || "image/jpeg".equals(mime) || "image/webp".equals(mime) || "image/gif".equals(mime)) ? "image" : "file";
                String safeName = sanitizeAttachmentName(displayName, kind.equals("image") ? "photo" : "file");
                long limit = kind.equals("image") ? IMAGE_MAX_BYTES : MAX_ATTACHMENT_BYTES;
                if (declared > limit) {
                    errors.add(safeName + " 过大（" + formatFileSize(declared) + "，" + (kind.equals("image") ? "图片上限 50 MB" : "文件上限 100 MB") + "）");
                    continue;
                }
                File out = null;
                long copied = 0;
                try {
                    out = new File(dir, UUID.randomUUID() + "_" + safeName);
                    try (InputStream in = getContentResolver().openInputStream(uri);
                         FileOutputStream fos = new FileOutputStream(out)) {
                        if (in == null) throw new Exception("无法读取所选文件");
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            copied += n;
                            if (copied > limit) throw new Exception("附件过大，超过上限");
                            fos.write(buf, 0, n);
                        }
                    }
                    if (copied <= 0) throw new Exception("所选文件为空");
                    SendStore.Attachment a = new SendStore.Attachment();
                    a.path = out.getAbsolutePath();
                    a.name = safeName;
                    a.mime = mime;
                    a.kind = kind;
                    a.bytes = copied;
                    picked.add(a);
                } catch (Exception e) {
                    if (out != null) {
                        try { out.delete(); } catch (Exception ignored) { }
                    }
                    final String msg = e.getMessage() == null || e.getMessage().isEmpty() ? e.getClass().getSimpleName() : e.getMessage();
                    errors.add(safeName + "：" + msg);
                }
            }
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) {
                    for (SendStore.Attachment a : picked) deleteOutboxFile(a.path);
                    return;
                }
                int added = 0;
                int skipped = 0;
                for (SendStore.Attachment a : picked) {
                    if (pendingAttachments.size() >= MAX_ATTACHMENTS || totalAttachmentBytes() + a.bytes > MAX_ATTACHMENT_BYTES) {
                        deleteOutboxFile(a.path);
                        skipped++;
                        continue;
                    }
                    pendingAttachments.add(a);
                    added++;
                }
                updateAttachmentUi();
                StringBuilder msg = new StringBuilder();
                if (added > 0) msg.append("已添加 ").append(added).append(" 个附件");
                if (skipped > 0) {
                    if (msg.length() > 0) msg.append("；");
                    msg.append("跳过 ").append(skipped).append(" 个（达到 ").append(MAX_ATTACHMENTS).append(" 个或 100 MB 上限）");
                }
                if (!errors.isEmpty()) {
                    if (msg.length() > 0) msg.append("；");
                    msg.append(errors.get(0));
                    if (errors.size() > 1) msg.append(" 等 ").append(errors.size()).append(" 个问题");
                }
                if (msg.length() > 0) Toast.makeText(this, msg.toString(), Toast.LENGTH_LONG).show();
            });
        }, "dsh-pick-attachments").start();
    }

    private long totalAttachmentBytes() {
        long sum = 0;
        for (SendStore.Attachment a : pendingAttachments) sum += a.bytes;
        return sum;
    }

    private void updateAttachmentUi() {
        if (attachmentBar == null || attachmentChip == null) return;
        if (pendingAttachments.isEmpty()) {
            attachmentBar.setVisibility(View.GONE);
            return;
        }
        StringBuilder names = new StringBuilder();
        for (int i = 0; i < pendingAttachments.size(); i++) {
            if (i >= 3) {
                names.append(" 等 ").append(pendingAttachments.size()).append(" 个");
                break;
            }
            if (i > 0) names.append("、");
            names.append(pendingAttachments.get(i).name);
        }
        attachmentChip.setText("📎 " + pendingAttachments.size() + " 个附件 · " + formatFileSize(totalAttachmentBytes()) + "：" + names + "（点此查看/移除）");
        attachmentBar.setVisibility(View.VISIBLE);
    }

    private void showAttachmentListDialog() {
        if (pendingAttachments.isEmpty()) return;
        String[] labels = new String[pendingAttachments.size()];
        for (int i = 0; i < pendingAttachments.size(); i++) {
            SendStore.Attachment a = pendingAttachments.get(i);
            labels[i] = ("image".equals(a.kind) ? "🖼 " : "📎 ") + a.name + " · " + formatFileSize(a.bytes);
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("已选附件（点击移除）")
                .setItems(labels, (dialog, which) -> {
                    if (which < 0 || which >= pendingAttachments.size()) return;
                    SendStore.Attachment a = pendingAttachments.remove(which);
                    deleteOutboxFile(a.path);
                    updateAttachmentUi();
                })
                .setNeutralButton("清空全部", (dialog, which) -> clearPendingAttachments())
                .setNegativeButton("关闭", null)
                .show();
    }

    private void clearPendingAttachments() {
        for (SendStore.Attachment a : pendingAttachments) deleteOutboxFile(a.path);
        pendingAttachments.clear();
        updateAttachmentUi();
    }

    private void deleteOutboxFile(String path) {
        if (path == null || path.isEmpty()) return;
        try {
            File outbox = new File(getFilesDir(), "outbox").getCanonicalFile();
            File target = new File(path).getCanonicalFile();
            if (target.getPath().startsWith(outbox.getPath() + File.separator) && target.isFile()) target.delete();
        } catch (Exception ignored) { }
    }

    /* ---------------- 文件下载通道 ---------------- */

    private String formatFileSize(long bytes) {
        if (bytes < 1024) return bytes + " B";
        double v = bytes / 1024.0;
        if (v < 1024) return String.format(Locale.getDefault(), "%.1f KB", v);
        v /= 1024.0;
        if (v < 1024) return String.format(Locale.getDefault(), "%.1f MB", v);
        return String.format(Locale.getDefault(), "%.2f GB", v / 1024.0);
    }

    private String activeBase() {
        List<String> servers = prefs.serverList();
        String base = prefs.activeServer();
        if (base == null || base.isEmpty()) base = servers.isEmpty() ? "" : servers.get(0);
        return base == null ? "" : base;
    }

    private void handleLinkClick(String url) {
        String u = url == null ? "" : url.trim();
        if (u.isEmpty()) return;
        if (u.matches("(?i)^(https?|mailto|tel):.*")) {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception e) {
                Toast.makeText(this, "无法打开链接", Toast.LENGTH_SHORT).show();
            }
            return;
        }
        preflightAndDownload(null, u, null);
    }

    private String fileNameFromRaw(String raw) {
        String name = raw;
        int q = name.indexOf('?');
        if (q >= 0) name = name.substring(0, q);
        int h = name.lastIndexOf('#');
        if (h > 0) {
            String after = name.substring(h + 1);
            if (!after.contains("/") && !after.contains("\\")) name = name.substring(0, h);
        }
        name = name.replace('\\', '/');
        int slash = name.lastIndexOf('/');
        if (slash >= 0) name = name.substring(slash + 1);
        return name.isEmpty() ? "download" : name;
    }

    private void showDownloadBox(String text, boolean cancellable) {
        if (downloadBox == null) return;
        downloadBox.setVisibility(View.VISIBLE);
        downloadLabel.setText(text);
        downloadCancel.setVisibility(cancellable ? View.VISIBLE : View.GONE);
    }

    private void hideDownloadBox() {
        if (downloadBox != null) downloadBox.setVisibility(View.GONE);
    }

    /**
     * 点击文件/图片/本地链接：先向电脑端预检（文件大小 + 本会话白名单），
     * 明确显示「允许下载」或「不允许下载」，用户确认后才开始下载。
     */
    private void preflightAndDownload(final String attachmentId, final String path, final String fallbackName) {
        if (activeDownloadId > 0) {
            Toast.makeText(this, "当前有下载任务进行中，请等待完成或先取消", Toast.LENGTH_SHORT).show();
            return;
        }
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        if (servers == null || servers.isEmpty()) {
            Toast.makeText(this, "未配置电脑地址", Toast.LENGTH_SHORT).show();
            return;
        }
        showDownloadBox("正在校验文件大小与下载许可…", false);
        new Thread(() -> {
            DshApi.FileInfo info = DshApi.fetchFileInfo(servers, token, source, sessionId, attachmentId, path);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (!info.ok) {
                    hideDownloadBox();
                    new MaterialAlertDialogBuilder(SessionDetailActivity.this)
                            .setTitle("无法校验下载")
                            .setMessage("没有开始下载：" + (TextUtils.isEmpty(info.error) ? "电脑端没有返回校验结果" : info.error))
                            .setPositiveButton("知道了", null)
                            .show();
                    return;
                }
                if (!info.allowed) {
                    hideDownloadBox();
                    String reason = TextUtils.isEmpty(info.error) ? "该文件不在本会话对话中" : info.error;
                    String code = TextUtils.isEmpty(info.code) ? "" : "\n校验码：" + info.code;
                    new MaterialAlertDialogBuilder(SessionDetailActivity.this)
                            .setTitle("不允许下载")
                            .setMessage("文件：" + (TextUtils.isEmpty(info.name) ? (fallbackName == null ? "未知" : fallbackName) : info.name)
                                    + "\n状态：未通过本会话白名单校验"
                                    + "\n原因：" + reason + code
                                    + "\n\n只有本会话对话中真实引用过的附件或文件才允许下载。")
                            .setPositiveButton("知道了", null)
                            .show();
                    return;
                }
                hideDownloadBox();
                String name = !TextUtils.isEmpty(info.name) ? info.name
                        : (!TextUtils.isEmpty(fallbackName) ? fallbackName
                        : (path != null ? fileNameFromRaw(path) : "download"));
                final String finalName = name;
                final long bytes = Math.max(0, info.bytes);
                String check = TextUtils.isEmpty(info.check) ? "已通过本会话白名单校验" : info.check;
                StringBuilder msg = new StringBuilder();
                msg.append("文件名：").append(finalName).append('\n');
                msg.append("大小：").append(formatFileSize(bytes)).append('\n');
                msg.append("下载前校验：允许下载（").append(check).append("）");
                if ("image".equals(info.kind)) msg.append("\n类型：图片");
                new MaterialAlertDialogBuilder(SessionDetailActivity.this)
                        .setTitle("确认下载")
                        .setMessage(msg.toString())
                        .setPositiveButton("下载", (d, w) -> {
                            try {
                                String url = DshApi.fileDownloadUrl(activeBase(), source, sessionId, attachmentId, path);
                                startDownload(url, finalName, bytes);
                            } catch (Exception e) {
                                Toast.makeText(SessionDetailActivity.this, "下载地址生成失败", Toast.LENGTH_SHORT).show();
                            }
                        })
                        .setNegativeButton("取消", null)
                        .show();
            });
        }, "dsh-file-info").start();
    }

    private void startDownload(String url, String name, long totalBytes) {
        if (android.os.Build.VERSION.SDK_INT < 29
                && ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            pendingDownloadUrl = url;
            pendingDownloadName = name;
            pendingDownloadBytes = totalBytes;
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE_DOWNLOAD);
            return;
        }
        performDownload(url, name, totalBytes);
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_STORAGE_DOWNLOAD) return;
        String url = pendingDownloadUrl;
        String name = pendingDownloadName;
        long totalBytes = pendingDownloadBytes;
        pendingDownloadUrl = null;
        pendingDownloadName = null;
        pendingDownloadBytes = 0;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED && url != null) {
            performDownload(url, name == null ? "download" : name, totalBytes);
        } else {
            Toast.makeText(this, "需要存储权限才能保存文件", Toast.LENGTH_SHORT).show();
        }
    }

    private void performDownload(String url, String name, long totalBytes) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm == null) {
                Toast.makeText(this, "系统下载服务不可用", Toast.LENGTH_SHORT).show();
                return;
            }
            String safe = name == null ? "download" : name.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_").trim();
            if (safe.isEmpty()) safe = "download";
            if (safe.length() > 120) safe = safe.substring(0, 100) + safe.substring(safe.length() - 20);
            String dest = "DSH_" + safe;
            try {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (new File(dir, dest).exists()) {
                    int dot = dest.lastIndexOf('.');
                    String stem = dot > 0 ? dest.substring(0, dot) : dest;
                    String ext = dot > 0 ? dest.substring(dot) : "";
                    dest = stem + "_" + System.currentTimeMillis() + ext;
                }
            } catch (Exception ignored) { }
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.addRequestHeader("Authorization", "Bearer " + prefs.token());
            request.setTitle(safe);
            request.setDescription("会话监视器文件下载");
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setMimeType("application/octet-stream");
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, dest);
            long id = dm.enqueue(request);
            if (id <= 0) throw new Exception("系统下载服务拒绝了下载请求");
            activeDownloadId = id;
            downloadTotalBytes = Math.max(0, totalBytes);
            downloadLastBytes = 0;
            downloadLastAt = SystemClock.elapsedRealtime();
            downloadSpeed = 0;
            downloadFileName = safe;
            downloadDest = dest;
            downloadStartedAt = SystemClock.elapsedRealtime();
            downloadDone = false;
            handler.removeCallbacks(downloadTick);
            showDownloadBox("已开始下载：" + safe, true);
            handler.postDelayed(downloadTick, 300);
            Toast.makeText(this, "开始下载：" + safe, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Toast.makeText(this, "下载失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()), Toast.LENGTH_LONG).show();
        }
    }

    private String downloadDest = "";

    private String formatSpeed(double bytesPerSec) {
        if (bytesPerSec < 0) bytesPerSec = 0;
        if (bytesPerSec < 1024) return String.format(Locale.getDefault(), "%.0f B/s", bytesPerSec);
        double kb = bytesPerSec / 1024.0;
        if (kb < 1024) return String.format(Locale.getDefault(), "%.1f KB/s", kb);
        return String.format(Locale.getDefault(), "%.2f MB/s", kb / 1024.0);
    }

    private String formatDuration(long ms) {
        if (ms < 60_000) return String.format(Locale.getDefault(), "%.1f 秒", ms / 1000.0);
        long sec = Math.round(ms / 1000.0);
        return (sec / 60) + " 分 " + (sec % 60) + " 秒";
    }

    private String downloadFailureReason(int reason) {
        switch (reason) {
            case DownloadManager.ERROR_INSUFFICIENT_SPACE: return "存储空间不足";
            case DownloadManager.ERROR_DEVICE_NOT_FOUND: return "存储设备不可用";
            case DownloadManager.ERROR_FILE_ALREADY_EXISTS: return "目标文件已存在";
            case DownloadManager.ERROR_FILE_ERROR: return "写入文件失败";
            case DownloadManager.ERROR_HTTP_DATA_ERROR: return "网络传输中断";
            case DownloadManager.ERROR_UNHANDLED_HTTP_CODE: return "电脑端返回了未处理的 HTTP 状态";
            case DownloadManager.ERROR_TOO_MANY_REDIRECTS: return "重定向过多";
            case DownloadManager.ERROR_CANNOT_RESUME: return "无法继续下载";
            default: return "未知错误（" + reason + "）";
        }
    }

    private void cancelActiveDownload() {
        if (activeDownloadId <= 0) return;
        final long id = activeDownloadId;
        try {
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm != null) dm.remove(id);
        } catch (Exception ignored) { }
        activeDownloadId = -1;
        downloadDone = true;
        handler.removeCallbacks(downloadTick);
        if (downloadCancel != null) downloadCancel.setVisibility(View.GONE);
        downloadLabel.setText("已取消下载：" + downloadFileName);
        handler.postDelayed(() -> {
            if (activeDownloadId <= 0 && downloadDone) hideDownloadBox();
        }, 2500);
    }

    private void pollDownload() {
        if (activeDownloadId <= 0) return;
        DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (dm == null) {
            activeDownloadId = -1;
            hideDownloadBox();
            return;
        }
        int status = -1;
        long bytes = 0;
        long total = downloadTotalBytes;
        int reason = 0;
        Cursor cursor = null;
        try {
            cursor = dm.query(new DownloadManager.Query().setFilterById(activeDownloadId));
            if (cursor != null && cursor.moveToFirst()) {
                int statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS);
                int bytesIdx = cursor.getColumnIndex(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR);
                int totalIdx = cursor.getColumnIndex(DownloadManager.COLUMN_TOTAL_SIZE_BYTES);
                int reasonIdx = cursor.getColumnIndex(DownloadManager.COLUMN_REASON);
                if (statusIdx >= 0) status = cursor.getInt(statusIdx);
                if (bytesIdx >= 0) bytes = cursor.getLong(bytesIdx);
                if (totalIdx >= 0) {
                    long t = cursor.getLong(totalIdx);
                    if (t > 0) total = t;
                }
                if (reasonIdx >= 0) reason = cursor.getInt(reasonIdx);
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) try { cursor.close(); } catch (Exception ignored) { }
        }
        if (total > 0) downloadTotalBytes = total;
        long now = SystemClock.elapsedRealtime();
        if (status == DownloadManager.STATUS_RUNNING) {
            long dt = now - downloadLastAt;
            if (downloadLastAt > 0 && dt >= 150) {
                long delta = bytes - downloadLastBytes;
                if (delta > 0) {
                    double inst = delta * 1000.0 / dt;
                    downloadSpeed = downloadSpeed <= 0 ? inst : (downloadSpeed * 0.55 + inst * 0.45);
                }
                downloadLastBytes = bytes;
                downloadLastAt = now;
            }
            int pct = total > 0 ? (int) Math.min(100, Math.max(0, bytes * 100 / total)) : -1;
            StringBuilder sb = new StringBuilder("下载中");
            if (pct >= 0) sb.append(" ").append(pct).append("%");
            sb.append(" · ").append(formatFileSize(bytes));
            if (total > 0) sb.append(" / ").append(formatFileSize(total));
            if (downloadSpeed > 0) sb.append(" · ").append(formatSpeed(downloadSpeed));
            else sb.append(" · 速度计算中…");
            downloadLabel.setText(sb.toString());
            handler.postDelayed(downloadTick, 400);
        } else if (status == DownloadManager.STATUS_PENDING || status == DownloadManager.STATUS_PAUSED) {
            downloadLabel.setText(status == DownloadManager.STATUS_PENDING
                    ? "等待开始下载… " + formatFileSize(bytes) + " / " + formatFileSize(total)
                    : "下载已暂停，等待网络恢复…");
            handler.postDelayed(downloadTick, 500);
        } else if (status == DownloadManager.STATUS_SUCCESSFUL) {
            long elapsed = Math.max(1, now - downloadStartedAt);
            double avg = total > 0 ? total * 1000.0 / elapsed : 0;
            String dest = downloadDest == null || downloadDest.isEmpty() ? downloadFileName : downloadDest;
            String text = "下载完成：Downloads/" + dest
                    + " · " + formatFileSize(total > 0 ? total : bytes)
                    + " · 用时 " + formatDuration(elapsed)
                    + (avg > 0 ? " · 平均 " + formatSpeed(avg) : "");
            downloadLabel.setText(text);
            downloadCancel.setVisibility(View.GONE);
            activeDownloadId = -1;
            downloadDone = true;
            Toast.makeText(this, "下载完成：" + downloadFileName, Toast.LENGTH_SHORT).show();
            handler.postDelayed(() -> {
                if (activeDownloadId <= 0 && downloadDone) hideDownloadBox();
            }, 8000);
        } else if (status == DownloadManager.STATUS_FAILED) {
            downloadLabel.setText("下载失败：" + downloadFailureReason(reason) + "（" + downloadFileName + "）");
            downloadCancel.setVisibility(View.GONE);
            activeDownloadId = -1;
            downloadDone = true;
            Toast.makeText(this, "下载失败：" + downloadFailureReason(reason), Toast.LENGTH_LONG).show();
            handler.postDelayed(() -> {
                if (activeDownloadId <= 0 && downloadDone) hideDownloadBox();
            }, 8000);
        } else {
            handler.postDelayed(downloadTick, 500);
        }
    }

    /* ---------------- 模型切换（与 DSH WebUI 同一会话模型） ---------------- */

    private void loadModels(boolean showDialog) {
        if (!"dsh".equals(source) || !prefs.isPaired()) return;
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        if (showDialog) btnModel.setText("模型：读取中…");
        new Thread(() -> {
            DshApi.ModelsResult result = DshApi.fetchModels(servers, token, source, sessionId);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                models = result;
                updateModelButton();
                if (showDialog) showModelsDialog();
            });
        }, "dsh-models").start();
    }

    private String modelDisplayName(DshApi.ModelSelection sel) {
        if (sel == null || TextUtils.isEmpty(sel.model)) return "未选择";
        if (models != null) {
            for (DshApi.ModelGroup g : models.groups) {
                for (DshApi.ModelChoice c : g.models) {
                    if (sel.provider.equals(c.providerId) && sel.model.equals(c.modelId)) {
                        String name = c.modelName;
                        if (!TextUtils.isEmpty(sel.reasoningEffort)) {
                            for (DshApi.ModelEffort e : c.efforts) {
                                if (sel.reasoningEffort.equals(e.id)) {
                                    name += " · " + e.name;
                                    break;
                                }
                            }
                        }
                        return name;
                    }
                }
            }
        }
        return sel.model + (TextUtils.isEmpty(sel.reasoningEffort) ? "" : " · " + sel.reasoningEffort);
    }

    private void updateModelButton() {
        if (btnModel == null) return;
        if (!"dsh".equals(source)) {
            btnModel.setVisibility(View.GONE);
            return;
        }
        String name = models != null ? modelDisplayName(models.current) : "读取中…";
        String suffix = models != null && !models.bridgeAvailable ? "（桥未运行）" : "";
        btnModel.setText("模型：" + name + suffix);
    }

    private void showModelsDialog() {
        if (models == null) return;
        if (!models.ok) {
            new MaterialAlertDialogBuilder(this)
                    .setTitle("切换模型")
                    .setMessage(models.error == null || models.error.isEmpty() ? "无法读取模型目录" : models.error)
                    .setPositiveButton("关闭", null)
                    .show();
            return;
        }
        if (!models.bridgeAvailable || models.groups.isEmpty()) {
            String message = "当前模型：" + modelDisplayName(models.current) + "\n\n"
                    + (models.error == null || models.error.isEmpty()
                    ? "需要在电脑端更新并重启 DSH 本地发送桥插件（bridge/dsh-plugin）后才能切换模型。"
                    : models.error);
            new MaterialAlertDialogBuilder(this)
                    .setTitle("切换模型")
                    .setMessage(message)
                    .setPositiveButton("刷新", (d, w) -> loadModels(true))
                    .setNegativeButton("关闭", null)
                    .show();
            return;
        }
        final List<DshApi.ModelChoice> choices = new ArrayList<>();
        for (DshApi.ModelGroup g : models.groups) for (DshApi.ModelChoice c : g.models) choices.add(c);
        if (choices.isEmpty()) {
            Toast.makeText(this, "没有可用模型", Toast.LENGTH_SHORT).show();
            return;
        }
        String[] labels = new String[choices.size()];
        int checked = -1;
        DshApi.ModelSelection cur = models.current;
        for (int i = 0; i < choices.size(); i++) {
            DshApi.ModelChoice c = choices.get(i);
            labels[i] = (c.providerName == null || c.providerName.equals(c.providerId) ? "" : c.providerName + " / ") + c.modelName;
            if (cur != null && cur.provider.equals(c.providerId) && cur.model.equals(c.modelId)) checked = i;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("选择模型（与电脑端当前会话同步）")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    dialog.dismiss();
                    chooseEffort(choices.get(which));
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void chooseEffort(final DshApi.ModelChoice choice) {
        if (choice.efforts == null || choice.efforts.isEmpty()) {
            selectModelChoice(choice, "");
            return;
        }
        String[] labels = new String[choice.efforts.size() + 1];
        labels[0] = TextUtils.isEmpty(choice.defaultEffort) ? "默认强度（自动）" : "默认强度（" + choice.defaultEffort + "）";
        int checked = 0;
        DshApi.ModelSelection cur = models == null ? null : models.current;
        for (int i = 0; i < choice.efforts.size(); i++) {
            DshApi.ModelEffort e = choice.efforts.get(i);
            labels[i + 1] = e.name;
            if (cur != null && cur.provider.equals(choice.providerId) && cur.model.equals(choice.modelId)
                    && cur.reasoningEffort.equals(e.id)) checked = i + 1;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("选择思考强度 · " + choice.modelName)
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    dialog.dismiss();
                    selectModelChoice(choice, which == 0 ? "" : choice.efforts.get(which - 1).id);
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void selectModelChoice(final DshApi.ModelChoice choice, final String effort) {
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        btnModel.setText("模型：切换中…");
        new Thread(() -> {
            DshApi.SelectModelResult result = DshApi.selectModel(servers, token, source, sessionId,
                    choice.providerId, choice.modelId, effort);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (result.ok) {
                    if (models == null) models = new DshApi.ModelsResult();
                    models.current = result.selected != null ? result.selected : new DshApi.ModelSelection();
                    if (result.selected == null) {
                        models.current.provider = choice.providerId;
                        models.current.model = choice.modelId;
                        models.current.reasoningEffort = effort;
                    }
                    updateModelButton();
                    Toast.makeText(this, "已切换到 " + modelDisplayName(models.current), Toast.LENGTH_SHORT).show();
                    lastSignature = "";
                    loadHistory();
                } else {
                    updateModelButton();
                    Toast.makeText(this, "切换失败：" + (result.error == null ? "未知错误" : result.error), Toast.LENGTH_LONG).show();
                }
            });
        }, "dsh-model-select").start();
    }
}
