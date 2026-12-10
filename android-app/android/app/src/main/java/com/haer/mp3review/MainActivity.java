package com.haer.mp3review;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        CrashLog.install(getApplicationContext());
        registerPlugin(LibraryPlugin.class);
        super.onCreate(savedInstanceState);
        TrashLauncher.register(this);
    }

    @Override
    public void onPause() {
        super.onPause();
        // Keep audio and timers running when the screen goes off or the app is in the background.
        if (bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().onResume();
            bridge.getWebView().resumeTimers();
        }
    }
}
