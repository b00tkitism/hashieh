package app.affine.pro.plugin;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.HttpsURLConnection;

/** Both routes are fixed. No endpoint or account credential reaches the WebView. */
final class RecordPushHttp {
    static final class Refused extends IOException {}

    static void validateOrigin(String origin) throws Exception {
        URI url = new URI(origin);
        if (!"https".equals(url.getScheme()) || url.getHost() == null ||
            url.getRawUserInfo() != null || !url.getRawPath().isEmpty() ||
            url.getRawQuery() != null || url.getRawFragment() != null ||
            origin.length() > 2048) throw new IllegalArgumentException();
    }

    static JSONObject setup(Context context, String origin, String account, String access,
                            JSONObject data) throws Exception {
        return request(context, origin, "native", access, data.put("account", account));
    }

    static JSONObject wake(Context context, JSONObject device, JSONObject data) throws Exception {
        return request(context, device.getString("origin"), "wake", device.getString("credential"),
            data.put("previous", device.getString("endpoint")));
    }

    private static JSONObject request(Context context, String origin, String path, String token,
                                      JSONObject data) throws Exception {
        validateOrigin(origin);
        if (token == null || token.isEmpty()) throw new Refused();
        HttpsURLConnection connection = (HttpsURLConnection)
            new URI(origin + "/api/extension-push/" + path).toURL().openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(3000);
            connection.setDoOutput(true);
            connection.setUseCaches(false);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Cookie", "");
            connection.setRequestProperty("X-Affine-Client-Kind", "native");
            connection.setRequestProperty("X-Affine-Record-Push", "1");
            connection.setRequestProperty("X-Affine-Version",
                context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            byte[] bytes = data.put("platform", "android").toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
            int code = connection.getResponseCode();
            if (code == 401 || code == 403) throw new Refused();
            if (code != 200) throw new IOException();
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream reply = new ByteArrayOutputStream();
                byte[] chunk = new byte[1024];
                int n;
                while ((n = input.read(chunk)) != -1) {
                    if (reply.size() + n > 4096) throw new IOException();
                    reply.write(chunk, 0, n);
                }
                return new JSONObject(new String(reply.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            connection.disconnect();
        }
    }
}
