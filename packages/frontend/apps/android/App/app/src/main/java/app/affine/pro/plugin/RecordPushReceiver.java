package app.affine.pro.plugin;

import android.Manifest;
import android.app.BroadcastOptions;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Android UnifiedPush. A wake is only a reason to check for a live, unread notice. */
public final class RecordPushReceiver extends BroadcastReceiver {
    private static final String FROM = "org.unifiedpush.android.connector.";
    private static final String TO = "org.unifiedpush.android.distributor.";
    private static final String CHANNEL = "private-record-alerts";
    private static final String TITLE = "Hashieh";
    private static final int NOTICE = 19747;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ThreadPoolExecutor JOBS = new ThreadPoolExecutor(
        0, 1, 15, TimeUnit.SECONDS, new ArrayBlockingQueue<>(8));

    private static final class Pending {
        final String token;
        final String distributor;
        final CompletableFuture<String> result = new CompletableFuture<>();

        Pending(String token, String distributor) {
            this.token = token;
            this.distributor = distributor;
        }
    }

    private static volatile Pending pending;

    private static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE);
    }

    private static String random(int n) {
        byte[] bytes = new byte[n];
        RANDOM.nextBytes(bytes);
        return encode(bytes);
    }

    private static void coordinate(byte[] point, int start, byte[] value) {
        int length = Math.min(32, value.length);
        System.arraycopy(value, value.length - length, point, start + 32 - length, length);
    }

    private static JSONObject keys() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        // The content is ignored, never used to authorize or compose a notification.
        ECPublicKey pub = (ECPublicKey) generator.generateKeyPair().getPublic();
        byte[] point = new byte[65];
        point[0] = 4;
        coordinate(point, 1, pub.getW().getAffineX().toByteArray());
        coordinate(point, 33, pub.getW().getAffineY().toByteArray());
        return new JSONObject().put("p256dh", encode(point)).put("auth", random(16));
    }

    private static boolean provider(Context context, String distributor) {
        return distributor.length() <= 255 && distributor.matches("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+") &&
            !context.getPackageManager().queryBroadcastReceivers(
                new Intent(TO + "REGISTER").setPackage(distributor), 0).isEmpty();
    }

    private static void send(Context context, String distributor, String token,
                             String action, String value) {
        Intent event = new Intent(TO + action).setPackage(distributor).putExtra("token", token);
        // Only interactive enrollment waits for a reply on a short deadline.
        if (action.equals("REGISTER")) {
            event.addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
                .putExtra("vapid", value).putExtra("message", TITLE);
        }
        if (action.equals("MESSAGE_ACK")) event.putExtra("id", value);
        if (Build.VERSION.SDK_INT >= 34) {
            BroadcastOptions options = BroadcastOptions.makeBasic().setShareIdentityEnabled(true);
            context.sendBroadcast(event, null, options.toBundle());
        } else {
            if (!action.equals("MESSAGE_ACK")) {
                PendingIntent identity = PendingIntent.getBroadcast(context, 0,
                    new Intent().setPackage("org.unifiedpush.dummy_app"), PendingIntent.FLAG_IMMUTABLE);
                event.putExtra("pi", identity);
            }
            context.sendBroadcast(event);
        }
    }

    public static void prompted(Context context) {
        context.getSharedPreferences(CHANNEL, 0).edit().putBoolean("asked", true).apply();
    }

    public static String permission(Context context) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return context.getSharedPreferences(CHANNEL, 0).getBoolean("asked", false) ? "denied" : "default";
        }
        NotificationManager notices = context.getSystemService(NotificationManager.class);
        if (!notices.areNotificationsEnabled()) return "denied";
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = notices.getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE)
                return "denied";
        }
        return "granted";
    }

    private static JSONObject status(boolean supported, String transport, String permission,
                                     boolean enabled) throws Exception {
        return new JSONObject().put("native", "android").put("supported", supported)
            .put("transport", transport).put("permission", permission).put("enabled", enabled);
    }

    private static JSONObject command(String action) throws Exception {
        return new JSONObject().put("action", action);
    }

    private static void remove(Context context, JSONObject device, boolean expire) throws Exception {
        new RecordPushStore(context).clear();
        context.getSystemService(NotificationManager.class).cancel(NOTICE);
        if (device == null) return;
        try {
            send(context, device.getString("distributor"), device.getString("token"), "UNREGISTER", null);
        } catch (Exception ignored) {}
        if (expire) {
            try {
                RecordPushHttp.wake(context, device, command("expire"));
            } catch (Exception ignored) {}
        }
    }

    public static synchronized void signOut(Context context, String origin) {
        try {
            JSONObject device = new RecordPushStore(context).read();
            if (device != null && origin.equals(device.getString("origin"))) remove(context, device, true);
        } catch (Exception ignored) {}
    }

    public static synchronized JSONObject request(Context context, String origin, String account,
                                                   String action, String access) throws Exception {
        RecordPushHttp.validateOrigin(origin);
        if (account == null || account.isEmpty() || account.length() > 512) throw new IllegalArgumentException();
        RecordPushStore store = new RecordPushStore(context);
        JSONObject device = store.read();
        if (device != null && (!origin.equals(device.getString("origin")) ||
            !account.equals(device.getString("account"))))
            return status(false, "unavailable", "unsupported", false);
        String permission = permission(context);
        if (action.equals("disable")) {
            remove(context, device, true);
            RecordPushHttp.setup(context, origin, account, access, command("disable"));
            return status(true, "configured", permission, false);
        }
        if (!action.equals("status") && !action.equals("enable")) throw new IllegalArgumentException();
        if (device != null && !permission.equals("granted")) {
            remove(context, device, true);
            device = null;
        }
        JSONObject check = command("status");
        if (device != null) {
            check.put("endpoint", device.getString("endpoint"));
            check.put("credential", device.getString("credential"));
        }
        JSONObject config = RecordPushHttp.setup(context, origin, account, access, check);
        if (config.isNull("distributor") || config.isNull("publicKey"))
            return status(true, "disabled", permission, false);
        String distributor = config.getString("distributor");
        String key = config.getString("publicKey");
        if (!provider(context, distributor) || !key.matches("[A-Za-z0-9_-]{87}"))
            return status(false, "unavailable", "unsupported", false);
        boolean enabled = device != null && distributor.equals(device.getString("distributor")) &&
            config.optBoolean("enabled");
        if (!action.equals("enable") || enabled || !permission.equals("granted"))
            return status(true, "configured", permission, enabled);

        if (device != null) remove(context, device, true);
        Pending registration = new Pending(random(32), distributor);
        pending = registration;
        JSONObject current = null;
        try {
            send(context, distributor, registration.token, "REGISTER", key);
            String endpoint = registration.result.get(10, TimeUnit.SECONDS);
            if (endpoint == null || !permission(context).equals("granted"))
                throw new IllegalStateException();
            String credential = random(32);
            current = new JSONObject().put("origin", origin).put("account", account)
                .put("token", registration.token).put("distributor", distributor)
                .put("endpoint", endpoint).put("credential", credential).put("seen", new JSONArray());
            store.write(current);
            JSONObject result = RecordPushHttp.setup(context, origin, account, access,
                command("enable").put("distributor", distributor).put("endpoint", endpoint)
                .put("credential", credential).put("key", key).put("keys", keys()));
            if (!result.optBoolean("enabled") || !permission(context).equals("granted"))
                throw new IllegalStateException();
            return status(true, "configured", "granted", true);
        } catch (Exception failed) {
            if (current != null) remove(context, current, true);
            else send(context, distributor, registration.token, "UNREGISTER", null);
            throw failed;
        } finally {
            pending = null;
        }
    }

    private static boolean matches(String sender, String target, String token, String saved) {
        return (sender == null || sender.equals(target)) && MessageDigest.isEqual(
            token.getBytes(StandardCharsets.UTF_8), saved.getBytes(StandardCharsets.UTF_8));
    }

    private static boolean endpoint(String value) {
        return value != null && value.startsWith("https://") &&
            value.getBytes(StandardCharsets.UTF_8).length <= 1000;
    }

    @Override public void onReceive(Context context, Intent intent) {
        try {
            String action = intent.getAction();
            String token = intent.getStringExtra("token");
            String id = intent.getStringExtra("id");
            String sender = Build.VERSION.SDK_INT >= 34 ? getSentFromPackage() : null;
            if (action == null || !action.startsWith(FROM) || token == null || token.length() > 100 ||
                (id != null && id.getBytes(StandardCharsets.UTF_8).length > 100)) return;
            String value = intent.getStringExtra("endpoint");
            if (action.equals(FROM + "NEW_ENDPOINT") && !endpoint(value)) return;
            // Do not wait on the registration lock to complete the callback.
            Pending attempt = pending;
            if (attempt != null && matches(sender, attempt.distributor, token, attempt.token)) {
                if (action.equals(FROM + "NEW_ENDPOINT")) {
                    if (id != null) send(context, attempt.distributor, token, "MESSAGE_ACK", id);
                    attempt.result.complete(value);
                    return;
                }
                if (action.equals(FROM + "REGISTRATION_FAILED") || action.equals(FROM + "UNREGISTERED")) {
                    attempt.result.complete(null);
                    return;
                }
            }
            if (action.equals(FROM + "MESSAGE")) {
                byte[] encrypted = intent.getByteArrayExtra("bytesMessage");
                if (encrypted == null || encrypted.length < 1 || encrypted.length > 4096) return;
            } else if (!action.equals(FROM + "NEW_ENDPOINT") && !action.equals(FROM + "UNREGISTERED")) {
                // A temporary fallback distributor was not approved by the operator.
                return;
            }
            PendingResult result = goAsync();
            try {
                JOBS.execute(() -> {
                    try {
                        receive(context.getApplicationContext(), action, token, sender, id, value);
                    } catch (Exception ignored) {
                        // Never log subscription URLs, keys or provider payloads.
                    } finally {
                        result.finish();
                    }
                });
            } catch (RejectedExecutionException full) {
                result.finish();
            }
        } catch (RuntimeException ignored) {
            // An exported receiver can get malformed extras.
        }
    }

    private static synchronized void receive(Context context, String action, String token,
                                              String sender, String id, String value) throws Exception {
        RecordPushStore store = new RecordPushStore(context);
        JSONObject device = store.read();
        if (device == null) return;
        String distributor = device.getString("distributor");
        if (!matches(sender, distributor, token, device.getString("token"))) return;
        if (id != null) send(context, distributor, token, "MESSAGE_ACK", id);
        if (action.equals(FROM + "UNREGISTERED") || !permission(context).equals("granted")) {
            remove(context, device, true);
            return;
        }
        try {
            if (action.equals(FROM + "NEW_ENDPOINT")) {
                if (!value.equals(device.getString("endpoint")) &&
                    RecordPushHttp.wake(context, device, command("rotate").put("endpoint", value))
                        .optBoolean("enabled")) store.write(device.put("endpoint", value));
                return;
            }
            JSONArray seen = device.getJSONArray("seen");
            if (id != null && !id.isEmpty()) {
                for (int i = 0; i < seen.length(); i++) if (id.equals(seen.getString(i))) return;
            }
            if (!RecordPushHttp.wake(context, device, command("claim")).optBoolean("show") ||
                !permission(context).equals("granted")) return;
            if (id != null && !id.isEmpty()) {
                seen.put(id);
                if (seen.length() > 16) seen.remove(0);
                store.write(device);
            }
            show(context);
        } catch (RecordPushHttp.Refused refused) {
            remove(context, device, false);
        }
    }

    @SuppressWarnings("deprecation")
    private static void show(Context context) {
        NotificationManager notices = context.getSystemService(NotificationManager.class);
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= 26) {
            notices.createNotificationChannel(new NotificationChannel(
                CHANNEL, TITLE, NotificationManager.IMPORTANCE_DEFAULT));
            builder = new Notification.Builder(context, CHANNEL);
        } else {
            builder = new Notification.Builder(context);
        }
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch != null) builder.setContentIntent(
            PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE));
        notices.notify(NOTICE, builder.setContentTitle(TITLE)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true).setAutoCancel(true).build());
    }
}
