package com.hphomecloud.app;

import android.app.job.JobParameters;
import android.app.job.JobService;

public class LiveWatchdogJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        if (LiveSyncService.hasCredentials(this)) {
            LiveSyncService.startOrReconnect(getApplicationContext(), false);
        }
        return false;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
