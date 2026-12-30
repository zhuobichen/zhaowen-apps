package com.zhaowen.dshmonitor;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 会话详情：只显示用户与助手的文字对话（工具调用/结果、推理与系统注入都由电脑端过滤），
 * 初始加载最近 60 条；顶部「加载更早消息」按 before 游标向前翻页，能一直翻到会话开头。
 * 底部输入框把消息发送给对应会话；每 4 秒刷新最新一页。
 */
public class SessionDetailActivity extends AppCompatActivity {
    public static final String EXTRA_SOURCE = "source";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_WORKSPACE = "workspace";

    private static final long POLL_MS = 4000;
    private static final int PAGE_SIZE = 60;

    private Prefs prefs;
    private String source;
    private String sessionId;
    private String workspace;
    private String titleText;
    private TextView titleView, subtitleView, banner;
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
    private boolean olderLoaded = false;
    private boolean olderHasMore = false;
    private String lastSignature = "";

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            loadHistory();
            handler.postDelayed(this, POLL_MS);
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
        sub.append(" · 仅文字对话");
        subtitleView.setText(sub.toString());
    }

    @Override protected void onResume() {
        super.onResume();
        handler.removeCallbacks(poll);
        handler.post(poll);
    }

    @Override protected void onPause() {
        handler.removeCallbacks(poll);
        super.onPause();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(poll);
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private List<DshApi.HistoryMessage> mergedMessages() {
        Map<String, DshApi.HistoryMessage> byId = new LinkedHashMap<>();
        for (DshApi.HistoryMessage m : olderMessages) byId.put(messageKey(m), m);
        for (DshApi.HistoryMessage m : latestMessages) byId.put(messageKey(m), m);
        List<DshApi.HistoryMessage> all = new ArrayList<>(byId.values());
        Collections.sort(all, Comparator.comparingLong(m -> m.seq > 0 ? m.seq : m.at));
        return all;
    }

    private static String messageKey(DshApi.HistoryMessage m) {
        if (!TextUtils.isEmpty(m.id)) return m.id;
        return m.seq + "|" + m.role + "|" + m.at;
    }

    private boolean hasOlder() {
        return olderLoaded ? olderHasMore : latestMessagesHasMore;
    }

    private boolean latestMessagesHasMore = false;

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
                    if (olderLoaded) {
                        // 最新一页滚动后，把早先加载的旧消息限制在最新页之前，避免重复/错位。
                        long boundary = latestMessages.isEmpty() ? Long.MAX_VALUE : (latestMessages.get(0).seq > 0 ? latestMessages.get(0).seq : Long.MAX_VALUE);
                        List<DshApi.HistoryMessage> kept = new ArrayList<>();
                        for (DshApi.HistoryMessage m : olderMessages) {
                            if (m.seq > 0 && m.seq < boundary) kept.add(m);
                        }
                        olderMessages.clear();
                        olderMessages.addAll(kept);
                    }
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
        if (!merged.isEmpty()) oldestSeq = merged.get(0).seq;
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
                    // 往旧消息列表头部追加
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

    private void renderHistory(List<DshApi.HistoryMessage> messages, boolean moreOlder, boolean scrollToTop) {
        StringBuilder sig = new StringBuilder();
        sig.append(moreOlder).append('|').append(loadingOlder.get()).append('|');
        for (DshApi.HistoryMessage m : messages) sig.append(messageKey(m)).append('|').append(m.role).append('|').append(m.text.hashCode()).append('\n');
        if (sig.toString().equals(lastSignature)) return;
        lastSignature = sig.toString();

        boolean wasAtBottom = true;
        View child = scroll.getChildAt(0);
        if (child != null) {
            wasAtBottom = child.getBottom() - scroll.getScrollY() - scroll.getHeight() < dp(180);
        }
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
            empty.setText("还没有可显示的文字对话。工具调用、推理过程和系统上下文不会显示。");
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
        wrap.setPadding(0, dp(3), 0, dp(3));

        TextView who = new TextView(this);
        String label = mine ? "我" : "助手";
        if (m.at > 0) label += " · " + fmt.format(new Date(m.at));
        who.setText(label);
        who.setTextColor(getColor(R.color.ink3));
        who.setTextSize(11);
        who.setGravity(mine ? Gravity.END : Gravity.START);
        wrap.addView(who);

        TextView body = new TextView(this);
        body.setText(m.text);
        body.setTextSize(14.5f);
        body.setTextColor(getColor(R.color.ink));
        body.setLineSpacing(dp(2), 1f);
        body.setTextIsSelectable(true);
        body.setBackgroundResource(mine ? R.drawable.bg_bubble_user : R.drawable.bg_bubble_assistant);
        body.setPadding(dp(12), dp(9), dp(12), dp(9));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(3);
        body.setLayoutParams(lp);
        body.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * 0.84f));
        wrap.addView(body);
        messageList.addView(wrap);
    }

    private void sendMessage() {
        final String text = input.getText().toString().trim();
        if (TextUtils.isEmpty(text)) return;
        if (!sending.compareAndSet(false, true)) return;
        btnSend.setEnabled(false);
        btnSend.setText("发送中…");
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        new Thread(() -> {
            DshApi.SendResult result = DshApi.send(servers, token, source, sessionId, text);
            runOnUiThread(() -> {
                sending.set(false);
                btnSend.setEnabled(true);
                btnSend.setText("发送");
                if (result.ok) {
                    input.setText("");
                    Toast.makeText(this, "已发送，等待助手回复", Toast.LENGTH_SHORT).show();
                    handler.postDelayed(this::loadHistory, 900);
                } else {
                    banner.setVisibility(View.VISIBLE);
                    banner.setText("发送失败：" + result.error);
                    Toast.makeText(this, "发送失败：" + result.error, Toast.LENGTH_LONG).show();
                }
            });
        }, "dsh-send").start();
    }
}
