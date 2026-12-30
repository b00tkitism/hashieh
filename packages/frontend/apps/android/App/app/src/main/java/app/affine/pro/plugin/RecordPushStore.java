package app.affine.pro.plugin;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Kept outside backups, separate from account tokens and plugin storage. */
final class RecordPushStore {
    private static final String ALIAS = "betteraffine.native.record.push.v1";
    private final AtomicFile file;

    RecordPushStore(Context context) {
        file = new AtomicFile(new File(context.getNoBackupFilesDir(), "record-push.bin"));
    }

    private static KeyStore keyStore() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private static SecretKey key() throws Exception {
        KeyStore store = keyStore();
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator creator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        creator.init(new KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return creator.generateKey();
    }

    JSONObject read() throws Exception {
        if (!file.getBaseFile().exists()) return null;
        try {
            byte[] data = file.readFully();
            if (data.length < 28 || data.length > 16384) throw new IllegalStateException();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, data, 0, 12));
            return new JSONObject(new String(
                cipher.doFinal(data, 12, data.length - 12), StandardCharsets.UTF_8));
        } catch (Exception failure) {
            clear();
            return null;
        }
    }

    void write(JSONObject value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] iv = cipher.getIV();
        byte[] encrypted = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
        if (iv.length != 12 || encrypted.length > 16372) throw new IllegalStateException();
        FileOutputStream out = file.startWrite();
        try {
            out.write(iv);
            out.write(encrypted);
            file.finishWrite(out);
        } catch (Exception failure) {
            file.failWrite(out);
            throw failure;
        }
    }

    void clear() throws Exception {
        file.delete();
        KeyStore store = keyStore();
        if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
    }
}
