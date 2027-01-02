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
import android.text.Editable;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.CheckBox;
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
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

public class MainActivity extends AppCompatActivity {
    public static final String EXTRA_SWITCH_COMPUTER = "switchComputerId";
    private Prefs prefs;
    private TextView pill, banner, countRunning, countDone, footInfo, tabDsh, tabCodex, balanceText;
    private LinearLayout listRunning, listDone;
    private EditText searchInput;
    private CheckBox chkAbnormal;
    private MaterialButton foldAll;
    private MaterialButton btnComputer;
    private String activeSource = "dsh";
    private final Set<String> filteredCollapsed = new HashSet<>();
    private final Set<String> collapsedGroups = new HashSet<>();
    private final Map<String, Integer> groupLimits = new HashMap<>();
    private String searchQuery = "";
    private boolean onlyAbnormal = false;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Runnable> tickers = new ArrayList<>();
    private String renderedSignature = "";
    private Boolean lastFresh = null;
    private boolean pairingDialogShowing = false;
    private boolean promptedOnce = false;
    private long lastBalanceFetch = 0;
    private static final int GROUP_PAGE = 50;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            for (Runnable r : tickers) {
                try { r.run(); } catch (Exception ignored) { }
            }
            maybeRefreshBalance();
            refreshHeader();
            handler.postDelayed(this, 1000);
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);
        applyIntentSwitch(getIntent());
        if (!SendStore.pending(this).isEmpty()) SendQueueService.start(this);
        pill = findViewById(R.id.pill);
        banner = findViewById(R.id.banner);
        countRunning = findViewById(R.id.countRunning);
        countDone = findViewById(R.id.countDone);
        foldAll = findViewById(R.id.foldAll);
        listRunning = findViewById(R.id.listRunning);
        listDone = findViewById(R.id.listDone);
        footInfo = findViewById(R.id.footInfo);
        tabDsh = findViewById(R.id.tabDsh);
        tabCodex = findViewById(R.id.tabCodex);
        btnComputer = findViewById(R.id.btnComputer);
        balanceText = findViewById(R.id.balanceText);
        searchInput = findViewById(R.id.searchInput);
        chkAbnormal = findViewById(R.id.chkAbnormal);
        activeSource = prefs.sourceTab();
        collapsedGroups.addAll(prefs.collapsedGroups());
        tabDsh.setOnClickListener(v -> switchSource("dsh"));
        tabCodex.setOnClickListener(v -> switchSource("codex"));
        findViewById(R.id.btnSettings).setOnClickListener(v -> showSettings());
        btnComputer.setOnClickListener(v -> showComputerSwitcher());
        banner.setOnClickListener(v -> {
            if (!prefs.isPaired() || prefs.lastError().contains("401") || prefs.lastError().contains("配对")) promptPairing(false);
        });
        searchInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
            @Override public void afterTextChanged(Editable s) {
                String next = s == null ? "" : s.toString().trim().toLowerCase(Locale.getDefault());
                if (next.equals(searchQuery)) return;
                searchQuery = next;
                filteredCollapsed.clear();
                groupLimits.clear();
                renderedSignature = "";
                renderSnapshot(true);
            }
        });
        chkAbnormal.setOnCheckedChangeListener((buttonView, isChecked) -> {
            if (onlyAbnormal == isChecked) return;
            onlyAbnormal = isChecked;
            groupLimits.clear();
            filteredCollapsed.clear();
            renderedSignature = "";
            renderSnapshot(true);
        });
        requestNotificationPermission();
        if (prefs.isPaired()) ensureService();
        handler.post(tick);
    }

    @Override protected void onResume() {
        super.onResume();
        lastBalanceFetch = 0;
        if (prefs.isPaired()) ensureService();
        else if (!promptedOnce) {
            promptedOnce = true;
            handler.postDelayed(() -> promptPairing(false), 350);
        }
        renderedSignature = "";
        renderSnapshot(true);
        refreshHeader();
        handler.removeCallbacks(tick);
        handler.post(tick);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        applyIntentSwitch(intent);
        lastFresh = null;
        lastBalanceFetch = 0;
        renderedSignature = "";
        if (prefs.isPaired()) ensureService();
        refreshHeader();
        renderSnapshot(true);
    }

    private void applyIntentSwitch(Intent intent) {
        if (intent == null) return;
        String cid = intent.getStringExtra(EXTRA_SWITCH_COMPUTER);
        if (cid != null && !cid.isEmpty()) {
            prefs.setActiveComputer(cid);
            intent.removeExtra(EXTRA_SWITCH_COMPUTER);
        }
    }

    @Override protected void onPause() {
        handler.removeCallbacks(tick);
        super.onPause();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacks(tick);
        super.onDestroy();
    }

    private void switchSource(String source) {
        if (source == null || source.equals(activeSource)) return;
        activeSource = "codex".equals(source) ? "codex" : "dsh";
        prefs.setSourceTab(activeSource);
        filteredCollapsed.clear();
        groupLimits.clear();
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
        if (!prefs.monitorEnabled() || !prefs.isPaired()) return;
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

    private static String clockText(long ts) {
        if (ts <= 0) return "--:--";
        return new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(ts));
    }

    private static String roleLabel(String role) {
        if ("read".equals(role)) return "可阅读（状态+历史对话）";
        if ("send".equals(role)) return "可发送（状态+历史+发消息）";
        return "监视（只看状态）";
    }

    private long snapshotScanAt(JSONObject root) {
        JSONObject scan = root == null ? null : root.optJSONObject("scan");
        return scan == null ? 0 : scan.optLong("lastSuccessAt", 0);
    }

    /** 最近一次成功同步且服务端扫描新鲜（15 秒内）。 */
    private boolean isFreshNow(JSONObject root) {
        if (!prefs.isPaired()) return false;
        long now = System.currentTimeMillis();
        if (prefs.lastOkAt() <= 0 || now - prefs.lastOkAt() > 15000) return false;
        if (!prefs.lastError().isEmpty()) return false;
        long scanAt = snapshotScanAt(root);
        if (scanAt > 0 && now - scanAt > 15000) return false;
        return true;
    }

    private boolean isFreshNowFromPrefs() {
        JSONObject root = null;
        try {
            String snapshot = prefs.lastSnapshot();
            if (!snapshot.isEmpty()) root = new JSONObject(snapshot);
        } catch (Exception ignored) { }
        return isFreshNow(root);
    }

    private void refreshHeader() {
        long now = System.currentTimeMillis();
        String snapshot = prefs.lastSnapshot();
        int dshTotal = 0;
        int codexTotal = 0;
        long scanAt = 0;
        try {
            if (!snapshot.isEmpty()) {
                JSONObject root = new JSONObject(snapshot);
                scanAt = snapshotScanAt(root);
                JSONArray all = root.optJSONArray("sessions");
                if (all != null) {
                    for (int i = 0; i < all.length(); i++) {
                        JSONObject o = all.getJSONObject(i);
                        if ("codex".equals(o.optString("source", "dsh"))) codexTotal++;
                        else dshTotal++;
                    }
                }
            }
        } catch (Exception ignored) { }
        tabDsh.setText("DSH · " + dshTotal);
        tabCodex.setText("Codex · " + codexTotal);
        tabDsh.setBackgroundResource(activeSource.equals("dsh") ? R.drawable.bg_pill_active : R.drawable.bg_pill_idle);
        tabCodex.setBackgroundResource(activeSource.equals("codex") ? R.drawable.bg_pill_active : R.drawable.bg_pill_idle);
        tabDsh.setTextColor(getColor(activeSource.equals("dsh") ? R.color.accentInk : R.color.ink2));
        tabCodex.setTextColor(getColor(activeSource.equals("codex") ? R.color.accentInk : R.color.ink2));
        tabDsh.setContentDescription("DSH 分区，共 " + dshTotal + " 个会话" + (activeSource.equals("dsh") ? "，已选中" : ""));
        tabCodex.setContentDescription("Codex 分区，共 " + codexTotal + " 个会话" + (activeSource.equals("codex") ? "，已选中" : ""));

        boolean paired = prefs.isPaired();
        boolean fresh = paired && isFreshNowFromPrefs();
        if (lastFresh == null || fresh != lastFresh) {
            lastFresh = fresh;
            renderedSignature = "";
        }
        String error = prefs.lastError();
        if (!paired) {
            banner.setVisibility(View.VISIBLE);
            banner.setText("这台手机还没有连接电脑。点这里输入电脑地址与一次性配对码配对。");
        } else if (!error.isEmpty()) {
            banner.setVisibility(View.VISIBLE);
            banner.setText("连接不上电脑：" + error + "\n请确认电脑上的服务在运行、手机和电脑在同一 Wi-Fi 或都开着 Tailscale");
        } else if (!fresh) {
            long shownAt = scanAt > 0 ? scanAt : prefs.lastOkAt();
            banner.setVisibility(View.VISIBLE);
            banner.setText(shownAt > 0
                    ? "数据停留在 " + clockText(shownAt) + "：电脑端扫描停滞或网络中断，已暂停发送。稍后会自动恢复。"
                    : "正在读取电脑上的会话数据…");
        } else {
            banner.setVisibility(View.GONE);
        }

        if (!paired) {
            pill.setText("未配对");
            pill.setBackgroundResource(R.drawable.bg_pill_idle);
            pill.setTextColor(getColor(R.color.ink2));
        } else if (fresh) {
            pill.setText("已同步 · " + clockText(scanAt > 0 ? scanAt : prefs.lastOkAt()));
            pill.setBackgroundResource(R.drawable.bg_sync);
            pill.setTextColor(getColor(R.color.teal));
        } else {
            long shownAt = scanAt > 0 ? scanAt : prefs.lastOkAt();
            pill.setText(shownAt > 0 ? "数据停留在 " + clockText(shownAt) : "正在读取…");
            pill.setBackgroundResource(R.drawable.bg_pill_idle);
            pill.setTextColor(getColor(R.color.warn));
        }
        String server = prefs.activeServer();
        String serverName = prefs.serverName();
        footInfo.setText(!paired
                ? "配对后用独立凭据连接，可在电脑端逐台授权与撤销"
                : (fresh && !server.isEmpty()
                    ? "每 4 秒同步 · " + (serverName.isEmpty() ? hostOf(server) : serverName) + " · " + roleLabel(prefs.deviceRole())
                    : "每 4 秒同步 · " + (serverName.isEmpty() ? hostOf(server) : serverName)));
        int computerCount = prefs.computers().size();
        String computerLabel = !paired ? "未连接" : (serverName.isEmpty() ? hostOf(server) : serverName);
        btnComputer.setText("电脑：" + computerLabel + (computerCount > 1 ? "（共 " + computerCount + " 台）" : "") + " ▾");
        updateBalanceUi();
        renderSnapshot(false);
    }

    private static String ageText(long ms) {
        long minutes = Math.round(Math.max(0, ms) / 60_000.0);
        if (minutes < 1) return "刚刚";
        if (minutes < 60) return minutes + " 分钟前";
        long hours = Math.round(minutes / 60.0);
        if (hours < 48) return hours + " 小时前";
        return Math.round(hours / 24.0) + " 天前";
    }

    private void updateBalanceUi() {
        if (balanceText == null) return;
        if (!prefs.isPaired()) {
            balanceText.setVisibility(View.GONE);
            return;
        }
        String raw = prefs.balanceJson();
        if (raw == null || raw.trim().isEmpty()) {
            balanceText.setVisibility(View.GONE);
            return;
        }
        try {
            JSONObject b = new JSONObject(raw);
            boolean available = b.optBoolean("available", false);
            String line = b.optString("line", "");
            if (available) {
                String amount = b.optString("amount", "");
                long at = b.optLong("atMs", 0);
                line = "DeepSeek 余额 " + amount + (at > 0 ? " · " + ageText(System.currentTimeMillis() - at) : "");
                balanceText.setTextColor(getColor(R.color.teal));
            } else {
                if (line.isEmpty()) line = "DeepSeek 余额未读取（电脑端需安装 DSH 余额插件）";
                balanceText.setTextColor(getColor(R.color.ink2));
            }
            if (prefs.computers().size() > 1 && !prefs.serverName().isEmpty()) line += " · " + prefs.serverName();
            balanceText.setText(line);
            balanceText.setVisibility(View.VISIBLE);
        } catch (Exception e) {
            balanceText.setVisibility(View.GONE);
        }
    }

    private void maybeRefreshBalance() {
        if (!prefs.isPaired()) return;
        long now = System.currentTimeMillis();
        if (now - lastBalanceFetch < 15000) return;
        lastBalanceFetch = now;
        final String cid = prefs.activeComputerId();
        String base = prefs.activeServer();
        if (base == null || base.isEmpty()) {
            List<String> servers = prefs.serverList();
            base = servers.isEmpty() ? "" : servers.get(0);
        }
        final String finalBase = base == null ? "" : base;
        final String token = prefs.token();
        if (cid.isEmpty() || finalBase.isEmpty() || token.isEmpty()) return;
        new Thread(() -> {
            DshApi.BalanceResult b = DshApi.fetchBalance(finalBase, token);
            if (!b.ok) return;
            try {
                JSONObject o = new JSONObject();
                o.put("available", b.available);
                o.put("kind", b.kind == null ? "" : b.kind);
                o.put("amount", b.amount == null ? "" : b.amount);
                o.put("atMs", b.atMs);
                o.put("note", b.note == null ? "" : b.note);
                o.put("line", b.line == null ? "" : b.line);
                o.put("fetchedAt", System.currentTimeMillis());
                prefs.setComputerBalanceJson(cid, o.toString());
            } catch (Exception ignored) { }
        }, "dsh-balance").start();
    }

    private void showComputerSwitcher() {
        final List<Prefs.Computer> list = prefs.computers();
        if (list.isEmpty()) {
            promptPairing(false);
            return;
        }
        final String activeId = prefs.activeComputerId();
        String[] labels = new String[list.size()];
        int checked = 0;
        for (int i = 0; i < list.size(); i++) {
            Prefs.Computer c = list.get(i);
            String base = c.activeServer == null ? "" : c.activeServer;
            if (base.isEmpty()) {
                List<String> urls = prefs.serverList(c);
                base = urls.isEmpty() ? "" : urls.get(0);
            }
            labels[i] = (c.id.equals(activeId) ? "● " : "○ ") + (c.serverName.isEmpty() ? hostOf(base) : c.serverName)
                    + " · " + roleLabel(c.role) + " · " + hostOf(base);
            if (c.id.equals(activeId)) checked = i;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("切换电脑（后台同时监控全部 " + list.size() + " 台）")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    dialog.dismiss();
                    if (which < 0 || which >= list.size()) return;
                    Prefs.Computer c = list.get(which);
                    prefs.setActiveComputer(c.id);
                    lastFresh = null;
                    lastBalanceFetch = 0;
                    renderedSignature = "";
                    if (prefs.monitorEnabled()) ensureService();
                    refreshHeader();
                    renderSnapshot(true);
                    Toast.makeText(this, "已切换到 " + (c.serverName.isEmpty() ? hostOf(c.activeServer) : c.serverName), Toast.LENGTH_SHORT).show();
                })
                .setNeutralButton("添加另一台电脑", (d, w) -> promptPairing(false))
                .setNegativeButton("关闭", null)
                .show();
    }

    private boolean isQuiet(JSONObject o) {
        if (!"running".equals(o.optString("status"))) return false;
        long last = o.optLong("lastActivityAt", 0);
        return o.optLong("quietMs", 0) > 300_000L || (last > 0 && System.currentTimeMillis() - last > 300_000L);
    }

    private boolean isAbnormal(JSONObject o) {
        if (isQuiet(o)) return true;
        String status = o.optString("status", "idle");
        String reason = o.optString("reason", "");
        return "completed".equals(status) && !reason.isEmpty() && !"completed".equals(reason);
    }

    private boolean matchesFilter(JSONObject o) {
        if (onlyAbnormal && !isAbnormal(o)) return false;
        if (searchQuery.isEmpty()) return true;
        String hay = (o.optString("title", "") + " " + o.optString("workspace", "")).toLowerCase(Locale.getDefault());
        return hay.contains(searchQuery);
    }

    private void renderSnapshot(boolean force) {
        String snapshot = prefs.lastSnapshot();
        boolean paired = prefs.isPaired();
        boolean fresh = paired && isFreshNowFromPrefs();
        if (snapshot.isEmpty()) {
            tickers.clear();
            listRunning.removeAllViews();
            listDone.removeAllViews();
            listRunning.addView(emptyText(!paired ? "还没有连接电脑。点上方提示或「设置与配对」开始配对。" : (fresh ? "正在读取会话…" : "等待电脑端数据…")));
            listDone.addView(emptyText("暂无会话。"));
            countRunning.setText("0");
            countDone.setText("0");
            foldAll.setVisibility(View.GONE);
            renderedSignature = "";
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
                JSONArray run = root.optJSONArray("running");
                if (run != null) {
                    for (int i = 0; i < run.length(); i++) {
                        JSONObject o = run.getJSONObject(i);
                        o.put("status", "running");
                        all.add(o);
                    }
                }
            }
            // 仅用内容字段做签名：fetchedAt / scan / quietMs 每次轮询都会变，不能触发重建
            StringBuilder contentSig = new StringBuilder();
            for (JSONObject o : all) {
                contentSig.append(o.optString("source", "dsh")).append(':')
                        .append(o.optString("sessionId", "")).append(':')
                        .append(o.optString("status", "idle")).append(':')
                        .append(o.optString("title", "")).append(':')
                        .append(o.optString("workspace", "")).append(':')
                        .append(o.optString("workspaceId", "")).append(':')
                        .append(o.optString("reason", "")).append(':')
                        .append(o.optLong("endedAt", 0)).append(':')
                        .append(o.optLong("lastActivityAt", 0)).append(':')
                        .append(onlyAbnormal && isQuiet(o)).append(':')
                        .append(o.optLong("runningSince", 0)).append(':')
                        .append(o.optInt("childrenCount", 0)).append(':')
                        .append(o.optInt("runningChildren", 0)).append(':')
                        .append(o.has("durationMs") && !o.isNull("durationMs") ? o.optLong("durationMs", 0) : -1).append('\n');
            }
            boolean filtering = onlyAbnormal || !searchQuery.isEmpty();
            Set<String> folds = filtering ? filteredCollapsed : collapsedGroups;
            String signature = contentSig + "|" + fresh + "|" + prefs.lastError() + "|" + activeSource + "|" + searchQuery
                    + "|" + onlyAbnormal + "|" + new TreeSet<>(folds) + "|" + groupLimits;
            if (!force && signature.equals(renderedSignature)) return;
            renderedSignature = signature;
            tickers.clear();
            listRunning.removeAllViews();
            listDone.removeAllViews();

            List<JSONObject> runningItems = new ArrayList<>();
            List<JSONObject> otherItems = new ArrayList<>();
            for (JSONObject o : all) {
                if (!isSource(o.optString("source", "dsh"))) continue;
                if (!matchesFilter(o)) continue;
                if ("running".equals(o.optString("status", "idle"))) runningItems.add(o);
                else otherItems.add(o);
            }
            // 最新的对话排前面；时间相同按稳定编号排序
            Collections.sort(runningItems, (a, b) -> {
                int c = Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0));
                return c != 0 ? c : a.optString("sessionId", "").compareTo(b.optString("sessionId", ""));
            });
            Collections.sort(otherItems, (a, b) -> {
                int c = Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0));
                return c != 0 ? c : a.optString("sessionId", "").compareTo(b.optString("sessionId", ""));
            });
            int rc = runningItems.size();
            int dc = otherItems.size();
            countRunning.setText(String.valueOf(rc));
            countDone.setText(String.valueOf(dc));

            foldAll.setVisibility(View.GONE);
            foldAll.setOnClickListener(null);
            for (JSONObject o : runningItems) addRunningRow(o);
            if (dc == 0) {
                listDone.addView(emptyText(rc > 0 ? "暂无其他会话"
                        : filtering ? "没有符合筛选条件的会话"
                        : "还没有检测到 " + DshApi.sourceLabel(activeSource) + " 会话"));
            } else {
                boolean searching = !searchQuery.isEmpty();
                Map<String, List<JSONObject>> groups = new LinkedHashMap<>();
                Map<String, String> names = new HashMap<>();
                for (JSONObject o : otherItems) {
                    String ws = o.optString("workspace", "");
                    if (ws.isEmpty()) ws = "未分组";
                    String wsId = o.optString("workspaceId", "");
                    String id = wsId.isEmpty() ? "name:" + ws : wsId;
                    names.put(id, ws);
                    List<JSONObject> bucket = groups.get(id);
                    if (bucket == null) {
                        bucket = new ArrayList<>();
                        groups.put(id, bucket);
                    }
                    bucket.add(o);
                }
                final Map<String, String> groupNames = names;
                List<String> ids = new ArrayList<>(groups.keySet());
                for (String id : ids) {
                    Collections.sort(groups.get(id), (a, b) -> {
                        int c = Long.compare(b.optLong("lastActivityAt", 0), a.optLong("lastActivityAt", 0));
                        return c != 0 ? c : a.optString("sessionId", "").compareTo(b.optString("sessionId", ""));
                    });
                }
                Collections.sort(ids, (a, b) -> {
                    List<JSONObject> la = groups.get(a), lb = groups.get(b);
                    long ma = la == null || la.isEmpty() ? 0 : la.get(0).optLong("lastActivityAt", 0);
                    long mb = lb == null || lb.isEmpty() ? 0 : lb.get(0).optLong("lastActivityAt", 0);
                    int c = Long.compare(mb, ma);
                    if (c != 0) return c;
                    c = String.valueOf(groupNames.get(a)).compareTo(String.valueOf(groupNames.get(b)));
                    return c != 0 ? c : a.compareTo(b);
                });
                if (ids.size() > 1) {
                    Set<String> keys = new HashSet<>();
                    for (String id : ids) keys.add(activeSource + ":" + id);
                    boolean expand = folds.containsAll(keys);
                    foldAll.setText(expand ? "全部展开" : "全部折叠");
                    foldAll.setVisibility(View.VISIBLE);
                    foldAll.setOnClickListener(v -> {
                        if (expand) folds.removeAll(keys);
                        else folds.addAll(keys);
                        if (!filtering) prefs.setCollapsedGroups(collapsedGroups);
                        renderSnapshot(true);
                    });
                }
                for (String id : ids) {
                    List<JSONObject> items = groups.get(id);
                    String ws = names.get(id);
                    String key = activeSource + ":" + id;
                    boolean collapsed = folds.contains(key);
                    addWorkspaceHeader(ws, items.size(), key, collapsed);
                    if (collapsed) continue;
                    int limit = searching ? items.size() : Math.min(items.size(), groupLimits.containsKey(key) ? groupLimits.get(key) : GROUP_PAGE);
                    for (int i = 0; i < limit; i++) addSessionRow(items.get(i), true);
                    if (!searching && items.size() > limit) {
                        int remaining = items.size() - limit;
                        MaterialButton more = new MaterialButton(this);
                        more.setText("显示更多（剩余 " + remaining + " 条）");
                        more.setTextSize(13);
                        more.setMinHeight(dp(48));
                        more.setOnClickListener(v -> {
                            groupLimits.put(key, limit + GROUP_PAGE);
                            renderedSignature = "";
                            renderSnapshot(true);
                        });
                        listDone.addView(more);
                    }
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
        tv.setLineSpacing(dp(2), 1.1f);
        return tv;
    }

    private static String joinParts(List<String> parts) {
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p == null || p.isEmpty()) continue;
            if (sb.length() > 0) sb.append(" · ");
            sb.append(p);
        }
        return sb.toString();
    }

    private void addRunningRow(JSONObject o) {
        View row = LayoutInflater.from(this).inflate(R.layout.item_session, listRunning, false);
        TextView glyph = row.findViewById(R.id.glyph);
        TextView title = row.findViewById(R.id.title);
        TextView meta = row.findViewById(R.id.meta);
        TextView side = row.findViewById(R.id.side);
        glyph.setText("●");
        glyph.setTextColor(getColor(R.color.teal));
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
            side.setText(since > 0 ? DshApi.formatClock(Math.max(0L, now - since)) : "");
            List<String> parts = new ArrayList<>();
            boolean quiet = isQuiet(o);
            glyph.setText(quiet ? "!" : "●");
            glyph.setTextColor(getColor(quiet ? R.color.warn : R.color.teal));
            if (quiet) parts.add("暂无更新");
            if (lastActivity > 0) parts.add("最后活动 " + DshApi.formatRelative(lastActivity, now));
            parts.add(DshApi.sourceLabel(source));
            if (!workspace.isEmpty()) parts.add(workspace);
            if (children > 0) parts.add("含 " + children + " 个子代理" + (runningChildren > 0 ? "（" + runningChildren + " 个运行中）" : ""));
            meta.setText(joinParts(parts));
        };
        ticker.run();
        tickers.add(ticker);
        row.setOnClickListener(v -> openSession(source, sessionId, sessionTitle, workspace));
        listRunning.addView(row);
    }

    private void addWorkspaceHeader(String workspace, int count, String key, boolean collapsed) {
        TextView header = new TextView(this);
        header.setText((collapsed ? "▸  " : "▾  ") + workspace + "   ·   " + count);
        header.setTextSize(14);
        header.setMinHeight(dp(48));
        header.setGravity(android.view.Gravity.CENTER_VERTICAL);
        header.setTypeface(Typeface.DEFAULT_BOLD);
        header.setTextColor(getColor(R.color.ink2));
        header.setPadding(dp(14), dp(9), dp(14), dp(9));
        header.setBackgroundColor(getColor(R.color.surface2));
        header.setClickable(true);
        header.setFocusable(true);
        header.setContentDescription(workspace + "，" + count + " 个会话，" + (collapsed ? "已折叠，点按展开" : "已展开，点按折叠"));
        header.setOnClickListener(v -> {
            boolean filtering = onlyAbnormal || !searchQuery.isEmpty();
            Set<String> folds = filtering ? filteredCollapsed : collapsedGroups;
            if (!folds.remove(key)) folds.add(key);
            if (!filtering) prefs.setCollapsedGroups(collapsedGroups);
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
        final boolean abnormal = isAbnormal(o);
        String kindLabel = DshApi.kindLabel(reason);
        final int children = o.optInt("childrenCount", 0);
        final int runningChildren = o.optInt("runningChildren", 0);
        Runnable ticker = () -> {
            long now = System.currentTimeMillis();
            List<String> parts = new ArrayList<>();
            // 异常/警告信息排第二行最前面
            if ("completed".equals(finalStatus) && endedAt > 0) {
                parts.add(abnormal ? kindLabel : "已完成");
                side.setText(DshApi.formatRelative(endedAt, now));
                if (hasDuration) parts.add("用时 " + DshApi.formatDuration(duration));
            } else {
                parts.add(abnormal ? kindLabel : "空闲");
                if (lastActivity > 0) side.setText(DshApi.formatRelative(lastActivity, now));
            }
            if (!hideWorkspace) {
                parts.add(DshApi.sourceLabel(source));
                if (!workspace.isEmpty()) parts.add(workspace);
            }
            if (children > 0) parts.add("含 " + children + " 个子代理" + (runningChildren > 0 ? "（" + runningChildren + " 个运行中）" : ""));
            meta.setText(joinParts(parts));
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

    /* ---------------- 配对 ---------------- */

    private void promptPairing(boolean cancelable) {
        if (pairingDialogShowing || isFinishing()) return;
        pairingDialogShowing = true;
        View view = LayoutInflater.from(this).inflate(R.layout.dialog_pairing, null);
        EditText editUrl = view.findViewById(R.id.editPairUrl);
        EditText editCode = view.findViewById(R.id.editPairCode);
        String prefill = "";
        if (prefs.computers().isEmpty()) {
            prefill = prefs.activeServer();
            if (prefill.isEmpty()) prefill = prefs.serversRaw();
            if (prefill.isEmpty()) prefill = BuildConfig.DEFAULT_SERVERS;
        }
        editUrl.setText(prefill == null ? "" : prefill);
        final AlertDialog dialog = new MaterialAlertDialogBuilder(this)
                .setTitle("连接电脑")
                .setView(view)
                .setPositiveButton("下一步", null)
                .setNegativeButton("取消", null)
                .create();
        dialog.setOnDismissListener(d -> pairingDialogShowing = false);
        dialog.setCancelable(cancelable);
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String url = DshApi.normalizeBase(editUrl.getText().toString());
            String code = editCode.getText().toString().trim();
            if (url.isEmpty()) {
                Toast.makeText(this, "请填写电脑地址", Toast.LENGTH_SHORT).show();
                return;
            }
            if (!code.matches("\\d{6}")) {
                Toast.makeText(this, "请输入电脑端显示的 6 位配对码", Toast.LENGTH_SHORT).show();
                return;
            }
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
            new Thread(() -> {
                DshApi.PairInfo info = DshApi.pairInfo(url, code);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true);
                    if (!info.ok) {
                        Toast.makeText(this, "无法配对：" + info.error, Toast.LENGTH_LONG).show();
                        return;
                    }
                    String serverName = info.serverName.isEmpty() ? "（未提供电脑名）" : info.serverName;
                    String message = "电脑名称：" + serverName + "\n版本：" + (info.version.isEmpty() ? "未知" : info.version)
                            + "\n\n配对后本机默认只有「监视（只看会话状态）」权限。\n需要看对话或发消息，请在电脑窗口 设置 → 手机 App 配对 里给这台设备授权；电脑端可随时撤销。";
                    new MaterialAlertDialogBuilder(this)
                            .setTitle("确认连接这台电脑？")
                            .setMessage(message)
                            .setPositiveButton("确认配对", (d, w) -> finishPairing(url, code, info, dialog))
                            .setNegativeButton("取消", null)
                            .show();
                });
            }, "dsh-pair-info").start();
        });
    }

    private void finishPairing(String url, String code, DshApi.PairInfo info, AlertDialog pairingDialog) {
        String deviceName = Build.MODEL == null || Build.MODEL.trim().isEmpty() ? "Android" : Build.MODEL.trim();
        new Thread(() -> {
            DshApi.PairResult r = DshApi.pair(url, code, deviceName, "Android");
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (!r.ok) {
                    Toast.makeText(this, "配对失败：" + r.error, Toast.LENGTH_LONG).show();
                    return;
                }
                String serverName = r.serverName.isEmpty() ? info.serverName : r.serverName;
                prefs.savePairing(url, serverName, r.deviceToken, r.deviceId, r.role.isEmpty() ? "watch" : r.role, deviceName);
                lastFresh = null;
                renderedSignature = "";
                try { pairingDialog.dismiss(); } catch (Exception ignored) { }
                if (prefs.monitorEnabled()) ensureService();
                Toast.makeText(this, "已连接 " + serverName + " · 默认只有监视权限，可在主页顶部切换电脑", Toast.LENGTH_LONG).show();
                renderSnapshot(true);
                refreshHeader();
            });
        }, "dsh-pair").start();
    }

    private void showSettings() {
        View view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null);
        TextView textPaired = view.findViewById(R.id.textPaired);
        SwitchCompat switchMonitor = view.findViewById(R.id.switchMonitor);
        MaterialButton btnRepair = view.findViewById(R.id.btnRepair);
        MaterialButton btnAddComputer = view.findViewById(R.id.btnAddComputer);
        MaterialButton btnBattery = view.findViewById(R.id.btnBattery);
        MaterialButton btnClose = view.findViewById(R.id.btnClose);
        List<Prefs.Computer> computerList = prefs.computers();
        btnRepair.setText("移除当前电脑 / 重新配对");
        if (!computerList.isEmpty()) {
            StringBuilder sb = new StringBuilder();
            sb.append("已连接 ").append(computerList.size()).append(" 台电脑（后台同时监控，主页顶部可切换）\n");
            String activeId = prefs.activeComputerId();
            for (Prefs.Computer c : computerList) {
                sb.append(c.id.equals(activeId) ? "● " : "○ ")
                        .append(c.serverName.isEmpty() ? "（未命名）" : c.serverName)
                        .append(" · ").append(roleLabel(c.role)).append("\n   ")
                        .append(c.urls).append("\n");
            }
            sb.append("\n当前设备：").append(prefs.deviceName().isEmpty() ? "本机" : prefs.deviceName())
                    .append(" · 权限：").append(roleLabel(prefs.deviceRole()))
                    .append("\n\n另一台电脑需要：运行本会话监视器并生成配对码，手机与它网络互通（同一 Wi-Fi 或 Tailscale）；看历史/发消息/传附件需安装最新 DSH 桥插件；显示余额需安装并加载 DSH 余额插件。");
            textPaired.setText(sb.toString());
        } else {
            textPaired.setText("还没有连接电脑。\n点「添加另一台电脑」输入电脑地址与一次性配对码。");
        }
        switchMonitor.setChecked(prefs.monitorEnabled());

        final AlertDialog dialog = new MaterialAlertDialogBuilder(this).setView(view).create();

        switchMonitor.setOnCheckedChangeListener((buttonView, isChecked) -> {
            prefs.setMonitorEnabled(isChecked);
            if (isChecked) ensureService();
            else stopService(new Intent(this, MonitorService.class));
        });
        btnBattery.setOnClickListener(v -> openBatterySettings());
        btnClose.setOnClickListener(v -> dialog.dismiss());
        btnAddComputer.setOnClickListener(v -> {
            dialog.dismiss();
            promptPairing(false);
        });
        btnRepair.setOnClickListener(v -> {
            dialog.dismiss();
            if (prefs.isPaired()) {
                new MaterialAlertDialogBuilder(this)
                        .setTitle("移除当前电脑？")
                        .setMessage("会移除「" + (prefs.serverName().isEmpty() ? "当前电脑" : prefs.serverName())
                                + "」的设备凭据；其它已连接电脑不受影响。电脑端的设备记录不会自动撤销，可在电脑窗口 设置 里单独撤销。")
                        .setPositiveButton("移除当前电脑", (d, w) -> {
                            prefs.clearPairing();
                            lastFresh = null;
                            lastBalanceFetch = 0;
                            renderedSignature = "";
                            renderSnapshot(true);
                            refreshHeader();
                            if (prefs.isPaired()) {
                                if (prefs.monitorEnabled()) ensureService();
                            } else {
                                stopService(new Intent(this, MonitorService.class));
                                promptPairing(false);
                            }
                        })
                        .setNegativeButton("取消", null)
                        .show();
            } else {
                promptPairing(false);
            }
        });
        dialog.show();
    }
}
