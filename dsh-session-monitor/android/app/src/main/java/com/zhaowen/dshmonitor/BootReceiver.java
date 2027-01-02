package com.zhaowen.dshmonitor;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import androidx.core.content.ContextCompat;

/** 开机后自动恢复后台监视（前提是用户没关掉后台监视开关）。 */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        Prefs prefs = new Prefs(context);
        if (!SendStore.pending(context).isEmpty()) SendQueueService.start(context);
        if (!prefs.monitorEnabled()) return;
        try {
            ContextCompat.startForegroundService(context, new Intent(context, MonitorService.class));
        } catch (Exception ignored) {
            /* 系统限制时只能等用户手动打开 App */
        }
    }
}
