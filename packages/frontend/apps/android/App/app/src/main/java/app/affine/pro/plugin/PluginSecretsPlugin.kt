package app.affine.pro.plugin

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import app.affine.pro.utils.authDataStoreCorruptionHandler
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import timber.log.Timber

private val Context.pluginSecretStore: DataStore<Preferences> by preferencesDataStore(
    name = "plugin-secrets",
    corruptionHandler = authDataStoreCorruptionHandler,
)

/**
 * Credentials of editor plugins, encrypted with a Keystore key for each plugin and account.
 * Device backups contain only ciphertext, which another device cannot read.
 */
internal class PluginSecretStorage(private val store: DataStore<Preferences>) {
    private val cipher = TokenCipher()

    // Two first writes at once must not each create a key.
    private val writing = Mutex()

    /** Null also if the key is gone, for example after restoring a backup. */
    suspend fun get(plugin: String, account: String, key: String): String? =
        store.data.first()[name(plugin, account, key)]?.let { cipher.decrypt(alias(plugin, account), it) }

    suspend fun set(plugin: String, account: String, key: String, value: String) = writing.withLock {
        val encrypted = cipher.encrypt(alias(plugin, account), value)
        store.edit { it[name(plugin, account, key)] = encrypted }
        Unit
    }

    suspend fun delete(plugin: String, account: String, key: String) {
        store.edit { it.remove(name(plugin, account, key)) }
    }

    suspend fun keys(plugin: String, account: String): List<String> =
        store.data.first().asMap().keys.map { JSONArray(it.name) }
            .filter { it.getString(0) == plugin && it.getString(1) == account }
            .map { it.getString(2) }

    /** Without an account, this deletes the values of every account. */
    suspend fun clear(plugin: String, account: String?) = writing.withLock {
        val accounts = mutableSetOf<String>()
        store.edit { values ->
            for (key in values.asMap().keys.toList()) {
                val (owner, scope) = JSONArray(key.name).let { it.getString(0) to it.getString(1) }
                if (owner == plugin && (account == null || account == scope)) {
                    accounts.add(scope)
                    values -= key
                }
            }
        }
        accounts.forEach { cipher.reset(alias(plugin, it)) }
    }

    private fun name(plugin: String, account: String, key: String) =
        stringPreferencesKey(JSONArray(listOf(plugin, account, key)).toString())

    private fun alias(plugin: String, account: String) =
        "plugin-secrets:${JSONArray(listOf(plugin, account))}"
}

/** Answers the requests of plugin-host/types/preload.d.ts. Never log their values. */
@CapacitorPlugin(name = "PluginSecrets")
class PluginSecretsPlugin : Plugin() {
    private val storage by lazy { PluginSecretStorage(context.applicationContext.pluginSecretStore) }

    @PluginMethod fun get(call: PluginCall) = answer(call) {
        JSObject().put("value", storage.get(call.plugin(), call.account(), call.getStringEnsure("key")))
    }

    @PluginMethod fun set(call: PluginCall) = answer(call) {
        storage.set(
            call.plugin(), call.account(), call.getStringEnsure("key"), call.getStringEnsure("value"),
        )
        JSObject()
    }

    @PluginMethod fun delete(call: PluginCall) = answer(call) {
        storage.delete(call.plugin(), call.account(), call.getStringEnsure("key"))
        JSObject()
    }

    @PluginMethod fun keys(call: PluginCall) = answer(call) {
        JSObject().put("keys", JSArray(storage.keys(call.plugin(), call.account())))
    }

    @PluginMethod fun clear(call: PluginCall) = answer(call) {
        storage.clear(call.plugin(), call.getString("account"))
        JSObject()
    }

    private fun PluginCall.plugin() = getStringEnsure("plugin")
    private fun PluginCall.account() = getStringEnsure("account")

    private fun answer(call: PluginCall, block: suspend () -> JSObject) {
        launch(Dispatchers.IO) {
            try {
                call.resolve(block())
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Timber.w("Plugin secret storage failed: ${error.javaClass.simpleName}")
                call.reject("Plugin secret storage failed")
            }
        }
    }
}
