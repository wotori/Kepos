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
import android.widget.Button;
import android.widget.EditText;
import java.util.concurrent.atomic.AtomicBoolean;

// Explicit opt-in smoke test for the Quick build on a disposable emulator.
// Stops at the Access login screen. Never enters an email, PIN or Kepos code.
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
}
