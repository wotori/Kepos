package dev.kepos.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.content.IntentFilter;
import android.view.MotionEvent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.PermissionRequest;
import android.widget.Button;
import android.widget.EditText;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

// Explicit opt-in smoke tests on a disposable emulator. No login, microphone
// capture or real credentials are required.
public final class AccessSmoke extends Instrumentation {
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    private static <T> T find(View view, Class<T> type) {
        if (type.isInstance(view)) return type.cast(view);
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup)view;
            for (int i = 0; i < group.getChildCount(); i++) {
                T child = find(group.getChildAt(i), type);
                if (child != null) return child;
            }
        }
        return null;
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        Activity activity = startActivitySync(new Intent(getTargetContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        View root = activity.getWindow().getDecorView();
        if (activity.getResources().getBoolean(R.bool.kepos_ekza)) {
            ekza(root, result);
            return;
        }
        AtomicBoolean valid = new AtomicBoolean();
        runOnMainSync(() -> {
            EditText field = find(root, EditText.class);
            Button button = find(root, Button.class);
            if (field == null || button == null || field.length() == 0) return;
            String address = field.getText().toString();
            field.setText("https://bad.trycloudflare.com.evil.example/");
            button.performClick();
            valid.set(field.getError() != null && find(root, WebView.class) == null);
            field.setText(address);
            button.performClick();
        });
        AtomicBoolean ready = new AtomicBoolean();
        for (int i = 0; i < 80 && valid.get() && !ready.get(); i++) {
            SystemClock.sleep(250);
            runOnMainSync(() -> {
                WebView web = find(root, WebView.class);
                if (web != null && web.getUrl() != null) {
                    String host = Uri.parse(web.getUrl()).getHost();
                    ready.set("cf-cloudflare-quicktunnels.cloudflareaccess.com".equals(host)
                            && web.getTitle() != null && web.getTitle().contains("Cloudflare Access")
                            && web.getProgress() == 100 && !find(root, EditText.class).isShown());
                }
            });
        }
        result.putBoolean("invalidLinkRejected", valid.get());
        result.putBoolean("reachedSignIn", ready.get());
        finish(ready.get() ? Activity.RESULT_OK : Activity.RESULT_CANCELED, result);
    }

    private void ekza(View root, Bundle result) {
        boolean google = googleReturn();
        result.putBoolean("googleReturn", google);
        String chat = "https://kepos.ekza.io/";
        Uri origin = Uri.parse(chat);
        String[] audio = {PermissionRequest.RESOURCE_AUDIO_CAPTURE};
        boolean safe = VoicePermission.allowed(origin, chat + "?chat=example", audio)
                && !VoicePermission.allowed(origin, null, audio)
                && !VoicePermission.allowed(origin, chat, new String[]{})
                && !VoicePermission.allowed(origin, chat, new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE})
                && !VoicePermission.allowed(origin, chat, new String[]{audio[0], PermissionRequest.RESOURCE_VIDEO_CAPTURE});
        for (String other : new String[]{"https://www.ekza.io/login", "https://hub.ekza.io/",
                "https://kepos.ekza.io.evil.example", "https://kepos.ekza.io@evil.example",
                "http://kepos.ekza.io/", "https://kepos.ekza.io:8788/", "file:///local", "null"}) {
            safe &= !VoicePermission.allowed(Uri.parse(other), chat, audio)
                    && !VoicePermission.allowed(origin, other, audio);
        }
        result.putBoolean("restrictedMicrophone", safe);
        Uri document = Uri.parse("content://com.android.providers.media.documents/document/image%3A1");
        boolean picker = AttachmentPicker.accepts(chat, chat, document)
                && !AttachmentPicker.accepts(chat, chat + "?chat=other", document)
                && !AttachmentPicker.accepts(chat, chat, Uri.parse("file:///private.txt"))
                && !AttachmentPicker.accepts(chat, chat, null)
                && !AttachmentPicker.accepts("https://www.ekza.io/", "https://www.ekza.io/", document);
        result.putBoolean("restrictedPicker", picker);
        android.content.res.AssetManager assets = getTargetContext().getAssets();
        boolean bundled = KeposAssets.open(assets, "GET", "/").getStatusCode() == 200
                && KeposAssets.open(assets, "GET", "/picker.js").getStatusCode() == 200
                && KeposAssets.open(assets, "POST", "/").getStatusCode() == 404;
        for (String invalid : new String[]{"/assets/missing.js", "/assets/../picker.js",
                "/assets/%2e%2e%2fpicker.js", "/api", "/other.html"}) {
            bundled &= KeposAssets.open(assets, "GET", invalid).getStatusCode() == 404;
        }
        result.putBoolean("bundledInterface", bundled);
        AtomicBoolean ready = new AtomicBoolean();
        for (int i = 0; i < 100 && !ready.get(); i++) {
            SystemClock.sleep(250);
            runOnMainSync(() -> {
                WebView web = find(root, WebView.class);
                if (web != null && chat.equals(web.getUrl()) && web.getProgress() == 100
                        && "Kepos · Ekza".equals(web.getTitle())) {
                    web.evaluateJavascript("!!(document.querySelector('#picker button') && navigator.mediaDevices"
                            + " && navigator.mediaDevices.getUserMedia && window.AudioWorkletNode)",
                            value -> ready.set("true".equals(value)));
                }
            });
        }
        result.putBoolean("reachedEkzaWithAudio", ready.get());
        boolean opens = ready.get() && opensDocuments(root);
        result.putBoolean("opensDocuments", opens);
        finish(ready.get() && safe && google && bundled && picker && opens
                ? Activity.RESULT_OK : Activity.RESULT_CANCELED, result);
    }

    // Exercise a genuine WebView file input on the test device. Intercept
    // ACTION_OPEN_DOCUMENT and cancel it before any personal file is visible.
    private boolean opensDocuments(View root) {
        IntentFilter filter = new IntentFilter(Intent.ACTION_OPEN_DOCUMENT);
        filter.addCategory(Intent.CATEGORY_OPENABLE);
        try {
            filter.addDataType("*/*");
        } catch (IntentFilter.MalformedMimeTypeException e) {
            return false;
        }
        ActivityMonitor picker = addMonitor(filter, new ActivityResult(Activity.RESULT_CANCELED, null), true);
        try {
            CountDownLatch inserted = new CountDownLatch(1);
            runOnMainSync(() -> find(root, WebView.class).evaluateJavascript(
                    "const probe = document.createElement('input'); probe.type = 'file';"
                    + "probe.accept = 'image/jpeg,image/png,application/pdf';"
                    + "probe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:9999';"
                    + "document.body.append(probe);", ignored -> inserted.countDown()));
            if (!inserted.await(5, TimeUnit.SECONDS)) return false;
            SystemClock.sleep(350);
            runOnMainSync(() -> {
                WebView web = find(root, WebView.class);
                long down = SystemClock.uptimeMillis();
                for (int kind : new int[]{MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP}) {
                    MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), kind, 50, 50, 0);
                    web.dispatchTouchEvent(event);
                    event.recycle();
                }
            });
            for (int i = 0; i < 50 && picker.getHits() == 0; i++) SystemClock.sleep(100);
            return picker.getHits() == 1;
        } catch (InterruptedException e) {
            return false;
        } finally {
            removeMonitor(picker);
        }
    }

    // Test the same intent syntax Chrome uses, including process recreation,
    // without visiting Google or submitting any account credentials.
    private boolean googleReturn() {
        GoogleSignIn flow = new GoogleSignIn(getTargetContext());
        Uri start = flow.start().getData();
        String state = start.getQueryParameter("state");
        if (state == null || start.getQueryParameter("android").length() != 43) return false;
        try {
            String link = "intent://signin/google?state=" + state + "&code=" + "a".repeat(36)
                    + "#Intent;scheme=dev.kepos.mobile;package=dev.kepos.mobile;end";
            Intent callback = Intent.parseUri(link, Intent.URI_INTENT_SCHEME);
            callback.addCategory(Intent.CATEGORY_BROWSABLE);
            if (callback.resolveActivity(getTargetContext().getPackageManager()) == null
                    || flow.take(Intent.parseUri(link.replace(state, "b".repeat(43)), Intent.URI_INTENT_SCHEME)) != null
                    || flow.take(Intent.parseUri(link.replace("signin/", "wrong/"), Intent.URI_INTENT_SCHEME)) != null)
                return false;
            GoogleSignIn.Grant grant = new GoogleSignIn(getTargetContext()).take(callback);
            if (grant == null || grant.cancelled() || flow.take(callback) != null) return false;
            String current = flow.start().getData().getQueryParameter("state");
            GoogleSignIn.Grant cancel = flow.take(new Intent(Intent.ACTION_VIEW,
                    Uri.parse("dev.kepos.mobile://signin/google?state=" + current + "&error=cancelled")));
            if (cancel == null || !cancel.cancelled()) return false;
            ArrayList<String> cookies = new ArrayList<>();
            String suffix = "; Path=/api/studio; HttpOnly; SameSite=Lax; Max-Age=";
            for (String name : new String[]{"ekza_studio_session", "ekza_studio_refresh"}) {
                cookies.add(name + "=" + suffix + "0; Secure");
                cookies.add(name + ".0=example" + suffix + "90; Secure");
                cookies.add(name + ".1=" + suffix + "0; Secure");
                cookies.add(name + ".2=" + suffix + "0; Secure");
            }
            cookies.add("ekza_studio_expiry=12345678" + suffix + "90; Secure");
            if (!GoogleSignIn.validCookies(cookies)) return false;
            cookies.add("not_a_session=example" + suffix + "90; Secure");
            if (GoogleSignIn.validCookies(cookies)) return false;
            // Exercise the WebView cookie API with isolated, non-routable test data.
            CountDownLatch done = new CountDownLatch(1);
            AtomicBoolean saved = new AtomicBoolean();
            cookies.remove(cookies.size() - 1);
            runOnMainSync(() -> GoogleSignIn.installAt("https://example.invalid", cookies, ok -> {
                saved.set(ok);
                done.countDown();
            }));
            return done.await(5, TimeUnit.SECONDS) && saved.get();
        } catch (Exception e) {
            return false;
        }
    }
}
