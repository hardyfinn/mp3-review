package com.haer.mp3review;

import android.app.Activity;
import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;

/** Shows Android's "Move to bin?" confirm and reports whether the person allowed it. */
public class TrashLauncher {
    interface Done { void run(boolean ok); }

    private static ActivityResultLauncher<IntentSenderRequest> launcher;
    private static Done pending;

    /** Must be called from the activity's onCreate. */
    static void register(ComponentActivity a) {
        launcher = a.registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), res -> {
            Done d = pending; pending = null;
            if (d != null) d.run(res.getResultCode() == Activity.RESULT_OK);
        });
    }

    static void launch(Activity a, IntentSenderRequest req, Done done) {
        if (launcher == null) throw new IllegalStateException("bin launcher not ready");
        pending = done;
        launcher.launch(req);
    }
}
