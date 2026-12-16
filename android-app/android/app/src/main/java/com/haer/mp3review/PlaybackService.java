package com.haer.mp3review;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/** Foreground service that keeps the app alive (and the CPU awake) while a track plays with the screen off. */
public class PlaybackService extends Service {
    static final String CHANNEL = "playback";
    static final String TOGGLE = "com.haer.mp3review.TOGGLE";
    static boolean running = false;
    private PowerManager.WakeLock wakeLock;

    /** Plain player: track name + one play/pause button, tied to the media session. */
    static Notification build(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Playback", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_IMMUTABLE);
        PendingIntent toggle = PendingIntent.getService(c, 1, new Intent(c, PlaybackService.class).setAction(TOGGLE), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CHANNEL) : new Notification.Builder(c);
        b.setContentTitle(MediaHub.title)
                .setContentText(MediaHub.artist == null || MediaHub.artist.isEmpty() ? "MP3 Review" : MediaHub.artist)
                .setSmallIcon(MediaHub.playing ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause)
                .setContentIntent(pi)
                .setOngoing(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(new Notification.Action.Builder(
                        MediaHub.playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        MediaHub.playing ? "Pause" : "Play", toggle).build());
        Notification.MediaStyle style = new Notification.MediaStyle().setShowActionsInCompactView(0);
        if (MediaHub.session != null) style.setMediaSession(MediaHub.session.getSessionToken());
        b.setStyle(style);
        return b.build();
    }

    static void refresh(Context c) {
        if (!running) return;
        try { c.getSystemService(NotificationManager.class).notify(1, build(c)); } catch (Throwable ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && TOGGLE.equals(intent.getAction())) {
            MediaHub.send("toggle");
            if (!running) stopSelf();
            return START_NOT_STICKY;
        }
        Notification n = build(this);
        running = true;
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(1, n);
        if (wakeLock == null) {
            PowerManager pm = getSystemService(PowerManager.class);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mp3review:play");
            wakeLock.acquire(6 * 60 * 60 * 1000L);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
