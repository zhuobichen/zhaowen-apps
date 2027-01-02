package com.zhaowen.dshmonitor;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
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

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.button.MaterialButton;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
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

    private static final long POLL_MS = 2000;
    private static final int PAGE_SIZE = 60;

    private Prefs prefs;
    private String source;
    private String sessionId;
    private String workspace;
    private String titleText;
    private TextView titleView, subtitleView, banner, progressLabel, progressMeta;
    private View progressBox;
    private LinearLayout messageList;
    private ScrollView scroll;
    private EditText input;
    private MaterialButton btnSend, btnNewHint;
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

    private static class LocalEcho {
        String requestId;
        String text;
        long at;
        String state = "sending";
        String error = "";
        String messageId = "";
    }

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
        applyHeader();
        btnSend.setOnClickListener(v -> sendMessage());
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
        sub.append(" · 每 2 秒刷新进展");
        subtitleView.setText(sub.toString());
    }

    @Override protected void onResume() {
        super.onResume();
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
        handler.post(poll);
        handler.post(tick);
        updateSendEnabled();
    }

    @Override protected void onPause() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
        super.onPause();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(tick);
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
            if (rpcIds.contains(rid) || msgIds.contains(rid)) localEchoes.remove(i);
        }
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
        TextView body = new TextView(this);
        CharSequence rendered = MarkdownRenderer.render(this, m.text);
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
        }
        body.setBackgroundResource(mine ? R.drawable.bg_bubble_user : R.drawable.bg_bubble_assistant);
        body.setPadding(dp(12), dp(9), dp(12), dp(9));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(3);
        body.setLayoutParams(lp);
        body.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * (mine ? 0.86f : 0.94f)));
        wrap.addView(body);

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

    private void retryEcho(String requestId) {
        String text = null;
        for (int i = localEchoes.size() - 1; i >= 0; i--) {
            if (requestId.equals(localEchoes.get(i).requestId)) {
                text = localEchoes.get(i).text;
                localEchoes.remove(i);
            }
        }
        lastSignature = "";
        renderHistory(mergedMessages(), hasOlder(), false, false);
        if (text == null) return;
        if (!isFresh()) {
            showBanner(true, staleText());
            return;
        }
        if (!sending.compareAndSet(false, true)) return;
        startSend(text);
    }

    private void sendMessage() {
        final String text = input.getText().toString().trim();
        if (TextUtils.isEmpty(text)) return;
        if (!isFresh()) {
            showBanner(true, staleText());
            Toast.makeText(this, "数据已过期，已暂停发送；请等同步恢复或重新配对", Toast.LENGTH_LONG).show();
            return;
        }
        if (!sending.compareAndSet(false, true)) return;
        // 只清空本次提交的文字；之后用户新输入的草稿不会被失败结果覆盖
        input.setText("");
        startSend(text);
    }

    private void startSend(final String text) {
        updateSendEnabled();
        btnSend.setText("发送中…");
        final String requestId = UUID.randomUUID().toString();
        final LocalEcho echo = new LocalEcho();
        echo.requestId = requestId;
        echo.text = text;
        echo.at = System.currentTimeMillis();
        echo.state = "sending";
        localEchoes.add(echo);
        lastSignature = "";
        renderHistory(mergedMessages(), hasOlder(), false, false);

        final List<String> serverList = prefs.serverList();
        final String base = prefs.activeServer().isEmpty()
                ? (serverList.isEmpty() ? "" : serverList.get(0))
                : prefs.activeServer();
        final String token = prefs.token();
        new Thread(() -> {
            DshApi.SendResult result = DshApi.send(base, token, source, sessionId, text, requestId);
            runOnUiThread(() -> {
                sending.set(false);
                if (isFinishing() || isDestroyed()) return;
                if (result.ok) {
                    echo.state = result.state.isEmpty() ? "queued" : result.state;
                    echo.messageId = result.messageId;
                    if (!bannerIsStale) {
                        bannerIsStale = false;
                        banner.setVisibility(View.GONE);
                    }
                    String msg = "queued".equals(echo.state) ? "已进入会话队列（已排队）"
                            : "已提交，等待历史确认送达";
                    Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    handler.postDelayed(this::loadHistory, 500);
                } else {
                    echo.state = "unknown".equals(result.state) ? "unknown" : "failed";
                    echo.error = result.error;
                    if (isFresh()) {
                        showBanner(false, ("unknown".equals(echo.state) ? "投递结果未知：" : "发送失败：") + result.error
                                + ("unknown".equals(echo.state) ? "（未自动重发，可稍后看历史或手动重试）" : ""));
                    }
                    Toast.makeText(this, "unknown".equals(echo.state) ? "投递结果未知，未自动重发" : "发送失败：" + result.error, Toast.LENGTH_LONG).show();
                }
                updateSendEnabled();
                lastSignature = "";
                renderHistory(mergedMessages(), hasOlder(), false, false);
            });
        }, "dsh-send").start();
    }
}
