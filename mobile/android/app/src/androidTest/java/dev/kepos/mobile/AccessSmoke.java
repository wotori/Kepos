package dev.kepos.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.PermissionRequest;
import android.widget.Button;
import android.widget.EditText;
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
        finish(ready.get() && safe ? Activity.RESULT_OK : Activity.RESULT_CANCELED, result);
    }
}
