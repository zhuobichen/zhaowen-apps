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

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 会话详情：Markdown 渲染的历史对话（仅用户与助手文字）、实时进展条、乐观发送回显。
 * 每 2 秒刷新最新一页与进展；顶部「加载更早消息」按 before 游标向前翻页。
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
    private MaterialButton btnSend;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean loadingHistory = new AtomicBoolean(false);
    private final AtomicBoolean loadingOlder = new AtomicBoolean(false);
    private final AtomicBoolean sending = new AtomicBoolean(false);

    private List<DshApi.HistoryMessage> latestMessages = new ArrayList<>();
    private final List<DshApi.HistoryMessage> olderMessages = new ArrayList<>();
    private final List<DshApi.HistoryMessage> serverPending = new ArrayList<>();
    private final List<LocalEcho> localEchoes = new ArrayList<>();
    private DshApi.Progress progress = null;
    private boolean olderLoaded = false;
    private boolean olderHasMore = false;
    private boolean latestMessagesHasMore = false;
    private String lastSignature = "";

    private static class LocalEcho {
        String text;
        long at;
        boolean accepted;
    }

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            loadHistory();
            handler.postDelayed(this, POLL_MS);
        }
    };

    private final Runnable progressTick = new Runnable() {
        @Override public void run() {
            if (progress != null) progressMeta.setText(buildProgressMeta(progress));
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
        applyHeader();

        findViewById(R.id.btnBack).setOnClickListener(v -> finish());
        btnSend.setOnClickListener(v -> sendMessage());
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
        handler.removeCallbacks(progressTick);
        handler.post(poll);
        handler.post(progressTick);
    }

    @Override protected void onPause() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(progressTick);
        super.onPause();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(poll);
        handler.removeCallbacks(progressTick);
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private List<DshApi.HistoryMessage> mergedMessages() {
        Map<String, DshApi.HistoryMessage> byId = new LinkedHashMap<>();
        for (DshApi.HistoryMessage m : olderMessages) byId.put(messageKey(m), m);
        for (DshApi.HistoryMessage m : latestMessages) byId.put(messageKey(m), m);

        List<String> userTexts = new ArrayList<>();
        for (DshApi.HistoryMessage m : byId.values()) {
            if ("user".equals(m.role)) userTexts.add(m.text.trim());
        }
        List<DshApi.HistoryMessage> pendingOut = new ArrayList<>();
        for (DshApi.HistoryMessage p : serverPending) {
            pendingOut.add(p);
            if ("user".equals(p.role)) userTexts.add(p.text.trim());
        }
        for (LocalEcho e : localEchoes) {
            if (userTexts.contains(e.text.trim())) continue;
            DshApi.HistoryMessage m = new DshApi.HistoryMessage();
            m.role = "user";
            m.text = e.text;
            m.at = e.at;
            m.seq = Long.MAX_VALUE;
            m.id = "local:" + e.at;
            m.pending = true;
            pendingOut.add(m);
        }
        List<DshApi.HistoryMessage> all = new ArrayList<>(byId.values());
        Collections.sort(all, Comparator.comparingLong(m -> m.seq > 0 ? m.seq : m.at));
        all.addAll(pendingOut);
        return all;
    }

    private static String messageKey(DshApi.HistoryMessage m) {
        if (!TextUtils.isEmpty(m.id)) return m.id;
        return m.seq + "|" + m.role + "|" + m.at;
    }

    private boolean hasOlder() {
        return olderLoaded ? olderHasMore : latestMessagesHasMore;
    }

    private void loadHistory() {
        if (!loadingHistory.compareAndSet(false, true)) return;
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        new Thread(() -> {
            DshApi.HistoryResult result = DshApi.fetchHistory(servers, token, source, sessionId, PAGE_SIZE);
            runOnUiThread(() -> {
                loadingHistory.set(false);
                if (isFinishing() || isDestroyed()) return;
                if (result.ok) {
                    if (!TextUtils.isEmpty(result.title)) titleText = result.title;
                    if (!TextUtils.isEmpty(result.workspace)) workspace = result.workspace;
                    applyHeader();
                    latestMessages = result.messages;
                    latestMessagesHasMore = result.hasMore;
                    serverPending.clear();
                    serverPending.addAll(result.pending);
                    progress = result.progress;
                    // 服务端已经有的消息（含待处理）→ 去掉对应本地回声
                    Set<String> serverUserTexts = new HashSet<>();
                    for (DshApi.HistoryMessage m : latestMessages) if ("user".equals(m.role)) serverUserTexts.add(m.text.trim());
                    for (DshApi.HistoryMessage m : serverPending) if ("user".equals(m.role)) serverUserTexts.add(m.text.trim());
                    for (DshApi.HistoryMessage m : olderMessages) if ("user".equals(m.role)) serverUserTexts.add(m.text.trim());
                    for (int i = localEchoes.size() - 1; i >= 0; i--) {
                        if (serverUserTexts.contains(localEchoes.get(i).text.trim())) localEchoes.remove(i);
                    }
                    if (olderLoaded) {
                        long boundary = latestMessages.isEmpty() ? Long.MAX_VALUE : (latestMessages.get(0).seq > 0 ? latestMessages.get(0).seq : Long.MAX_VALUE);
                        List<DshApi.HistoryMessage> kept = new ArrayList<>();
                        for (DshApi.HistoryMessage m : olderMessages) {
                            if (m.seq > 0 && m.seq < boundary) kept.add(m);
                        }
                        olderMessages.clear();
                        olderMessages.addAll(kept);
                    }
                    updateProgressUi();
                    renderHistory(mergedMessages(), hasOlder(), false);
                    banner.setVisibility(View.GONE);
                } else {
                    banner.setVisibility(View.VISIBLE);
                    banner.setText("历史对话读取失败：" + result.error);
                }
            });
        }, "dsh-history").start();
    }

    private void loadOlder() {
        List<DshApi.HistoryMessage> merged = mergedMessages();
        long oldestSeq = 0;
        for (DshApi.HistoryMessage m : merged) {
            if (m.seq > 0) {
                oldestSeq = m.seq;
                break;
            }
        }
        if (oldestSeq <= 0) return;
        if (!loadingOlder.compareAndSet(false, true)) return;
        final long beforeSeq = oldestSeq;
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        lastSignature = ""; // 让加载按钮进入“加载中”
        renderHistory(merged, hasOlder(), false);
        new Thread(() -> {
            DshApi.HistoryResult result = DshApi.fetchHistory(servers, token, source, sessionId, PAGE_SIZE, beforeSeq);
            runOnUiThread(() -> {
                loadingOlder.set(false);
                if (isFinishing() || isDestroyed()) return;
                if (result.ok) {
                    olderLoaded = true;
                    olderHasMore = result.hasMore;
                    List<DshApi.HistoryMessage> fetched = result.messages;
                    List<DshApi.HistoryMessage> combined = new ArrayList<>(fetched);
                    combined.addAll(olderMessages);
                    olderMessages.clear();
                    olderMessages.addAll(combined);
                    renderHistory(mergedMessages(), olderHasMore, true);
                    scroll.post(() -> scroll.scrollTo(0, 0));
                    banner.setVisibility(View.GONE);
                } else {
                    banner.setVisibility(View.VISIBLE);
                    banner.setText("加载更早消息失败：" + result.error);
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
        progressLabel.setTextColor(getColor(p.running ? R.color.accent : R.color.ink2));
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
        } else if (!p.lastEndReason.isEmpty()) {
            parts.add("上次：" + DshApi.kindLabel(p.lastEndReason));
        }
        if (p.lastEventAt > 0) parts.add("最后活动 " + DshApi.formatRelative(p.lastEventAt, now));
        String meta = TextUtils.join(" · ", parts);
        if (p.detail != null && !p.detail.isEmpty()) meta = meta + "\n" + p.detail;
        return meta;
    }

    private void renderHistory(List<DshApi.HistoryMessage> messages, boolean moreOlder, boolean scrollToTop) {
        StringBuilder sig = new StringBuilder();
        sig.append(moreOlder).append('|').append(loadingOlder.get()).append('|');
        for (DshApi.HistoryMessage m : messages) {
            sig.append(messageKey(m)).append('|').append(m.role).append('|').append(m.pending ? 'P' : 'D')
                    .append('|').append(m.text.hashCode()).append('\n');
        }
        if (sig.toString().equals(lastSignature)) return;
        lastSignature = sig.toString();

        View child = scroll.getChildAt(0);
        final boolean wasAtBottom = child == null || child.getBottom() - scroll.getScrollY() - scroll.getHeight() < dp(200);
        messageList.removeAllViews();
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
        scroll.post(() -> {
            if (scrollToTop) scroll.scrollTo(0, 0);
            else if (wasAtBottom) scroll.fullScroll(View.FOCUS_DOWN);
        });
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
                boolean local = m.id != null && m.id.startsWith("local:");
                LocalEcho echo = local ? findEcho(m.at) : null;
                label = echo != null && echo.accepted ? "我 · 已发送，等待对方接收…" : "我 · 发送中…";
            } else {
                label = "我";
            }
        } else {
            label = "助手";
        }
        if (m.at > 0 && !m.pending) label += " · " + fmt.format(new Date(m.at));
        who.setText(label);
        who.setTextColor(getColor(R.color.ink3));
        who.setTextSize(11);
        who.setGravity(mine ? Gravity.END : Gravity.START);
        wrap.addView(who);

        TextView body = new TextView(this);
        CharSequence rendered = MarkdownRenderer.render(this, m.text);
        body.setText(rendered);
        body.setTextSize(14.5f);
        body.setTextColor(getColor(R.color.ink));
        body.setLineSpacing(dp(2), 1.08f);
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
        messageList.addView(wrap);
    }

    private LocalEcho findEcho(long at) {
        for (LocalEcho e : localEchoes) if (e.at == at) return e;
        return null;
    }

    private void sendMessage() {
        final String text = input.getText().toString().trim();
        if (TextUtils.isEmpty(text)) return;
        if (!sending.compareAndSet(false, true)) return;
        btnSend.setEnabled(false);
        btnSend.setText("发送中…");
        final LocalEcho echo = new LocalEcho();
        echo.text = text;
        echo.at = System.currentTimeMillis();
        localEchoes.add(echo);
        input.setText("");
        lastSignature = "";
        renderHistory(mergedMessages(), hasOlder(), false);

        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        new Thread(() -> {
            DshApi.SendResult result = DshApi.send(servers, token, source, sessionId, text);
            runOnUiThread(() -> {
                sending.set(false);
                btnSend.setEnabled(true);
                btnSend.setText("发送");
                if (result.ok) {
                    echo.accepted = true;
                    lastSignature = "";
                    renderHistory(mergedMessages(), hasOlder(), false);
                    Toast.makeText(this, "已发送，等待助手回复", Toast.LENGTH_SHORT).show();
                    handler.postDelayed(this::loadHistory, 400);
                } else {
                    localEchoes.remove(echo);
                    input.setText(text);
                    lastSignature = "";
                    renderHistory(mergedMessages(), hasOlder(), false);
                    banner.setVisibility(View.VISIBLE);
                    banner.setText("发送失败：" + result.error);
                    Toast.makeText(this, "发送失败：" + result.error, Toast.LENGTH_LONG).show();
                }
            });
        }, "dsh-send").start();
    }
}
