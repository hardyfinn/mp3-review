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

    @Override
    public void load() { MediaHub.init(getContext(), this); }

    // ---------- Headphone buttons ----------
    void mediaButton(String action) { JSObject o = new JSObject(); o.put("action", action); notifyListeners("mediaButton", o); }

    @PluginMethod
    public void mediaState(PluginCall call) {
        boolean playing = Boolean.TRUE.equals(call.getBoolean("playing", false));
        String t = call.getString("title", ""), a = call.getString("artist", "");
        getActivity().runOnUiThread(() -> { MediaHub.set(playing, t, a); PlaybackService.refresh(getContext()); });
        call.resolve();
    }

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
            o.put("modified", f.lastModified());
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

    /** Looks the file up in MediaStore. Audio collection first (what the bin expects), then the general Files one. */
    Uri uriFor(String path, boolean audio) {
        String[] proj = {MediaStore.MediaColumns._ID};
        Uri coll = audio ? MediaStore.Audio.Media.getContentUri("external") : MediaStore.Files.getContentUri("external");
        try (Cursor c = getContext().getContentResolver().query(coll, proj,
                MediaStore.MediaColumns.DATA + "=?", new String[]{path}, null)) {
            if (c != null && c.moveToFirst()) return ContentUris.withAppendedId(coll, c.getLong(0));
        } catch (Throwable ignored) {}
        return null;
    }

    Uri uriFor(String path) {
        Uri u = uriFor(path, true);
        return u != null ? u : uriFor(path, false);
    }

    static String why(Throwable e) {
        String m = e.getMessage();
        return e.getClass().getSimpleName() + (m != null ? ": " + m : "");
    }

    @PluginMethod
    public void trash(PluginCall call) {
        JSArray arr = call.getArray("paths");
        List<String> paths = new ArrayList<>();
        try { for (int i = 0; i < arr.length(); i++) paths.add(arr.getString(i)); } catch (Exception e) { call.reject("bad paths"); return; }
        getBridge().execute(() -> {
          try {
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
            PendingIntent pi;
            try {
                pi = MediaStore.createTrashRequest(getContext().getContentResolver(), uris, true);
            } catch (Throwable first) {
                // Retry with the general Files ids in case the phone refuses the audio ones.
                List<Uri> alt = new ArrayList<>();
                for (String p : found) { Uri u = uriFor(p, false); if (u != null) alt.add(u); }
                if (alt.isEmpty()) throw first;
                pi = MediaStore.createTrashRequest(getContext().getContentResolver(), alt, true);
            }
            IntentSenderRequest req = new IntentSenderRequest.Builder(pi.getIntentSender()).build();
            getActivity().runOnUiThread(() -> startIntentSenderResult(call, req));
          } catch (Throwable e) {
            CrashLog.note(getContext(), "trash", e);
            call.reject("Android refused the bin request (" + why(e) + ")");
          }
        });
    }

    void startIntentSenderResult(PluginCall call, IntentSenderRequest req) {
        // Capacitor's startActivityForResult only takes Intents, so wrap the system confirm in a tiny launcher.
        try {
            getBridge().saveCall(call);
            TrashLauncher.launch(getActivity(), req, (ok) -> {
                try {
                    JSObject r = new JSObject();
                    JSArray done = new JSArray();
                    JSArray failed = new JSArray();
                    if (ok && pendingTrash != null) for (String p : pendingTrash) { if (new File(p).exists()) failed.put(p); else done.put(p); }
                    r.put("confirmed", ok);
                    r.put("done", done);
                    r.put("failed", failed);
                    call.resolve(r);
                } catch (Throwable e) {
                    CrashLog.note(getContext(), "trash result", e);
                    call.reject("Bin result failed (" + why(e) + ")");
                }
                getBridge().releaseCall(call);
            });
        } catch (Throwable e) {
            CrashLog.note(getContext(), "trash launch", e);
            getBridge().releaseCall(call);
            call.reject("Could not open the bin confirm (" + why(e) + ")");
        }
    }

    /** Text of the last crash or caught bin error, then clears it. */
    @PluginMethod
    public void lastCrash(PluginCall call) {
        JSObject r = new JSObject();
        r.put("text", CrashLog.take(getContext()));
        call.resolve(r);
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
                new File(dir).mkdirs();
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

    // ---------- Chunked save (big files must not cross the bridge in one piece: 1.5.1 ran out of memory) ----------
    File partFile(String id) { return new File(getContext().getCacheDir(), "save-" + id.replaceAll("[^A-Za-z0-9]", "") + ".part"); }

    @PluginMethod
    public void writeBegin(PluginCall call) {
        String id = Long.toString(System.nanoTime(), 36);
        File f = partFile(id);
        try { new java.io.FileOutputStream(f).close(); } catch (Exception e) { call.reject("Could not start saving: " + e.getMessage()); return; }
        JSObject r = new JSObject(); r.put("id", id); call.resolve(r);
    }

    @PluginMethod
    public void writeAppend(PluginCall call) {
        String id = call.getString("id"), data = call.getString("data");
        if (id == null || data == null) { call.reject("bad chunk"); return; }
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(partFile(id), true)) {
            out.write(android.util.Base64.decode(data, android.util.Base64.DEFAULT));
            call.resolve();
        } catch (Throwable e) { call.reject("Could not save: " + e.getMessage()); }
    }

    @PluginMethod
    public void writeFinish(PluginCall call) {
        String id = call.getString("id"), dir = call.getString("dir"), name = call.getString("name");
        getBridge().execute(() -> {
            File part = partFile(id);
            try {
                new File(dir).mkdirs();
                File f = new File(dir, name);
                int dot = name.lastIndexOf('.');
                String stem = dot < 0 ? name : name.substring(0, dot), ext = dot < 0 ? "" : name.substring(dot);
                for (int n = 2; f.exists(); n++) f = new File(dir, stem + " " + n + ext);
                if (!part.renameTo(f)) {   // cache and Music are on different mounts: copy instead
                    try (java.io.FileInputStream in = new java.io.FileInputStream(part); java.io.FileOutputStream out = new java.io.FileOutputStream(f)) {
                        byte[] b = new byte[1 << 16]; int k; while ((k = in.read(b)) > 0) out.write(b, 0, k);
                    }
                    part.delete();
                }
                MediaScannerConnection.scanFile(getContext(), new String[]{f.getAbsolutePath()}, null, null);
                JSObject r = new JSObject(); r.put("path", f.getAbsolutePath()); r.put("name", f.getName());
                call.resolve(r);
            } catch (Throwable e) { part.delete(); call.reject("Could not save: " + e.getMessage()); }
        });
    }

    @PluginMethod
    public void writeAbort(PluginCall call) { String id = call.getString("id"); if (id != null) partFile(id).delete(); call.resolve(); }

    // ---------- Extract library ----------
    static final java.util.regex.Pattern EXTRACT = java.util.regex.Pattern.compile(
            "\\(\\d+m\\d+s\u2013\\d+m\\d+s\\)( [+\u2212-][\\d.]+st)?( \\d+)?\\.wav$", java.util.regex.Pattern.CASE_INSENSITIVE);

    static void findIn(File dir, int depth, String skip, JSArray out) {
        File[] fs = dir.listFiles();
        if (fs == null) return;
        for (File f : fs) {
            if (f.getName().startsWith(".")) continue;
            if (f.isDirectory()) { if (depth < 3 && !f.getName().equalsIgnoreCase(skip)) findIn(f, depth + 1, skip, out); }
            else if (EXTRACT.matcher(f.getName()).find()) {
                JSObject o = new JSObject();
                o.put("path", f.getAbsolutePath()); o.put("name", f.getName());
                o.put("dir", dir.getAbsolutePath()); o.put("modified", f.lastModified());
                out.put(o);
            }
        }
    }

    /** Saved extracts anywhere under root (names only, no tags read), skipping the extracts folder itself. */
    @PluginMethod
    public void findExtracts(PluginCall call) {
        String root = call.getString("root"), skip = call.getString("skip", "ZZ Extracts");
        getBridge().execute(() -> {
            JSArray out = new JSArray();
            findIn(new File(root), 1, skip, out);
            JSObject r = new JSObject(); r.put("files", out); call.resolve(r);
        });
    }

    static File unique(File dir, String name) {
        File f = new File(dir, name);
        int dot = name.lastIndexOf('.');
        String stem = dot < 0 ? name : name.substring(0, dot), ext = dot < 0 ? "" : name.substring(dot);
        for (int n = 2; f.exists(); n++) f = new File(dir, stem + " " + n + ext);
        return f;
    }

    static boolean moveTo(File from, File to) {
        if (from.renameTo(to)) return true;
        try (java.io.FileInputStream in = new java.io.FileInputStream(from); java.io.FileOutputStream out = new java.io.FileOutputStream(to)) {
            byte[] buf = new byte[1 << 16]; int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } catch (Exception e) { to.delete(); return false; }
        return from.delete();
    }

    /** Move a file into toDir (made if needed), keeping its name (or " 2" etc. if taken). */
    @PluginMethod
    public void moveFile(PluginCall call) {
        File from = new File(call.getString("from")), dir = new File(call.getString("toDir"));
        getBridge().execute(() -> {
            dir.mkdirs();
            File to = unique(dir, from.getName());
            if (!moveTo(from, to)) { call.reject("Could not move " + from.getName()); return; }
            MediaScannerConnection.scanFile(getContext(), new String[]{from.getAbsolutePath(), to.getAbsolutePath()}, null, null);
            JSObject r = new JSObject(); r.put("path", to.getAbsolutePath()); r.put("name", to.getName()); call.resolve(r);
        });
    }

    /** Rename a file in place. */
    @PluginMethod
    public void renameFile(PluginCall call) {
        File from = new File(call.getString("path"));
        String name = call.getString("name", "").replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (name.isEmpty()) { call.reject("Empty name"); return; }
        if (!name.toLowerCase(Locale.ROOT).endsWith(".wav")) name += ".wav";
        if (name.equals(from.getName())) { JSObject r = new JSObject(); r.put("path", from.getAbsolutePath()); r.put("name", name); call.resolve(r); return; }
        File to = unique(from.getParentFile(), name);
        if (!from.renameTo(to)) { call.reject("Could not rename"); return; }
        MediaScannerConnection.scanFile(getContext(), new String[]{from.getAbsolutePath(), to.getAbsolutePath()}, null, null);
        JSObject r = new JSObject(); r.put("path", to.getAbsolutePath()); r.put("name", to.getName()); call.resolve(r);
    }

    /** Hand a file to another app (Drive, WhatsApp, a sampler...). */
    @PluginMethod
    public void share(PluginCall call) {
        File f = new File(call.getString("path"));
        getActivity().runOnUiThread(() -> {
            try {
                Uri uri = androidx.core.content.FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("audio/wav");
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, f.getName());
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().startActivity(chooser);
                call.resolve();
            } catch (Exception e) { call.reject("Could not share: " + e.getMessage()); }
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
