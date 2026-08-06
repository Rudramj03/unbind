package com.unbind.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * Saves a finished file out of the page and into the phone's Downloads folder.
 *
 * Unbind hands results back as blob: URLs on an &lt;a download&gt;. A WebView's
 * DownloadListener never fires for those — it only sees http(s) and data: —
 * so the download has to be carried across the JS bridge by hand.
 *
 * The bytes arrive in chunks rather than as one string. Unbind accepts files up
 * to 100 MB, and base64 inflates by a third, so a single call would mean a
 * ~130 MB Java string plus its JS counterpart: reliably an OutOfMemoryError on
 * a mid-range phone. Chunking keeps peak memory flat regardless of file size.
 *
 * Every method here runs on the WebView's private JS bridge thread, never the
 * UI thread, so the stream work is safe where it stands and only the toasts
 * are posted back.
 */
public class DownloadBridge {
    private final Activity activity;

    private OutputStream out;
    private Uri pendingUri;      // MediaStore row held open on Android 10+
    private File pendingFile;    // plain file on Android 9 and older
    private String pendingName;
    private long written;

    DownloadBridge(Activity activity) {
        this.activity = activity;
    }

    private void toast(final String message) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
            }
        });
    }

    /** Strips anything that cannot go in a file name. */
    private static String clean(String name) {
        if (name == null) return "unbind-file";
        String base = name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (base.isEmpty() || base.equals(".") || base.equals("..")) return "unbind-file";
        return base.length() > 120 ? base.substring(base.length() - 120) : base;
    }

    /** Picks a name that does not already exist, e.g. "report (2).pdf". */
    private static File unique(File dir, String name) {
        File candidate = new File(dir, name);
        if (!candidate.exists()) return candidate;

        int dot = name.lastIndexOf('.');
        String stem = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 2; i < 1000; i++) {
            candidate = new File(dir, stem + " (" + i + ")" + ext);
            if (!candidate.exists()) return candidate;
        }
        return new File(dir, System.currentTimeMillis() + ext);
    }

    @JavascriptInterface
    public void begin(String filename, String mime) {
        abandon();
        pendingName = clean(filename);
        written = 0;
        if (mime == null || mime.isEmpty()) mime = "application/octet-stream";

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = activity.getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, pendingName);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                // IS_PENDING hides the row until the last byte is in, so no
                // other app sees a half-written file.
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                pendingUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (pendingUri == null) throw new IllegalStateException("no Downloads entry");
                out = resolver.openOutputStream(pendingUri);
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("no Downloads folder");
                pendingFile = unique(dir, pendingName);
                pendingName = pendingFile.getName();
                out = new FileOutputStream(pendingFile);
            }
        } catch (Exception e) {
            abandon();
            toast("Could not start the download: " + e.getMessage());
        }
    }

    @JavascriptInterface
    public void chunk(String base64) {
        if (out == null || base64 == null || base64.isEmpty()) return;
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            out.write(bytes);
            written += bytes.length;
        } catch (Exception e) {
            abandon();
            toast("The download was interrupted.");
        }
    }

    @JavascriptInterface
    public void finish() {
        if (out == null) return;
        try {
            out.flush();
            out.close();
            out = null;

            if (pendingUri != null) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                activity.getContentResolver().update(pendingUri, values, null, null);
            }
            toast("Saved to Downloads: " + pendingName);
        } catch (Exception e) {
            toast("Could not finish saving the file.");
        } finally {
            pendingUri = null;
            pendingFile = null;
        }
    }

    @JavascriptInterface
    public void fail(String reason) {
        abandon();
        toast("The download failed.");
    }

    /** Closes and removes a part-written file so nothing broken is left behind. */
    private void abandon() {
        if (out != null) {
            try { out.close(); } catch (Exception ignored) { }
            out = null;
        }
        if (pendingUri != null) {
            try { activity.getContentResolver().delete(pendingUri, null, null); } catch (Exception ignored) { }
            pendingUri = null;
        }
        if (pendingFile != null) {
            if (pendingFile.exists() && written == 0) pendingFile.delete();
            pendingFile = null;
        }
    }
}
