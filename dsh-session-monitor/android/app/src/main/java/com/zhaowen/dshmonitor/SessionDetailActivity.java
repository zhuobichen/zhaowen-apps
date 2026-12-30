package com.zhaowen.dshmonitor;

import android.content.Intent;
import android.graphics.Typeface;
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
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 会话详情：只显示用户与助手的文字对话（工具调用/结果、推理与系统注入都由电脑端过滤），
 * 底部输入框把消息发送给对应会话。每 4 秒刷新一次，看到新回复。
 */
public class SessionDetailActivity extends AppCompatActivity {
    public static final String EXTRA_SOURCE = "source";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_WORKSPACE = "workspace";

    private static final long POLL_MS = 4000;

    private Prefs prefs;
    private String source;
    private String sessionId;
    private String workspace;
    private TextView titleView, subtitleView, banner;
    private LinearLayout messageList;
    private ScrollView scroll;
    private EditText input;
    private MaterialButton btnSend;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean loadingHistory = new AtomicBoolean(false);
    private final AtomicBoolean sending = new AtomicBoolean(false);
    private String lastSignature = "";
    private boolean firstRender = true;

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
        String title = intent.getStringExtra(EXTRA_TITLE);
        if (title == null || title.isEmpty()) title = sessionId.length() > 8 ? sessionId.substring(0, 8) : sessionId;

        titleView = findViewById(R.id.title);
        subtitleView = findViewById(R.id.subtitle);
        banner = findViewById(R.id.banner);
        messageList = findViewById(R.id.messageList);
        scroll = findViewById(R.id.historyScroll);
        input = findViewById(R.id.inputMessage);
        btnSend = findViewById(R.id.btnSend);
        titleView.setText(title);
        StringBuilder sub = new StringBuilder(DshApi.sourceLabel(source));
        if (!workspace.isEmpty()) sub.append(" · ").append(workspace);
        sub.append(" · 仅文字对话");
        subtitleView.setText(sub.toString());

        findViewById(R.id.btnBack).setOnClickListener(v -> finish());
        btnSend.setOnClickListener(v -> sendMessage());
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

    private void loadHistory() {
        if (!loadingHistory.compareAndSet(false, true)) return;
        final List<String> servers = prefs.serverList();
        final String token = prefs.token();
        new Thread(() -> {
            DshApi.HistoryResult result = DshApi.fetchHistory(servers, token, source, sessionId, 60);
            runOnUiThread(() -> {
                loadingHistory.set(false);
                if (result.ok) {
                    renderHistory(result.messages);
                    banner.setVisibility(View.GONE);
                } else {
                    banner.setVisibility(View.VISIBLE);
                    banner.setText("历史对话读取失败：" + result.error);
                }
            });
        }, "dsh-history").start();
    }

    private void renderHistory(List<DshApi.HistoryMessage> messages) {
        StringBuilder sig = new StringBuilder();
        for (DshApi.HistoryMessage m : messages) sig.append(m.id).append('|').append(m.role).append('|').append(m.text.hashCode()).append('\n');
        if (sig.toString().equals(lastSignature)) return;
        lastSignature = sig.toString();
        messageList.removeAllViews();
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
        scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        if (firstRender) firstRender = false;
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
