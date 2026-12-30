package dev.kepos.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.ScrollView;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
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
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.List;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private final ExecutorService resolver = Executors.newSingleThreadExecutor();
    private Uri server;
    private FrameLayout root;
    private LinearLayout cover;
    private ScrollView sheet;
    private EditText link;
    private boolean quick;
    private boolean ekza;
    private boolean background;
    private boolean inFlow;
    private boolean resumeRenderer;
    private GoogleSignIn google;
    private VoicePermission microphone;
    private DeviceDictation dictation;
    private final AttachmentPicker documents = new AttachmentPicker();
    private TextView status;
    private Button retry;
    private WebView page;
    private int attempt;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        quick = getResources().getBoolean(R.bool.kepos_quick);
        ekza = getResources().getBoolean(R.bool.kepos_ekza);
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
        if (quick) {
            text(getString(R.string.quick_mode), 12, 0xff99aaa9);
            link = new EditText(this);
            link.setText(getString(R.string.kepos_server));
            link.setHint("https://….trycloudflare.com");
            link.setTextSize(15);
            link.setTextColor(Color.WHITE);
            link.setHintTextColor(0xff99aaa9);
            link.setMaxLines(3);
            link.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI
                    | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            link.setImeOptions(EditorInfo.IME_ACTION_GO);
            link.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
            link.setOnEditorActionListener((view, action, event) -> {
                if (action != EditorInfo.IME_ACTION_GO) return false;
                connect();
                return true;
            });
            cover.addView(link, new LinearLayout.LayoutParams(-1, -2));
        } else {
            text(server.getHost(), 13, 0xff99aaa9);
        }
        retry = new Button(this);
        retry.setText(quick ? R.string.open_kepos : R.string.reconnect);
        retry.setAllCaps(false);
        retry.setOnClickListener(v -> connect());
        cover.addView(retry);
        sheet = new ScrollView(this);
        sheet.setFillViewport(true);
        sheet.setBackgroundColor(getColor(R.color.night));
        sheet.addView(cover);
        root.addView(sheet);
        CookieManager.getInstance().setAcceptCookie(quick || ekza);
        if (!ekza) WebStorage.getInstance().deleteAllData();
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::leave);
        }
        if (ekza) google = new GoogleSignIn(this);
        if (quick) showAddress();
        else if (!returnFromGoogle(getIntent())) connect();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        returnFromGoogle(intent);
    }

    private boolean returnFromGoogle(Intent intent) {
        if (google == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
        GoogleSignIn.Grant grant = google.take(intent);
        setIntent(new Intent(this, MainActivity.class));
        if (grant == null || grant.cancelled()) {
            Toast.makeText(this, grant == null ? R.string.expired_link
                    : R.string.google_cancelled, Toast.LENGTH_LONG).show();
            return false;
        }
        int token = ++attempt;
        discard();
        sheet.setVisibility(View.VISIBLE);
        retry.setVisibility(View.GONE);
        status.setText(R.string.google_sign_in);
        resolver.execute(() -> {
            try {
                List<String> cookies = grant.exchange();
                runOnUiThread(() -> {
                    if (attempt != token || isFinishing()) return;
                    GoogleSignIn.install(cookies, ok -> {
                        if (attempt != token || isFinishing()) return;
                        if (ok) connect(); else googleFailed();
                    });
                });
            } catch (IOException | RuntimeException e) {
                runOnUiThread(() -> { if (attempt == token) googleFailed(); });
            }
        });
        return true;
    }

    private void googleFailed() {
        status.setText(R.string.google_failed);
        retry.setVisibility(View.VISIBLE);
    }

    private void leave() {
        if (inFlow && page != null) {
            immersive(false);
            page.evaluateJavascript("document.querySelector('#artStream[open] .close')?.click()", null);
        } else if (ekza && page != null && page.canGoBack()) page.goBack();
        else if (quick && page != null) showAddress();
        else finish();
    }

    private void immersive(boolean enabled) {
        if (enabled == inFlow) return;
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller == null) return;
        inFlow = enabled;
        controller.setSystemBarsBehavior(enabled
                ? WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                : WindowInsetsController.BEHAVIOR_DEFAULT);
        if (enabled) controller.hide(WindowInsets.Type.systemBars());
        else controller.show(WindowInsets.Type.systemBars());
    }

    // Android 11 and 12 use this callback. Android 13+ uses the platform
    // dispatcher registered in onCreate, including predictive back gestures.
    @android.annotation.SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        leave();
    }

    private void showAddress() {
        attempt++;
        discard();
        sheet.setVisibility(View.VISIBLE);
        retry.setVisibility(View.VISIBLE);
        status.setText(R.string.quick_address);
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
        if (quick) {
            String address = link.getText().toString().trim();
            if (!address.matches("https://(?!login[.])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]trycloudflare[.]com/?")) {
                link.setError(getString(R.string.quick_address_error));
                return;
            }
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(link.getWindowToken(), 0);
            server = Uri.parse(address.endsWith("/") ? address : address + "/");
        }
        int token = ++attempt;
        sheet.setVisibility(View.VISIBLE);
        retry.setVisibility(View.GONE);
        status.setText(ekza ? R.string.connecting_ekza : R.string.connecting_home);
        discard();
        root.postDelayed(() -> {
            if (attempt == token && sheet.isShown()) failed();
        }, 20000);
        if (quick || ekza) {
            open();
            return;
        }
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
        if (!server.getScheme().equals(url.getScheme())) return false;
        String host = url.getEncodedAuthority();
        if (server.getEncodedAuthority().equals(host)) return true;
        if (ekza) return "www.ekza.io".equals(host) || "ekza.io".equals(host);
        return quick && "https".equals(url.getScheme())
                && ("login.trycloudflare.com".equals(host)
                    || "cf-cloudflare-quicktunnels.cloudflareaccess.com".equals(host));
    }

    private void open() {
        WebView web = new WebView(this);
        page = web;
        if (ekza) {
            microphone = new VoicePermission(this, web, documents);
            web.setWebChromeClient(microphone);
            dictation = new DeviceDictation(this, web);
        } else if (!quick) {
            // Only our paired host can signal the reading surface. No JS bridge.
            web.setWebChromeClient(new android.webkit.WebChromeClient() {
                @Override public void onReceivedTitle(WebView view, String title) {
                    if (view == page) immersive("Kepos · Flow".equals(title)
                            && view.getUrl() != null && trusted(Uri.parse(view.getUrl())));
                }
            });
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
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
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (view == page) immersive(false);
                if (view == page) documents.cancel();
                if (view == page && microphone != null) microphone.cancel();
                if (view == page && dictation != null) dictation.cancel();
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (view == page && dictation != null && dictation.handle(request)) return true;
                if (google != null && view == page && request.isForMainFrame() && request.hasGesture()
                        && "https".equals(uri.getScheme()) && "hub.ekza.io".equals(uri.getEncodedAuthority())
                        && "/auth/google".equals(uri.getPath())) {
                    try {
                        startActivity(google.start());
                    } catch (ActivityNotFoundException e) {
                        google.cancel();
                        Toast.makeText(MainActivity.this, R.string.google_browser, Toast.LENGTH_LONG).show();
                    }
                    return true;
                }
                return !trusted(uri);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (ekza && VoicePermission.chat(uri)) {
                    return KeposAssets.open(getAssets(), request.getMethod(), uri.getEncodedPath());
                }
                if (trusted(uri)) return null;
                if (ekza && !request.isForMainFrame() && "https".equals(uri.getScheme())
                        && "hub.ekza.io".equals(uri.getEncodedAuthority())
                        && uri.getEncodedPath() != null
                        && uri.getEncodedPath().startsWith("/api/studio/ekza/")) return null;
                if (quick && !request.isForMainFrame() && "https".equals(uri.getScheme())
                        && "challenges.cloudflare.com".equals(uri.getEncodedAuthority())) return null;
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
                    if (google != null && VoicePermission.chat(Uri.parse(url))) google.cancel();
                    attempt++;
                    sheet.setVisibility(View.GONE);
                    if (dictation != null && VoicePermission.chat(Uri.parse(url))) dictation.install();
                }
            }
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view == page) {
                    // Android may reclaim a background renderer. Recover only
                    // an OS eviction, never loop on an actual renderer crash.
                    resumeRenderer = ekza && background && !detail.didCrash();
                    failed();
                }
                return true;
            }
        });
        root.addView(web, 0);
        web.loadUrl(server.toString());
    }

    private void failed() {
        attempt++;
        if (quick) {
            showAddress();
            status.setText(R.string.quick_unavailable);
            return;
        }
        sheet.setVisibility(View.VISIBLE);
        status.setText(ekza ? R.string.ekza_unavailable
                : R.string.mac_unavailable);
        retry.setVisibility(View.VISIBLE);
        discard();
    }

    private void discard() {
        immersive(false);
        if (page == null) return;
        documents.cancel();
        if (microphone != null) microphone.visible(false);
        if (dictation != null) dictation.cancel();
        dictation = null;
        microphone = null;
        WebView old = page;
        page = null;
        root.removeView(old);
        old.destroy();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == AttachmentPicker.REQUEST) documents.result(page, resultCode, data);
        else super.onActivityResult(requestCode, resultCode, data);
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == VoicePermission.REQUEST_CODE && microphone != null)
            microphone.result(results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED);
        if (code == DeviceDictation.REQUEST_CODE && dictation != null)
            dictation.permissionResult(results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED);
    }

    @Override protected void onStart() {
        super.onStart();
        background = false;
        if (resumeRenderer) {
            resumeRenderer = false;
            if (page == null) connect();
        }
        if (microphone != null) microphone.visible(true);
    }

    @Override protected void onStop() {
        background = true;
        if (ekza) {
            CookieManager cookies = CookieManager.getInstance();
            resolver.execute(cookies::flush);
        }
        if (microphone != null) microphone.visible(false);
        if (dictation != null) dictation.cancel();
        super.onStop();
    }

    @Override protected void onDestroy() {
        attempt++;
        resolver.shutdownNow();
        discard();
        super.onDestroy();
    }
}
