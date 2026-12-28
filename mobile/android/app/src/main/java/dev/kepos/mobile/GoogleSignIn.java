package dev.kepos.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
import android.webkit.CookieManager;

import java.io.IOException;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;

/**
 * Google runs in the system browser. Only the initiating app has the PKCE
 * verifier, even if Android reclaims its process while the browser is open.
 * Exchange the single-use code directly with Hub, outside WebView history.
 */
final class GoogleSignIn {
    static final String HUB = "https://hub.ekza.io";
    private static final String GOOGLE = HUB + "/auth/google";
    private static final long LIFETIME = 600_000;
    private static final Pattern CALLBACK = Pattern.compile(
            "dev[.]kepos[.]mobile://signin/google[?]state=([A-Za-z0-9_-]{43})&(?:code=([A-Za-z0-9_-]{20,128})|error=cancelled)");
    private static final Pattern SESSION = Pattern.compile(
            "(ekza_studio_(?:session|refresh)(?:[.][0-2])?|ekza_studio_expiry)=([A-Za-z0-9._~-]{0,2800}); "
            + "Path=/api/studio; HttpOnly; SameSite=Lax; Max-Age=([0-9]+); Secure", Pattern.CASE_INSENSITIVE);
    private final SharedPreferences pending;

    GoogleSignIn(Context context) {
        pending = context.getSharedPreferences("google-pkce", Context.MODE_PRIVATE);
        if (!fresh()) cancel();
    }

    private boolean fresh() {
        long age = System.currentTimeMillis() - pending.getLong("created", 0);
        return age >= 0 && age < LIFETIME;
    }

    void cancel() {
        pending.edit().clear().apply();
    }

    private static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE);
    }

    Intent start() {
        SecureRandom random = new SecureRandom();
        byte[] secret = new byte[48], nonce = new byte[32];
        random.nextBytes(secret);
        random.nextBytes(nonce);
        String verifier = encode(secret), state = encode(nonce);
        String challenge;
        try {
            challenge = encode(MessageDigest.getInstance("SHA-256")
                    .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
        pending.edit().putString("state", state).putString("verifier", verifier)
                .putLong("created", System.currentTimeMillis()).apply();
        Uri login = Uri.parse(GOOGLE).buildUpon()
                .appendQueryParameter("android", challenge).appendQueryParameter("state", state).build();
        return new Intent(Intent.ACTION_VIEW, login).addCategory(Intent.CATEGORY_BROWSABLE);
    }

    static final class Grant {
        private final String code;
        private final String verifier;
        Grant(String code, String verifier) {
            this.code = code;
            this.verifier = verifier;
        }
        boolean cancelled() { return code == null; }

        List<String> exchange() throws IOException {
            if (cancelled()) throw new IOException();
            // The two alphabet-validated fields cannot contain JSON delimiters.
            byte[] body = ("{\"code\":\"" + code + "\",\"verifier\":\"" + verifier + "\"}")
                    .getBytes(StandardCharsets.US_ASCII);
            HttpsURLConnection http = (HttpsURLConnection) new URL(GOOGLE + "?android=exchange").openConnection();
            try {
                http.setInstanceFollowRedirects(false);
                http.setUseCaches(false);
                http.setConnectTimeout(10000);
                http.setReadTimeout(30000);
                http.setRequestMethod("POST");
                http.setRequestProperty("Content-Type", "application/json");
                http.setDoOutput(true);
                http.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = http.getOutputStream()) { out.write(body); }
                if (http.getResponseCode() != 204) throw new IOException();
                List<String> cookies = new ArrayList<>();
                for (Map.Entry<String, List<String>> entry : http.getHeaderFields().entrySet()) {
                    if ("Set-Cookie".equalsIgnoreCase(entry.getKey())) cookies.addAll(entry.getValue());
                }
                if (!validCookies(cookies)) throw new IOException();
                return cookies;
            } finally {
                http.disconnect();
            }
        }
    }

    Grant take(Intent intent) {
        if (!Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return null;
        Matcher match = CALLBACK.matcher(intent.getDataString());
        if (!match.matches() || !match.group(1).equals(pending.getString("state", null))) return null;
        String verifier = pending.getString("verifier", "");
        boolean valid = fresh() && verifier.matches("[A-Za-z0-9_-]{64}");
        cancel();
        return valid ? new Grant(match.group(2), verifier) : null;
    }

    // Reject partial sessions, duplicates, foreign domains or script-readable
    // cookies before changing the WebView's cookie store.
    static boolean validCookies(List<String> cookies) {
        Set<String> names = new HashSet<>();
        for (String cookie : cookies) {
            Matcher m = SESSION.matcher(cookie);
            if (!m.matches() || !names.add(m.group(1))) return false;
            boolean cleared = m.group(2).isEmpty();
            if (cleared != "0".equals(m.group(3))) return false;
            if (cleared && (m.group(1).endsWith(".0") || m.group(1).endsWith("_expiry"))) return false;
        }
        return names.size() == 9;
    }

    static void install(List<String> cookies, Consumer<Boolean> complete) {
        installAt(HUB, cookies, complete);
    }

    static void installAt(String origin, List<String> cookies, Consumer<Boolean> complete) {
        CookieManager jar = CookieManager.getInstance();
        int[] remaining = {cookies.size()};
        boolean[] success = {true};
        for (String value : cookies) {
            jar.setCookie(origin + "/api/studio/", value, accepted -> {
                success[0] &= accepted;
                if (--remaining[0] == 0) {
                    jar.flush();
                    complete.accept(success[0]);
                }
            });
        }
    }
}
