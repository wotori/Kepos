package dev.kepos.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.Locale;
import java.util.stream.Collectors;

// No network recognizer, JavaScript interface or persistent audio. This
// fallback is available only on devices with Android's on-device engine.
final class DeviceDictation {
    static final int REQUEST_CODE = 82;
    private final Activity owner;
    private final WebView view;
    private SpeechRecognizer speech;
    private AlertDialog prompt;
    private boolean requesting;
    private Context language;
    private int attempt;
    private final Runnable timeout = () -> {
        cancel();
        notice(R.string.voice_timeout);
    };

    DeviceDictation(Activity owner, WebView view) {
        this.owner = owner;
        this.view = view;
        this.language = owner;
    }

    private boolean current() {
        String url = view.getUrl();
        return url != null && view.isShown() && !owner.isFinishing() && !owner.isDestroyed()
                && VoicePermission.chat(Uri.parse(url));
    }

    void install() {
        if (!current() || Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(owner))
            return;
        try (BufferedReader input = new BufferedReader(new InputStreamReader(
                owner.getResources().openRawResource(R.raw.device_dictation)))) {
            view.evaluateJavascript(input.lines().collect(Collectors.joining("\n")), null);
        } catch (java.io.IOException ignored) {
            // Text chat remains available.
        }
    }

    boolean handle(WebResourceRequest request) {
        if (!"kepos:dictate".equals(request.getUrl().toString())) return false;
        if (!request.isForMainFrame() || !request.hasGesture() || !current() || requesting || speech != null
                || Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(owner)) return true;
        requesting = true;
        // The user may have switched Kepos to a language other than Android's.
        // Only accept our two page locales, never a request-supplied locale.
        int token = ++attempt;
        view.evaluateJavascript("document.documentElement.lang", value -> {
            if (!requesting || token != attempt) return;
            if (!current()) {
                cancel();
                return;
            }
            language = owner;
            if ("\"ru\"".equals(value) || "\"zh-CN\"".equals(value)) {
                Configuration config = new Configuration(owner.getResources().getConfiguration());
                config.setLocale("\"zh-CN\"".equals(value) ? Locale.SIMPLIFIED_CHINESE : Locale.forLanguageTag("ru-RU"));
                language = owner.createConfigurationContext(config);
            }
            if (owner.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
                permissionResult(true);
            else owner.requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, REQUEST_CODE);
        });
        return true;
    }

    void permissionResult(boolean granted) {
        if (!requesting) return;
        requesting = false;
        if (!current() || Build.VERSION.SDK_INT < 31) return;
        if (!granted) {
            notice(R.string.voice_permission);
            return;
        }
        try {
            SpeechRecognizer active = SpeechRecognizer.createOnDeviceSpeechRecognizer(owner);
            speech = active;
            prompt = new AlertDialog.Builder(owner)
                    .setTitle(language.getString(R.string.voice_question))
                    .setMessage(language.getString(R.string.voice_start))
                    .setNegativeButton(language.getString(R.string.voice_cancel), (d, which) -> cancel())
                    .setOnCancelListener(d -> cancel())
                    .setPositiveButton(language.getString(R.string.voice_done), null)
                    .show();
            prompt.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                if (speech == active) active.stopListening();
            });
            active.setRecognitionListener(new RecognitionListener() {
                public void onReadyForSpeech(Bundle p) {
                    if (active == speech) prompt.setMessage(language.getString(R.string.voice_listening));
                }
                public void onResults(Bundle results) {
                    if (active != speech) return;
                    ArrayList<String> words = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    if (words == null || words.isEmpty() || words.get(0).trim().isEmpty()) {
                        onError(SpeechRecognizer.ERROR_NO_MATCH);
                        return;
                    }
                    cancel();
                    if (!current()) return;
                    String text = JSONObject.quote(words.get(0).trim());
                    view.evaluateJavascript("location.origin === 'https://kepos.ekza.io' && window.keposPhoneDraft?.("
                            + text + ")", value -> {
                        if (!"true".equals(value)) notice(R.string.voice_draft_changed);
                    });
                }
                public void onError(int code) {
                    if (active != speech) return;
                    cancel();
                    notice(code == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE
                            || code == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                            ? R.string.voice_missing
                            : R.string.voice_error);
                }
                public void onEndOfSpeech() {
                    if (active == speech) prompt.setMessage(language.getString(R.string.voice_reading));
                }
                public void onBeginningOfSpeech() {}
                public void onRmsChanged(float rms) {}
                public void onBufferReceived(byte[] bytes) {}
                public void onPartialResults(Bundle results) {}
                public void onEvent(int type, Bundle params) {}
            });
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE, language.getString(R.string.voice_locale))
                    .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            active.startListening(intent);
            view.postDelayed(timeout, 90000);
        } catch (RuntimeException unavailable) {
            cancel();
            notice(R.string.voice_unavailable);
        }
    }

    private void notice(int message) {
        Toast.makeText(owner, language.getString(message), Toast.LENGTH_LONG).show();
    }

    void cancel() {
        attempt++;
        view.removeCallbacks(timeout);
        requesting = false;
        SpeechRecognizer active = speech;
        speech = null;
        if (active != null) active.destroy();
        if (prompt != null) prompt.dismiss();
        prompt = null;
    }
}
