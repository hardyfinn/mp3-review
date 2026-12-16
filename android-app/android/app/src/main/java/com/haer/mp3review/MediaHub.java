package com.haer.mp3review;

import android.content.Context;
import android.content.Intent;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Handler;
import android.os.Looper;
import android.view.KeyEvent;

/**
 * One media session for the app, so headphone buttons reach it.
 * Next / previous are passed to the page as "next" / "previous" (Keep / Delete there),
 * play / pause as "play", "pause" or "toggle". Only play/pause is advertised, so the
 * lock-screen player shows just that button.
 */
public class MediaHub {
    static MediaSession session;
    static LibraryPlugin plugin;
    static boolean playing = false;
    static String title = "MP3 Review", artist = "";

    static void init(Context c, LibraryPlugin p) {
        plugin = p;
        if (session != null) return;
        session = new MediaSession(c.getApplicationContext(), "mp3review");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public boolean onMediaButtonEvent(Intent i) {
                KeyEvent k = i.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                if (k == null) return super.onMediaButtonEvent(i);
                int code = k.getKeyCode();
                boolean ours = code == KeyEvent.KEYCODE_MEDIA_NEXT || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS
                        || code == KeyEvent.KEYCODE_MEDIA_PLAY || code == KeyEvent.KEYCODE_MEDIA_PAUSE
                        || code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || code == KeyEvent.KEYCODE_HEADSETHOOK;
                if (!ours) return super.onMediaButtonEvent(i);
                if (k.getAction() != KeyEvent.ACTION_DOWN || k.getRepeatCount() > 0) return true;
                switch (code) {
                    case KeyEvent.KEYCODE_MEDIA_NEXT: send("next"); break;
                    case KeyEvent.KEYCODE_MEDIA_PREVIOUS: send("previous"); break;
                    case KeyEvent.KEYCODE_MEDIA_PLAY: send("play"); break;
                    case KeyEvent.KEYCODE_MEDIA_PAUSE: send("pause"); break;
                    default: send("toggle");
                }
                return true;
            }
            @Override public void onPlay() { send("play"); }
            @Override public void onPause() { send("pause"); }
            @Override public void onSkipToNext() { send("next"); }
            @Override public void onSkipToPrevious() { send("previous"); }
        }, new Handler(Looper.getMainLooper()));
        //noinspection deprecation
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        apply();
        session.setActive(true);
    }

    static void send(String action) {
        try { if (plugin != null) plugin.mediaButton(action); } catch (Throwable ignored) {}
    }

    static void set(boolean isPlaying, String t, String a) {
        playing = isPlaying;
        if (t != null && !t.isEmpty()) title = t;
        if (a != null) artist = a;
        apply();
    }

    static void apply() {
        if (session == null) return;
        try {
            session.setPlaybackState(new PlaybackState.Builder()
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE)
                    .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                            PlaybackState.PLAYBACK_POSITION_UNKNOWN, playing ? 1f : 0f)
                    .build());
            session.setMetadata(new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                    .build());
            if (!session.isActive()) session.setActive(true);
        } catch (Throwable ignored) {}
    }
}
