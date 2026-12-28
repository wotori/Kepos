package dev.kepos.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;

// Android grants a temporary URI for the one document the user selected.
// No gallery permission, persisted URI, filesystem path or Javascript bridge.
final class AttachmentPicker {
    static final int REQUEST = 83;
    private static final List<String> TYPES = List.of("image/jpeg", "image/png", "image/webp",
            "image/heic", "image/heif", "image/avif", "application/pdf", "text/plain", "text/csv", "text/markdown");
    private WebView source;
    private String page;
    private ValueCallback<Uri[]> pending;
    private boolean choosing;

    boolean open(Activity activity, WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        String url = view.getUrl();
        if (choosing || !view.isShown() || url == null || !VoicePermission.chat(Uri.parse(url))
                || params.getMode() != FileChooserParams.MODE_OPEN) return false;
        ArrayList<String> types = new ArrayList<>();
        for (String entry : params.getAcceptTypes()) {
            for (String type : entry.split(",")) {
                if (TYPES.contains(type.trim())) types.add(type.trim());
            }
        }
        if (types.isEmpty()) return false;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]))
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        source = view;
        page = url;
        pending = callback;
        choosing = true;
        try {
            activity.startActivityForResult(intent, REQUEST);
        } catch (ActivityNotFoundException | SecurityException error) {
            choosing = false;
            cancel();
            Toast.makeText(activity, "Не удалось открыть выбор файла.", Toast.LENGTH_SHORT).show();
        }
        return true;
    }

    static boolean accepts(String start, String current, Uri uri) {
        return start != null && start.equals(current) && VoicePermission.chat(Uri.parse(start))
                && uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null;
    }

    void result(WebView current, int resultCode, Intent data) {
        choosing = false;
        Uri uri = resultCode == Activity.RESULT_OK && data != null ? data.getData() : null;
        finish(current != null && current == source && accepts(page, current.getUrl(), uri)
                ? new Uri[]{uri} : null);
    }

    void cancel() {
        finish(null);
    }

    private void finish(Uri[] result) {
        ValueCallback<Uri[]> callback = pending;
        pending = null;
        source = null;
        page = null;
        if (callback != null) callback.onReceiveValue(result);
    }
}
