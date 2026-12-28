package dev.kepos.mobile;

import android.content.res.AssetManager;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Map;

/** Respond only for the exact Ekza chat origin, preserving its HTTPS identity
 * for Hub sessions, the microphone and the audio worklet. No network fallback. */
final class KeposAssets {
    private static final Map<String, String> HEADERS = Map.of(
            "Cache-Control", "private, no-store",
            "X-Content-Type-Options", "nosniff",
            "X-Kepos-UI", "apk",
            "Referrer-Policy", "no-referrer",
            "Content-Security-Policy", "default-src 'none'; script-src 'self'; worker-src 'self'; "
                    + "style-src 'self' 'unsafe-inline'; connect-src https://hub.ekza.io wss://hub.ekza.io; "
                    + "img-src 'self' data:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");

    static WebResourceResponse open(AssetManager assets, String method, String path) {
        if (!"GET".equals(method) || path == null) return missing();
        if (path.isEmpty() || "/".equals(path)) path = "/index.html";
        String type;
        if ("/index.html".equals(path)) type = "text/html";
        else if ("/kepos.svg".equals(path)) type = "image/svg+xml";
        else if ("/picker.css".equals(path) || path.matches("/assets/[a-zA-Z0-9_.-]+[.]css")) type = "text/css";
        else if ("/picker.js".equals(path) || "/katex.js".equals(path)
                || path.matches("/assets/[a-zA-Z0-9_.-]+[.]js")) type = "text/javascript";
        else return missing();
        try {
            InputStream data = assets.open("kepos" + path);
            return new WebResourceResponse(type, "UTF-8", 200, "OK", HEADERS, data);
        } catch (IOException e) {
            return missing();
        }
    }

    private static WebResourceResponse missing() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                HEADERS, new ByteArrayInputStream(new byte[0]));
    }
}
