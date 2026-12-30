package org.example.affine.pushclient;

import android.app.Activity;
import android.os.Bundle;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import app.affine.pro.plugin.RecordPushReceiver;

/** Test-only activity for driving production registration in an isolated emulator. */
public final class Client extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String action = getIntent().getStringExtra("action");
        String origin = getIntent().getStringExtra("origin");
        String marker = getIntent().getStringExtra("marker");
        // This fixture trusts only its ephemeral loopback test certificate.
        if (origin == null || !origin.matches("https://10\\.0\\.2\\.2:[0-9]{1,5}")) {
            finish();
            return;
        }
        // Keep this synthetic foreground activity alive during consent.
        // Android can freeze a cached process as soon as its last UI closes.
        // The driver separately removes the process before testing a wake.
        new Thread(() -> {
            JSONObject result;
            try {
                if ("signout".equals(action)) {
                    RecordPushReceiver.signOut(getApplicationContext(), origin);
                    result = new JSONObject().put("signedOut", true);
                } else {
                    if ("denied".equals(action))
                        RecordPushReceiver.prompted(getApplicationContext());
                    result = RecordPushReceiver.request(getApplicationContext(), origin,
                        "fixture", "denied".equals(action) ? "enable" : action, "synthetic-active-login");
                }
            } catch (Exception failure) {
                result = new JSONObject();
                try {
                    result.put("failure", failure.getClass().getName());
                    result.put("step", failure.getStackTrace()[0].getLineNumber());
                } catch (Exception ignored) {}
            }
            try (OutputStream out = openFileOutput("result", MODE_PRIVATE)) {
                out.write(result.put("marker", marker).toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) {
                // The driver detects a missing result by its request ID.
            } finally {
                runOnUiThread(this::finish);
            }
        }).start();
    }
}
