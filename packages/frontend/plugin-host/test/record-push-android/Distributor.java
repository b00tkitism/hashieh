package org.example.affine.pushprovider;

import android.app.BroadcastOptions;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/** Synthetic local UnifiedPush peer. No network permission. */
public final class Distributor extends BroadcastReceiver {
    private static final String FROM = "org.unifiedpush.android.distributor.";
    private static final String TO = "org.unifiedpush.android.connector.";
    private static final String ENDPOINT = "https://provider.fixture.invalid/delivery/";

    // The test driver reads only these counters, never subscription data.
    private static void mark(Context context, String key) {
        SharedPreferences markers = context.getSharedPreferences("markers", 0);
        markers.edit().putInt(key, markers.getInt(key, 0) + 1).commit();
    }

    @Override public void onReceive(Context context, Intent intent) {
        String client = context.getPackageName().replace("pushprovider", "pushclient");
        SharedPreferences store = context.getSharedPreferences("fixture", 0);
        String token = store.getString("token", null);
        String action = intent.getAction();
        String id = intent.getStringExtra("id");
        Intent event;
        if (action == null) return;
        if (action.startsWith(FROM) && !client.equals(getSentFromPackage())) return;
        if (action.equals(FROM + "REGISTER")) {
            String key = intent.getStringExtra("vapid");
            token = intent.getStringExtra("token");
            if (token == null || key == null || key.length() != 87) return;
            if ((intent.getFlags() & Intent.FLAG_RECEIVER_FOREGROUND) != 0)
                mark(context, "interactive-registration");
            store.edit().putString("token", token).apply();
            event = new Intent(TO + "NEW_ENDPOINT").putExtra("endpoint", ENDPOINT + "1");
            id = "registration";
        } else if (action.equals(FROM + "MESSAGE_ACK") && token != null &&
            token.equals(intent.getStringExtra("token"))) {
            mark(context, "ack-" + id);
            return;
        } else if (action.equals(FROM + "UNREGISTER")) {
            // Keep the old fixture token for one deliberate post-sign-out wake.
            store.edit().putBoolean("removed", true).apply();
            return;
        } else if ("fixture.prepare".equals(action)) {
            mark(context, "prepared");
            return;
        } else if ("fixture.rotate".equals(action)) {
            event = new Intent(TO + "NEW_ENDPOINT").putExtra("endpoint", ENDPOINT + "2");
        } else if ("fixture.wake".equals(action)) {
            event = new Intent(TO + "MESSAGE").putExtra("bytesMessage", new byte[128]);
        } else return;
        BroadcastOptions options = BroadcastOptions.makeBasic().setShareIdentityEnabled(true);
        event.setPackage(client).addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
            .putExtra("token", token).putExtra("id", id);
        if (action.startsWith(FROM)) {
            context.sendBroadcast(event, null, options.toBundle());
            return;
        }
        if (token == null || id == null) return;
        String marker = "finished-" + id;
        // Wait for the production receiver's goAsync() work, including
        // ignored messages after sign-out which deliberately have no ACK.
        context.sendOrderedBroadcast(event, null, options.toBundle(), new BroadcastReceiver() {
            @Override public void onReceive(Context app, Intent result) {
                mark(app, marker);
            }
        }, null, 0, null, null);
    }
}
