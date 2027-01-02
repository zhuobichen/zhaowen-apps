package com.zhaowen.dshmonitor;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.appcompat.widget.SwitchCompat;
import androidx.core.content.ContextCompat;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

public class MainActivity extends AppCompatActivity {
    private Prefs prefs;
    private TextView pill, banner, countRunning, countDone, footInfo, tabDsh, tabCodex;
    private LinearLayout listRunning, listDone;
    private String activeSource = "dsh";
    private final Set<String> collapsedGroups = new HashSet<>();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Runnable> tickers = new ArrayList<>();
    private String renderedSignature = "";

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            for (Runnable r : tickers) {
                try { r.run(); } catch (Exception ignored) { }
            }
            refreshHeader();
            handler.postDelayed(this, 1000);
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);
        pill = findViewById(R.id.pill);
        banner = findViewById(R.id.banner);
        countRunning = findViewById(R.id.countRunning);
        countDone = findViewById(R.id.countDone);
        listRunning = findViewById(R.id.listRunning);
        listDone = findViewById(R.id.listDone);
        footInfo = findViewById(R.id.footInfo);
        tabDsh = findViewById(R.id.tabDsh);
        tabCodex = findViewById(R.id.tabCodex);
        activeSource = prefs.sourceTab();
        tabDsh.setOnClickListener(v -> switchSource("dsh"));
        tabCodex.setOnClickListener(v -> switchSource("codex"));
        findViewById(R.id.btnSettings).setOnClickListener(v -> showSettings());
        requestNotificationPermission();
        ensureService();
        handler.post(tick);
    }

    @Override protected void onResume() {
        super.onResume();
        ensureService();
        renderedSignature = "";
        renderSnapshot(true);
        refreshHeader();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(tick);
        super.onDestroy();
    }

    private void switchSource(String source) {
        if (source == null || source.equals(activeSource)) return;
        activeSource = "codex".equals(source) ? "codex" : "dsh";
        prefs.setSourceTab(activeSource);
        renderedSignature = "";
        refreshHeader();
        renderSnapshot(true);
    }

    private boolean isSource(String source) {
        return "codex".equals(source) ? "codex".equals(activeSource) : !"codex".equals(activeSource);
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
        }
    }

    private void ensureService() {
        if (!prefs.monitorEnabled()) return;
        try {
            ContextCompat.startForegroundService(this, new Intent(this, MonitorService.class));
        } catch (Exception ignored) {
            /* 系统限制时退化为打开页面才刷新 */
        }
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private static String hostOf(String url) {
        if (url == null || url.isEmpty()) return "";
        try { return new URL(url).getHost(); } catch (Exception e) { return url; }
    }

    private boolean isConnectedNow() {
        long okAt = prefs.lastOkAt();
        return okAt > 0 && System.currentTimeMillis() - okAt < 15000 && prefs.lastError().isEmpty();
    }

    private void refreshHeader() {
        long now = System.currentTimeMillis();
        String snapshot = prefs.lastSnapshot();
        int runningCount = 0;
        int dshTotal = 0;
        int codexTotal = 0;
        try {
            if (!snapshot.isEmpty()) {
                JSONObject root = new JSONObject(snapshot);
                JSONArray all = root.optJSONArray("sessions");
                if (all != null) {
                    for (int i = 0; i < all.length(); i++) {
                        JSONObject o = all.getJSONObject(i);
                        String src = o.optString("source", "dsh");
                        if ("codex".equals(src)) codexTotal++;
                        else dshTotal++;
                        if (isSource(src) && "running".equals(o.optString("status", "idle"))) runningCount++;
                    }
                } else {
                    JSONArray run = root.optJSONArray("running");
                    if (run != null) {
                        for (int i = 0; i < run.length(); i++) {
                            JSONObject o = run.getJSONObject(i);
                            String src = o.optString("source", "dsh");
                            if ("codex".equals(src)) codexTotal++;
                            else dshTotal++;
                            if (isSource(src)) runningCount++;
                        }
                    }
                }
            }
        } catch (Exception ignored) { }
        tabDsh.setText(activeSource.equals("dsh") ? "DSH · " + dshTotal : "DSH · " + dshTotal);
        tabCodex.setText("Codex · " + codexTotal);
        tabDsh.setBackgroundResource(activeSource.equals("dsh") ? R.drawable.bg_pill_active : R.drawable.bg_pill_idle);
        tabCodex.setBackgroundResource(activeSource.equals("codex") ? R.drawable.bg_pill_active : R.drawable.bg_pill_idle);
        tabDsh.setTextColor(getColor(activeSource.equals("dsh") ? R.color.accentInk : R.color.ink2));
        tabCodex.setTextColor(getColor(activeSource.equals("codex") ? R.color.accentInk : R.color.ink2));

        boolean connected = isConnectedNow();
        String error = prefs.lastError();
        if (!error.isEmpty()) {
            banner.setVisibility(View.VISIBLE);
            banner.setText("连接不上电脑：" + error + "\n请确认电脑上的服务在运行、手机和电脑在同一 Wi-Fi 或都开着 Tailscale");
        } else {
            banner.setVisibility(View.GONE);
        }

        if (!connected) {
            pill.setText(error.isEmpty() ? "连接中…" : "未连接");
            pill.setBackgroundResource(R.drawable.bg_pill_idle);
            pill.setTextColor(getColor(error.isEmpty() ? R.color.ink2 : R.color.warn));
        } else if (runningCount > 0) {
            pill.setText(runningCount + " 个运行中");
            pill.setBackgroundResource(R.drawable.bg_pill_active);
            pill.setTextColor(getColor(R.color.accentInk));
        } else {
            pill.setText("全部空闲");
            pill.setBackgroundResource(R.drawable.bg_pill_idle);
            pill.setTextColor(getColor(R.color.ink2));
        }
        String server = prefs.activeServer();
        footInfo.setText(connected && !server.isEmpty()
                ? "每 4 秒同步 · 可查看与发送 · 来自 " + hostOf(server)
                : "每 4 秒同步 · 只连你自己的电脑");
        renderSnapshot(false);
    }

    private void renderSnapshot(boolean force) {
        String snapshot = prefs.lastSnapshot();
        boolean connected = isConnectedNow();
        String signature = snapshot + "|" + connected + "|" + prefs.lastError();
        if (!force && signature.equals(renderedSignature)) return;
        renderedSignature = signature;
        tickers.clear();
        listRunning.removeAllViews();
        listDone.removeAllViews();

        if (snapshot.isEmpty()) {
            listRunning.addView(emptyText(connected ? "正在读取会话…" : "还没有连上电脑。先在设置里填好地址和令牌。"));
            listDone.addView(emptyText("暂无最近完成的会话。"));
            countRunning.setText("0");
            countDone.setText("0");
            return;
        }

        try {
            JSONObject root = new JSONObject(snapshot);
            JSONArray allArr = root.optJSONArray("sessions");
            List<JSONObject> all = new ArrayList<>();
            if (allArr != null) {
                for (int i = 0; i < allArr.length(); i++) all.add(allArr.getJSONObject(i));
            }
            if (all.isEmpty()) {
                // 兼容旧版电脑端：没有 sessions 时用 running + completed 拼
                JSONArray run = root.optJSONArray("running");
                JSONArray done = root.optJSONArray("completed");
                if (run != null) {
                    for (int i = 0; i < run.length(); i++) {
                        JSONObject o = run.getJSONObject(i);
                        o.put("status", "running");
                        all.add(o);
                    }
                }
                if (done != null) {
                    for (int i = 0; i < done.length(); i++) {
                        JSONObject o = done.getJSONObject(i);
                        o.put("status", "completed");
                        all.add(o);
                    }
                }
            }
            List<JSONObject> runningItems = new ArrayList<>();
            List<JSONObject> otherItems = new ArrayList<>();
            for (JSONObject o : all) {
                if (!isSource(o.optString("source", "dsh"))) continue;
                if ("running".equals(o.optString("status", "idle"))) runningItems.add(o);
                else otherItems.add(o);
            }
            // 最新的对话排前面
            Collections.sort(runningItems, (a, b) -> Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0)));
            Collections.sort(otherItems, (a, b) -> Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0)));
            int rc = runningItems.size();
            int dc = otherItems.size();
            countRunning.setText(String.valueOf(rc));
            countDone.setText(String.valueOf(dc));

            if (rc == 0) {
                listRunning.addView(emptyText("没有正在运行的会话。"));
            } else {
                for (JSONObject o : runningItems) addRunningRow(o);
            }
            if (dc == 0) {
                listDone.addView(emptyText(activeSource.equals("codex")
                        ? "还没有检测到 Codex 会话。\nCodex 产生会话后（~/.codex/sessions）会自动出现在这里。"
                        : "暂无其它会话。"));
            } else {
                // 按工作区分组：组内按最新活动倒序，工作区按组内最新时间倒序
                Map<String, List<JSONObject>> groups = new LinkedHashMap<>();
                for (JSONObject o : otherItems) {
                    String ws = o.optString("workspace", "");
                    if (ws.isEmpty()) ws = "未分组";
                    List<JSONObject> bucket = groups.get(ws);
                    if (bucket == null) {
                        bucket = new ArrayList<>();
                        groups.put(ws, bucket);
                    }
                    bucket.add(o);
                }
                List<Map.Entry<String, List<JSONObject>>> entries = new ArrayList<>(groups.entrySet());
                for (Map.Entry<String, List<JSONObject>> entry : entries) {
                    Collections.sort(entry.getValue(), (a, b) -> Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0)));
                }
                Collections.sort(entries, (a, b) -> {
                    long ma = a.getValue().isEmpty() ? 0 : a.getValue().get(0).optLong("lastActivityAt", 0);
                    long mb = b.getValue().isEmpty() ? 0 : b.getValue().get(0).optLong("lastActivityAt", 0);
                    return Long.compare(mb, ma);
                });
                for (Map.Entry<String, List<JSONObject>> entry : entries) {
                    String ws = entry.getKey();
                    List<JSONObject> items = entry.getValue();
                    String key = activeSource + ":" + ws;
                    boolean collapsed = collapsedGroups.contains(key);
                    addWorkspaceHeader(ws, items.size(), key, collapsed);
                    if (collapsed) continue;
                    int limit = Math.min(items.size(), 200);
                    for (int i = 0; i < limit; i++) addSessionRow(items.get(i), true);
                }
            }
        } catch (Exception e) {
            listRunning.addView(emptyText("数据解析失败，等待下一次同步…"));
        }
    }

    private TextView emptyText(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(getColor(R.color.ink3));
        tv.setTextSize(13);
        tv.setPadding(dp(14), dp(16), dp(14), dp(18));
        return tv;
    }

    private TextView glyph(String ch, int colorRes) {
        TextView tv = new TextView(this);
        tv.setText(ch);
        tv.setTextColor(getColor(colorRes));
        tv.setTextSize(14);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(0, dp(1), 0, 0);
        return tv;
    }

    private void addRunningRow(JSONObject o) {
        View row = LayoutInflater.from(this).inflate(R.layout.item_session, listRunning, false);
        TextView glyph = row.findViewById(R.id.glyph);
        TextView title = row.findViewById(R.id.title);
        TextView meta = row.findViewById(R.id.meta);
        TextView side = row.findViewById(R.id.side);
        glyph.setText("●");
        glyph.setTextColor(getColor(R.color.accent));
        String source = o.optString("source", "dsh");
        String sessionId = o.optString("sessionId", "");
        String sessionTitle = o.optString("title", "未命名会话");
        title.setText(sessionTitle);

        final String workspace = o.optString("workspace", "");
        long since = o.optLong("runningSince", 0);
        long lastActivity = o.optLong("lastActivityAt", 0);
        final int children = o.optInt("childrenCount", 0);
        final int runningChildren = o.optInt("runningChildren", 0);
        Runnable ticker = () -> {
            long now = System.currentTimeMillis();
            side.setText(DshApi.formatClock(now - since));
            StringBuilder sb = new StringBuilder();
            sb.append(DshApi.sourceLabel(source));
            if (!workspace.isEmpty()) sb.append(" · ").append(workspace);
            if (lastActivity > 0) sb.append(" · 最后活动 ").append(DshApi.formatRelative(lastActivity, now));
            if (lastActivity > 0 && now - lastActivity > 5 * 60 * 1000L) sb.append(" · 较久无新动静");
            if (children > 0) {
                sb.append(" · 含 ").append(children).append(" 个子代理");
                if (runningChildren > 0) sb.append("（").append(runningChildren).append(" 个运行中）");
            }
            meta.setText(sb.toString());
        };
        ticker.run();
        tickers.add(ticker);
        row.setOnClickListener(v -> openSession(source, sessionId, sessionTitle, workspace));
        listRunning.addView(row);
    }

    private void addWorkspaceHeader(String workspace, int count, String key, boolean collapsed) {
        TextView header = new TextView(this);
        header.setText((collapsed ? "▸  " : "▾  ") + workspace + "   ·   " + count);
        header.setTextSize(12.5f);
        header.setTypeface(Typeface.DEFAULT_BOLD);
        header.setTextColor(getColor(R.color.ink2));
        header.setPadding(dp(14), dp(11), dp(14), dp(6));
        header.setBackgroundColor(0x0F231D15);
        header.setClickable(true);
        header.setOnClickListener(v -> {
            if (collapsedGroups.contains(key)) collapsedGroups.remove(key);
            else collapsedGroups.add(key);
            renderedSignature = "";
            renderSnapshot(true);
        });
        listDone.addView(header);
    }

    /** 全部未归档会话里的非运行中项：最近完成 / 空闲 */
    private void addSessionRow(JSONObject o, boolean hideWorkspace) {
        View row = LayoutInflater.from(this).inflate(R.layout.item_session, listDone, false);
        TextView glyph = row.findViewById(R.id.glyph);
        TextView title = row.findViewById(R.id.title);
        TextView meta = row.findViewById(R.id.meta);
        TextView side = row.findViewById(R.id.side);
        String status = o.optString("status", "idle");
        String reason = o.optString("reason", "");
        if ("completed".equals(status)) {
            if ("error".equals(reason)) {
                glyph.setText("✕");
                glyph.setTextColor(getColor(R.color.bad));
            } else if ("aborted".equals(reason) || "interrupted".equals(reason)) {
                glyph.setText("!");
                glyph.setTextColor(getColor(R.color.warn));
            } else {
                glyph.setText("✓");
                glyph.setTextColor(getColor(R.color.ok));
            }
        } else {
            glyph.setText("·");
            glyph.setTextColor(getColor(R.color.ink3));
        }
        String source = o.optString("source", "dsh");
        String sessionId = o.optString("sessionId", "");
        String sessionTitle = o.optString("title", "未命名会话");
        title.setText(sessionTitle);
        side.setText("");

        final String workspace = o.optString("workspace", "");
        final String finalStatus = status;
        long endedAt = o.optLong("endedAt", 0);
        long lastActivity = o.optLong("lastActivityAt", 0);
        boolean hasDuration = o.has("durationMs") && !o.isNull("durationMs");
        long duration = o.optLong("durationMs", 0);
        String kindLabel = DshApi.kindLabel(reason);
        final int children = o.optInt("childrenCount", 0);
        final int runningChildren = o.optInt("runningChildren", 0);
        Runnable ticker = () -> {
            long now = System.currentTimeMillis();
            StringBuilder sb = new StringBuilder();
            if (!hideWorkspace) {
                sb.append(DshApi.sourceLabel(source));
                if (!workspace.isEmpty()) sb.append(" · ").append(workspace);
            }
            if ("completed".equals(finalStatus) && endedAt > 0) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append(DshApi.formatRelative(endedAt, now)).append("完成");
                if (hasDuration) sb.append(" · 用时 ").append(DshApi.formatDuration(duration));
                if (!"completed".equals(reason) && !reason.isEmpty()) sb.append(" · ").append(kindLabel);
            } else if (lastActivity > 0) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append("最后活动 ").append(DshApi.formatRelative(lastActivity, now));
            }
            if (children > 0) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append("含 ").append(children).append(" 个子代理");
                if (runningChildren > 0) sb.append("（").append(runningChildren).append(" 个运行中）");
            }
            meta.setText(sb.toString());
        };
        ticker.run();
        tickers.add(ticker);
        row.setOnClickListener(v -> openSession(source, sessionId, sessionTitle, workspace));
        listDone.addView(row);
    }

    private void openSession(String source, String sessionId, String title, String workspace) {
        if (sessionId == null || sessionId.isEmpty()) return;
        Intent intent = new Intent(this, SessionDetailActivity.class);
        intent.putExtra(SessionDetailActivity.EXTRA_SOURCE, source);
        intent.putExtra(SessionDetailActivity.EXTRA_SESSION_ID, sessionId);
        intent.putExtra(SessionDetailActivity.EXTRA_TITLE, title);
        intent.putExtra(SessionDetailActivity.EXTRA_WORKSPACE, workspace);
        startActivity(intent);
    }

    private void openBatterySettings() {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                Toast.makeText(this, "请到系统设置 → 电池 → 允许本应用后台运行", Toast.LENGTH_LONG).show();
            }
        }
    }

    private static String parseServersText(String raw) {
        List<String> out = new ArrayList<>();
        if (raw != null) {
            for (String part : raw.split("[\\s,，]+")) {
                String s = part.trim();
                if (s.isEmpty()) continue;
                while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
                if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
                if (!out.contains(s)) out.add(s);
            }
        }
        StringBuilder sb = new StringBuilder();
        for (String s : out) {
            if (sb.length() > 0) sb.append("\n");
            sb.append(s);
        }
        return sb.toString();
    }

    private void showSettings() {
        View view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null);
        EditText editServers = view.findViewById(R.id.editServers);
        EditText editToken = view.findViewById(R.id.editToken);
        SwitchCompat switchMonitor = view.findViewById(R.id.switchMonitor);
        MaterialButton btnTest = view.findViewById(R.id.btnTest);
        MaterialButton btnBattery = view.findViewById(R.id.btnBattery);
        MaterialButton btnSave = view.findViewById(R.id.btnSave);
        editServers.setText(prefs.serversRaw());
        editToken.setText(prefs.token());
        switchMonitor.setChecked(prefs.monitorEnabled());

        AlertDialog dialog = new MaterialAlertDialogBuilder(this).setView(view).create();

        btnTest.setOnClickListener(v -> {
            String servers = parseServersText(editServers.getText().toString());
            String token = editToken.getText().toString().trim();
            List<String> list = new ArrayList<>();
            for (String s : servers.split("\n")) if (!s.isEmpty()) list.add(s);
            btnTest.setEnabled(false);
            btnTest.setText("测试中…");
            new Thread(() -> {
                DshApi.Result result = DshApi.fetch(list, token);
                runOnUiThread(() -> {
                    btnTest.setEnabled(true);
                    btnTest.setText("测试连接");
                    if (result.ok) {
                        DshApi.Snapshot snap = result.snapshot;
                        if (snap != null && snap.loading) {
                            Toast.makeText(this, "连接成功 · 电脑正在读取会话", Toast.LENGTH_SHORT).show();
                        } else if (snap != null) {
                            Toast.makeText(this, "连接成功 · 运行中 " + snap.running.size() + " 个 · 来自 " + hostOf(snap.server), Toast.LENGTH_SHORT).show();
                        }
                    } else {
                        Toast.makeText(this, "连接失败：" + result.error, Toast.LENGTH_LONG).show();
                    }
                });
            }).start();
        });

        btnBattery.setOnClickListener(v -> openBatterySettings());

        btnSave.setOnClickListener(v -> {
            prefs.save(parseServersText(editServers.getText().toString()), editToken.getText().toString().trim());
            boolean enabled = switchMonitor.isChecked();
            prefs.setMonitorEnabled(enabled);
            prefs.setBaselineReady(false);
            if (enabled) ensureService();
            else stopService(new Intent(this, MonitorService.class));
            renderedSignature = "";
            dialog.dismiss();
            Toast.makeText(this, "已保存", Toast.LENGTH_SHORT).show();
            refreshHeader();
        });

        dialog.show();
    }
}
