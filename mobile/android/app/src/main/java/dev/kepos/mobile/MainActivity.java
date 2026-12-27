package dev.kepos.mobile;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.ByteArrayInputStream;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private final ExecutorService resolver = Executors.newSingleThreadExecutor();
    private Uri server;
    private FrameLayout root;
    private LinearLayout cover;
    private TextView status;
    private Button retry;
    private WebView page;
    private int attempt;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        server = Uri.parse(getString(R.string.kepos_server));
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setDecorFitsSystemWindows(false);
        root = new FrameLayout(this);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsets.CONSUMED;
        });
        setContentView(root);
        cover = new LinearLayout(this);
        cover.setBackgroundColor(getColor(R.color.night));
        cover.setOrientation(LinearLayout.VERTICAL);
        cover.setGravity(Gravity.CENTER);
        int space = Math.round(24 * getResources().getDisplayMetrics().density);
        cover.setPadding(space, space, space, space);
        TextView title = text("Kepos", 34, 0xff70ead1);
        title.setTypeface(Typeface.SERIF);
        status = text("", 16, Color.WHITE);
        status.setPadding(0, space, 0, space);
        text(server.getHost(), 13, 0xff99aaa9);
        retry = new Button(this);
        retry.setText("Подключиться снова");
        retry.setAllCaps(false);
        retry.setOnClickListener(v -> connect());
        cover.addView(retry);
        root.addView(cover);
        CookieManager.getInstance().setAcceptCookie(false);
        WebStorage.getInstance().deleteAllData();
        connect();
    }

    private TextView text(String value, int size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setGravity(Gravity.CENTER);
        cover.addView(view);
        return view;
    }

    private void connect() {
        int token = ++attempt;
        cover.setVisibility(View.VISIBLE);
        retry.setVisibility(View.GONE);
        status.setText("Подключаемся к домашнему Mac…");
        discard();
        root.postDelayed(() -> {
            if (attempt == token && cover.isShown()) failed();
        }, 20000);
        resolver.execute(() -> {
            boolean available = resolvesToTailnet();
            runOnUiThread(() -> {
                if (attempt != token) return;
                if (available) open(); else failed();
            });
        });
    }

    // Reject public/captive DNS answers before showing a pairing form.
    private boolean resolvesToTailnet() {
        try {
            InetAddress[] results = InetAddress.getAllByName(server.getHost());
            for (InetAddress address : results) {
                byte[] b = address.getAddress();
                boolean ipv4 = b.length == 4 && b[0] == 100 && (b[1] & 192) == 64;
                boolean ipv6 = b.length == 16 && b[0] == (byte)0xfd && b[1] == 0x7a
                        && b[2] == 0x11 && b[3] == 0x5c && b[4] == (byte)0xa1 && b[5] == (byte)0xe0;
                if (!ipv4 && !ipv6) return false;
            }
            return results.length > 0;
        } catch (UnknownHostException e) {
            return false;
        }
    }

    private boolean trusted(Uri url) {
        return server.getScheme().equals(url.getScheme())
                && server.getEncodedAuthority().equals(url.getEncodedAuthority());
    }

    private void open() {
        WebView web = new WebView(this);
        page = web;
        web.setBackgroundColor(getColor(R.color.night));
        web.setSaveEnabled(false);
        web.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !trusted(request.getUrl());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (trusted(request.getUrl())) return null;
                return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && view == page) failed();
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse res) {
                if (req.isForMainFrame() && view == page) failed();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (view == page && trusted(Uri.parse(url))) {
                    attempt++;
                    cover.setVisibility(View.GONE);
                }
            }
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view == page) failed();
                return true;
            }
        });
        root.addView(web, 0);
        web.loadUrl(server.toString());
    }

    private void failed() {
        attempt++;
        cover.setVisibility(View.VISIBLE);
        status.setText("Нет связи с Mac. Проверьте Tailscale на обоих устройствах и запустите make kepos-remote на Mac.");
        retry.setVisibility(View.VISIBLE);
        discard();
    }

    private void discard() {
        if (page == null) return;
        WebView old = page;
        page = null;
        root.removeView(old);
        old.destroy();
    }

    @Override protected void onDestroy() {
        attempt++;
        resolver.shutdownNow();
        discard();
        super.onDestroy();
    }
}
