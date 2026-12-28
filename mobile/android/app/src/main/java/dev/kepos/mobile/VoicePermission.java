package dev.kepos.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;
import android.webkit.WebView;

// Android's runtime permission belongs to the APK. Each new WebView request
// still needs its own live origin and foreground check, including after a redirect.
final class VoicePermission extends WebChromeClient {
    static final int REQUEST_CODE = 81;
    private final Activity activity;
    private final WebView view;
    private final AttachmentPicker documents;
    private PermissionRequest pending;
    private boolean visible = true;
    private boolean waiting;

    VoicePermission(Activity activity, WebView view, AttachmentPicker documents) {
        this.documents = documents;
        this.activity = activity;
        this.view = view;
    }

    @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> callback, FileChooserParams params) {
        return visible && web == view && documents.open(activity, web, callback, params);
    }

    static boolean chat(Uri url) {
        return url != null && "https".equals(url.getScheme())
                && "kepos.ekza.io".equals(url.getEncodedAuthority());
    }

    static boolean allowed(Uri origin, String page, String[] resources) {
        return chat(origin) && page != null && chat(Uri.parse(page))
                && resources != null && resources.length == 1
                && PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0]);
    }

    private boolean current(PermissionRequest request) {
        return visible && view.isShown() && !activity.isFinishing() && !activity.isDestroyed()
                && allowed(request.getOrigin(), view.getUrl(), request.getResources());
    }

    private boolean enabled() {
        return activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    @Override public void onPermissionRequest(PermissionRequest request) {
        if (waiting || !current(request)) {
            request.deny();
        } else if (enabled()) {
            request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pending = request;
            waiting = true;
            activity.requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQUEST_CODE);
        }
    }

    @Override public void onPermissionRequestCanceled(PermissionRequest request) {
        if (pending == request) pending = null;
    }

    void result(boolean granted) {
        waiting = false;
        PermissionRequest request = pending;
        pending = null;
        if (request == null) return;
        if (granted && enabled() && current(request)) {
            request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else request.deny();
    }

    void cancel() {
        PermissionRequest request = pending;
        pending = null;
        if (request != null) request.deny();
    }

    void visible(boolean value) {
        visible = value;
        if (!value) cancel();
    }
}
