package com.primesyntax.vigil;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Configuration du bot hébergé (token, clé du relais), chiffrée par une clé qui ne sort pas du téléphone. */
final class BotConfig {
    private static final String ALIAS = "rempart-hote";

    private BotConfig() { }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("hote", Context.MODE_PRIVATE); }

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias(ALIAS)) {
            KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            g.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return g.generateKey();
        }
        return (SecretKey) ks.getKey(ALIAS, null);
    }

    static boolean enabled(Context c) { return prefs(c).contains("data"); }

    static void save(Context c, JSONObject o) throws Exception {
        Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
        x.init(Cipher.ENCRYPT_MODE, key());
        byte[] d = x.doFinal(o.toString().getBytes(StandardCharsets.UTF_8));
        prefs(c).edit().putString("iv", Base64.encodeToString(x.getIV(), Base64.NO_WRAP)).putString("data", Base64.encodeToString(d, Base64.NO_WRAP)).commit();
    }

    static JSONObject load(Context c) {
        try {
            Cipher x = Cipher.getInstance("AES/GCM/NoPadding");
            x.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(prefs(c).getString("iv", ""), Base64.NO_WRAP)));
            return new JSONObject(new String(x.doFinal(Base64.decode(prefs(c).getString("data", ""), Base64.NO_WRAP)), StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    static void clear(Context c) { prefs(c).edit().clear().commit(); }
}
