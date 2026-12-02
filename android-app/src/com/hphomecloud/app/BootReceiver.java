package com.hphomecloud.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action)) {
            Context appCtx = context.getApplicationContext();
            if (LiveSyncService.hasCredentials(appCtx)) {
                LiveSyncService.scheduleWatchdog(appCtx);
                LiveSyncService.startOrReconnect(appCtx, false);
            }
        }
    }
}
