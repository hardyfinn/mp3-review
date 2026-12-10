package com.haer.mp3review;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ContentUris;
import android.content.Intent;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;

import androidx.activity.result.ActivityResult;
import androidx.activity.result.IntentSenderRequest;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "Library")
public class LibraryPlugin extends Plugin {

    static final Set<String> AUDIO = new HashSet<>(Arrays.asList("mp3", "wav", "aif", "aiff", "flac", "m4a", "aac", "ogg", "opus"));

    static String ext(String name) {
        int i = name.lastIndexOf('.');
        return i < 0 ? "" : name.substring(i + 1).toLowerCase(Locale.ROOT);
    }

    static int cmp(String a, String b) { return a.compareToIgnoreCase(b); }

    // ---------- Access ----------
    @PluginMethod
    public void hasAccess(PluginCall call) {
        JSObject r = new JSObject();
        r.put("granted", granted());
        r.put("musicRoot", Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC).getAbsolutePath());
        call.resolve(r);
    }

    boolean granted() {
        if (Build.VERSION.SDK_INT >= 30) return Environment.isExternalStorageManager();
        return getContext().checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == android.content.pm.PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void requestAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 30) {
            Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:" + getContext().getPackageName()));
            startActivityForResult(call, i, "accessResult");
        } else {
            getActivity().requestPermissions(new String[]{Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE}, 7);
            JSObject r = new JSObject(); r.put("granted", granted()); call.resolve(r);
        }
    }

    @ActivityCallback
    private void accessResult(PluginCall call, ActivityResult result) {
        JSObject r = new JSObject();
        r.put("granted", granted());
        call.resolve(r);
    }

    // ---------- Folders ----------
    static boolean hasAudio(File dir) {
        File[] fs = dir.listFiles();
        if (fs == null) return false;
        for (File f : fs) if (f.isFile() && AUDIO.contains(ext(f.getName()))) return true;
        return false;
    }

    @PluginMethod
    public void listFolders(PluginCall call) {
        String root = call.getString("root");
        File dir = new File(root);
        File[] fs = dir.listFiles();
        JSArray out = new JSArray();
        if (fs != null) {
            List<File> dirs = new ArrayList<>();
            for (File f : fs) if (f.isDirectory() && !f.getName().startsWith(".")) dirs.add(f);
            Collections.sort(dirs, (a, b) -> cmp(a.getName(), b.getName()));
            for (File d : dirs) {
                JSObject o = new JSObject();
                o.put("name", d.getName());
                o.put("path", d.getAbsolutePath());
                out.put(o);
            }
        }
        JSObject r = new JSObject();
        r.put("folders", out);
        r.put("rootHasAudio", hasAudio(dir));
        call.resolve(r);
    }

    /** Files in the folder itself (disc "") plus each subfolder (disc = subfolder name, e.g. CD1), discs in A to Z order. */
    @PluginMethod
    public void scanFolder(PluginCall call) {
        File dir = new File(call.getString("path"));
        JSArray out = new JSArray();
        JSArray discs = new JSArray();
        addFiles(dir, "", out);
        File[] fs = dir.listFiles();
        if (fs != null) {
            List<File> subs = new ArrayList<>();
            for (File f : fs) if (f.isDirectory() && !f.getName().startsWith(".")) subs.add(f);
            Collections.sort(subs, (a, b) -> cmp(a.getName(), b.getName()));
            for (File s : subs) {
                int before = out.length();
                addFiles(s, s.getName(), out);
                // one more level (e.g. Album/CD1/Extras) folded into that disc
                File[] deeper = s.listFiles();
                if (deeper != null) {
                    List<File> d2 = new ArrayList<>();
                    for (File f : deeper) if (f.isDirectory() && !f.getName().startsWith(".")) d2.add(f);
                    Collections.sort(d2, (a, b) -> cmp(a.getName(), b.getName()));
                    for (File x : d2) addFiles(x, s.getName() + "/" + x.getName(), out);
                }
                if (out.length() > before) discs.put(s.getName());
            }
        }
        JSObject r = new JSObject();
        r.put("files", out);
        r.put("discs", discs);
        call.resolve(r);
    }

    static void addFiles(File dir, String disc, JSArray out) {
        File[] fs = dir.listFiles();
        if (fs == null) return;
        List<File> files = new ArrayList<>();
        for (File f : fs) if (f.isFile() && !f.getName().startsWith(".") && AUDIO.contains(ext(f.getName()))) files.add(f);
        Collections.sort(files, (a, b) -> cmp(a.getName(), b.getName()));
        for (File f : files) {
            JSObject o = new JSObject();
            o.put("path", f.getAbsolutePath());
            o.put("name", f.getName());
            o.put("disc", disc);
            o.put("size", f.length());
            out.put(o);
        }
    }

    @PluginMethod
    public void exists(PluginCall call) {
        JSObject r = new JSObject();
        r.put("exists", new File(call.getString("path")).exists());
        call.resolve(r);
    }

    // ---------- Tags ----------
    @PluginMethod
    public void meta(PluginCall call) {
        String path = call.getString("path");
        getBridge().execute(() -> {
            JSObject r = new JSObject();
            MediaMetadataRetriever m = new MediaMetadataRetriever();
            try {
                m.setDataSource(path);
                String artist = m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
                if (artist == null) artist = m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST);
                r.put("artist", artist == null ? "" : artist);
                String title = m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
                r.put("title", title == null ? "" : title);
                String d = m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                r.put("duration", d == null ? 0 : Long.parseLong(d) / 1000.0);
                String br = m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE);
                r.put("bitrate", br == null ? 0 : Long.parseLong(br));
            } catch (Exception e) {
                r.put("artist", ""); r.put("title", ""); r.put("duration", 0); r.put("bitrate", 0);
            } finally {
                try { m.release(); } catch (Exception ignored) {}
            }
            call.resolve(r);
        });
    }

    // ---------- Bin ----------
    private List<String> pendingTrash;

    Uri uriFor(String path) {
        String[] proj = {MediaStore.MediaColumns._ID};
        Uri files = MediaStore.Files.getContentUri("external");
        try (Cursor c = getContext().getContentResolver().query(files, proj,
                MediaStore.MediaColumns.DATA + "=?", new String[]{path}, null)) {
            if (c != null && c.moveToFirst()) return ContentUris.withAppendedId(files, c.getLong(0));
        }
        return null;
    }

    @PluginMethod
    public void trash(PluginCall call) {
        JSArray arr = call.getArray("paths");
        List<String> paths = new ArrayList<>();
        try { for (int i = 0; i < arr.length(); i++) paths.add(arr.getString(i)); } catch (Exception e) { call.reject("bad paths"); return; }
        getBridge().execute(() -> {
            List<Uri> uris = new ArrayList<>();
            List<String> found = new ArrayList<>();
            List<String> missing = new ArrayList<>();
            for (String p : paths) {
                if (!new File(p).exists()) continue; // already gone
                Uri u = uriFor(p);
                if (u == null) missing.add(p); else { uris.add(u); found.add(p); }
            }
            if (!missing.isEmpty()) {
                // Ask Android to index files it has not seen yet, then look them up again.
                CountDownLatch latch = new CountDownLatch(missing.size());
                MediaScannerConnection.scanFile(getContext(), missing.toArray(new String[0]), null, (p, u) -> latch.countDown());
                try { latch.await(20, TimeUnit.SECONDS); } catch (InterruptedException ignored) {}
                for (String p : missing) {
                    Uri u = uriFor(p);
                    if (u != null) { uris.add(u); found.add(p); }
                }
            }
            if (uris.isEmpty()) {
                JSObject r = new JSObject(); r.put("done", new JSArray()); r.put("failed", JSArray.from(paths.toArray())); call.resolve(r); return;
            }
            if (Build.VERSION.SDK_INT < 30) { call.reject("Android 11 or newer needed for the bin"); return; }
            pendingTrash = found;
            PendingIntent pi = MediaStore.createTrashRequest(getContext().getContentResolver(), uris, true);
            IntentSenderRequest req = new IntentSenderRequest.Builder(pi.getIntentSender()).build();
            getActivity().runOnUiThread(() -> startIntentSenderResult(call, req));
        });
    }

    void startIntentSenderResult(PluginCall call, IntentSenderRequest req) {
        // Capacitor's startActivityForResult only takes Intents, so wrap the system confirm in a tiny launcher.
        getBridge().saveCall(call);
        TrashLauncher.launch(getActivity(), req, (ok) -> {
            JSObject r = new JSObject();
            JSArray done = new JSArray();
            JSArray failed = new JSArray();
            if (ok && pendingTrash != null) for (String p : pendingTrash) { if (new File(p).exists()) failed.put(p); else done.put(p); }
            r.put("confirmed", ok);
            r.put("done", done);
            r.put("failed", failed);
            call.resolve(r);
            getBridge().releaseCall(call);
        });
    }

    // ---------- Orientation ----------
    @PluginMethod
    public void setLandscape(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> getActivity().setRequestedOrientation(on
                ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
        call.resolve();
    }

    // ---------- Save extract ----------
    /** Writes base64 data to dir/name, adding " 2", " 3"... if the name is taken. Returns the final path. */
    @PluginMethod
    public void writeFile(PluginCall call) {
        String dir = call.getString("dir");
        String name = call.getString("name");
        String data = call.getString("data");
        getBridge().execute(() -> {
            try {
                byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                File f = new File(dir, name);
                int dot = name.lastIndexOf('.');
                String stem = dot < 0 ? name : name.substring(0, dot), ext = dot < 0 ? "" : name.substring(dot);
                for (int n = 2; f.exists(); n++) f = new File(dir, stem + " " + n + ext);
                try (java.io.FileOutputStream out = new java.io.FileOutputStream(f)) { out.write(bytes); }
                MediaScannerConnection.scanFile(getContext(), new String[]{f.getAbsolutePath()}, null, null);
                JSObject r = new JSObject();
                r.put("path", f.getAbsolutePath());
                r.put("name", f.getName());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Could not save: " + e.getMessage());
            }
        });
    }

    // ---------- Keep alive ----------
    @PluginMethod
    public void keepAlive(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        Intent i = new Intent(getContext(), PlaybackService.class);
        if (on) {
            i.putExtra("text", call.getString("text", "Reviewing"));
            try {
                if (Build.VERSION.SDK_INT >= 26) getContext().startForegroundService(i); else getContext().startService(i);
            } catch (Exception e) { /* not allowed right now; playback still works while the app is open */ }
        } else {
            getContext().stopService(i);
        }
        call.resolve();
    }

    @PluginMethod
    public void askNotifications(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33) getActivity().requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 8);
        call.resolve();
    }
}
