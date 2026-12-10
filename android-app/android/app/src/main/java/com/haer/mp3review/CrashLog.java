package com.haer.mp3review;

import android.content.Context;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/** Keeps the last crash (or caught bin error) in a file so the app can show it on the next start. */
public class CrashLog {
    static File file(Context c) { return new File(c.getFilesDir(), "last-crash.txt"); }

    static void install(Context c) {
        Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        if (prev instanceof Handler) return;
        Thread.setDefaultUncaughtExceptionHandler(new Handler(c, prev));
    }

    static class Handler implements Thread.UncaughtExceptionHandler {
        final Context c; final Thread.UncaughtExceptionHandler prev;
        Handler(Context c, Thread.UncaughtExceptionHandler prev) { this.c = c; this.prev = prev; }
        public void uncaughtException(Thread t, Throwable e) {
            note(c, "CRASH in thread " + t.getName(), e);
            if (prev != null) prev.uncaughtException(t, e);
        }
    }

    static void note(Context c, String where, Throwable e) {
        try {
            StringWriter sw = new StringWriter();
            PrintWriter pw = new PrintWriter(sw);
            String v = "?";
            try { v = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName; } catch (Throwable ignored) {}
            pw.println(where + " · app " + v + " · Android " + Build.VERSION.RELEASE + " · " + Build.MODEL);
            e.printStackTrace(pw);
            pw.flush();
            try (FileOutputStream o = new FileOutputStream(file(c))) { o.write(sw.toString().getBytes(StandardCharsets.UTF_8)); }
        } catch (Throwable ignored) {}
    }

    static String take(Context c) {
        File f = file(c);
        if (!f.exists()) return "";
        try {
            String s = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
            f.delete();
            return s;
        } catch (Throwable e) { return ""; }
    }
}
