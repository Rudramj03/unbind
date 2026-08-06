package com.unbind.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageView;

public class MainActivity extends Activity {
    static final String URL = "https://unbind.13-61-25-153.sslip.io/";
    private static final int FILE_CHOOSER = 1;
    private static final int STORAGE_PERMISSION = 2;
    private static final long SPLASH_MIN_MS = 700;   // let the mark register
    private static final long SPLASH_MAX_MS = 8000;  // never trap the user on it

    private WebView web;
    private FrameLayout splash;
    private long splashShownAt;
    private ValueCallback<Uri[]> pendingFileChooser;
    private final Handler handler = new Handler(Looper.getMainLooper());

    /**
     * Turns a click on a blob: download into a chunked handover to the bridge.
     *
     * Everything Unbind produces comes back as an object URL, which the
     * WebView's own download machinery cannot see. This walks the blob in
     * slices so a 100 MB result never has to exist as one base64 string.
     */
    private static final String DOWNLOAD_SHIM =
        "(function(){"
      + "  if (window.__unbindDownloads) return;"
      + "  window.__unbindDownloads = true;"
      + "  var SLICE = 384 * 1024;"
      + "  function save(blob, name){"
      + "    try { UnbindDownload.begin(name, blob.type || 'application/octet-stream'); }"
      + "    catch (e) { return; }"
      + "    var offset = 0;"
      + "    (function next(){"
      + "      if (offset >= blob.size) { UnbindDownload.finish(); return; }"
      + "      var reader = new FileReader();"
      + "      reader.onload = function(){"
      + "        try {"
      + "          var comma = reader.result.indexOf(',');"
      + "          UnbindDownload.chunk(comma < 0 ? '' : reader.result.substring(comma + 1));"
      + "          offset += SLICE;"
      + "          next();"
      + "        } catch (e) { UnbindDownload.fail(String(e)); }"
      + "      };"
      + "      reader.onerror = function(){ UnbindDownload.fail('read failed'); };"
      + "      reader.readAsDataURL(blob.slice(offset, offset + SLICE));"
      + "    })();"
      + "  }"
      + "  document.addEventListener('click', function(e){"
      + "    var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;"
      + "    if (!a) return;"
      + "    var href = a.getAttribute('href') || '';"
      + "    if (href.lastIndexOf('blob:', 0) !== 0) return;"
      + "    e.preventDefault();"
      + "    fetch(href).then(function(r){ return r.blob(); })"
      + "      .then(function(b){ save(b, a.getAttribute('download') || 'unbind-file'); })"
      + "      .catch(function(err){ UnbindDownload.fail(String(err)); });"
      + "  }, true);"
      + "})();";

    /**
     * Builds the file picker.
     *
     * Not FileChooserParams.createIntent(): that turns the page's `accept`
     * list into a MIME filter, and the page lists extensions (".pdf", ".heic",
     * ".odt"). Android resolves those through MimeTypeMap, which has no entry
     * for several of them, so the filter ends up excluding the very files the
     * user came to convert — the picker opens with everything greyed out and
     * the app looks broken before it has done anything.
     *
     * Anything openable is offered instead. Nothing is lost by being
     * permissive: the page checks the extension before it uploads, and the
     * server checks it again before it runs a tool.
     */
    private Intent chooserIntent(WebChromeClient.FileChooserParams params) {
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        pick.setType("*/*");

        // Merge and Images to PDF take several files at once.
        if (params != null
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }

        CharSequence title = params != null && params.getTitle() != null
                ? params.getTitle() : "Choose a file";
        return Intent.createChooser(pick, title);
    }

    /** Replaces the blank screen a failed load would otherwise leave behind. */
    private void showLoadError() {
        hideSplash();
        web.loadDataWithBaseURL(null,
            "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
          + "<style>body{margin:0;display:flex;align-items:center;justify-content:center;"
          + "min-height:100vh;background:#F2F3EF;color:#16191F;"
          + "font:16px/1.55 system-ui,-apple-system,sans-serif;padding:2rem;text-align:center}"
          + "div{max-width:22rem}h1{font-size:1.15rem;margin:0 0 .6rem}"
          + "p{margin:0 0 1.25rem;color:#3b414a}"
          + "a{display:inline-block;background:#1D4D4F;color:#fff;text-decoration:none;"
          + "padding:.7rem 1.3rem;border-radius:8px;font-weight:600}</style></head>"
          + "<body><div><h1>Unbind could not be reached</h1>"
          + "<p>Check your connection and try again.</p>"
          + "<a href='" + URL + "'>Retry</a></div></body></html>",
            "text/html", "utf-8", null);
    }

    private void hideSplash() {
        if (splash == null) return;
        final FrameLayout s = splash;
        splash = null;
        long shown = System.currentTimeMillis() - splashShownAt;
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                s.animate().alpha(0f).setDuration(320).withEndAction(new Runnable() {
                    @Override
                    public void run() {
                        if (s.getParent() != null) ((FrameLayout) s.getParent()).removeView(s);
                    }
                });
            }
        }, Math.max(0, SPLASH_MIN_MS - shown));
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        // The app only ever shows its own https site, so file:// access buys
        // nothing and stays off. Content access has to stay ON: the picker
        // hands back content:// URIs and the WebView reads the chosen file
        // through them, so disabling it breaks uploads.
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);

        web.addJavascriptInterface(new DownloadBridge(this), "UnbindDownload");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                v.evaluateJavascript(DOWNLOAD_SHIM, null);
                hideSplash();
            }

            // Pre-API-23 devices call this one.
            @Override
            public void onReceivedError(WebView v, int code, String description, String failingUrl) {
                if (failingUrl != null && failingUrl.startsWith(URL)) showLoadError();
                else hideSplash();
            }

            // API 23+ calls this one instead. Sub-resources report here too, so
            // only a failure of the page itself is worth replacing the view for.
            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) showLoadError();
                else hideSplash();
            }

            // A bad certificate or a captive portal shows up here, and without
            // this the page silently stays blank.
            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest request,
                                            WebResourceResponse response) {
                if (request != null && request.isForMainFrame()) showLoadError();
            }
        });

        // Every tool starts with picking a file, so the chooser has to be
        // wired up or the app does nothing at all. Merge and Images to PDF
        // take several files, which createIntent() honours from the input's
        // own `multiple` attribute.
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (pendingFileChooser != null) pendingFileChooser.onReceiveValue(null);
                pendingFileChooser = callback;
                try {
                    startActivityForResult(chooserIntent(params), FILE_CHOOSER);
                } catch (Exception e) {
                    pendingFileChooser = null;
                    return false;
                }
                return true;
            }
        });

        web.setBackgroundColor(0xFFF2F3EF);

        // Opening screen: bookcloth panel with the stitched mark, faded out
        // once the site has loaded (or after SPLASH_MAX_MS, whichever first).
        FrameLayout root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));

        splash = new FrameLayout(this);
        splash.setBackgroundColor(0xFF1D4D4F);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.splash_logo);
        int size = (int) (getResources().getDisplayMetrics().density * 200);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size);
        lp.gravity = Gravity.CENTER;
        splash.addView(logo, lp);
        root.addView(splash, new FrameLayout.LayoutParams(-1, -1));
        splashShownAt = System.currentTimeMillis();
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                hideSplash();
            }
        }, SPLASH_MAX_MS);

        setContentView(root);

        if (state != null) web.restoreState(state);
        else web.loadUrl(URL);

        // Android 9 and older need this to write into Downloads; from Android
        // 10 MediaStore handles it and the request is skipped.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                   != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                               STORAGE_PERMISSION);
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request == FILE_CHOOSER && pendingFileChooser != null) {
            pendingFileChooser.onReceiveValue(
                WebChromeClient.FileChooserParams.parseResult(result, data));
            pendingFileChooser = null;
        } else {
            super.onActivityResult(request, result, data);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(code, e);
    }
}
