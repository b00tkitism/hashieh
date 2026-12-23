package app.affine.pro.plugin

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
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
import java.util.UUID
import javax.crypto.AEADBadTagException

private val Context.pluginSecretStore: DataStore<Preferences> by preferencesDataStore(
    name = "plugin-secrets",
    corruptionHandler = authDataStoreCorruptionHandler,
)

/**
 * Credentials of editor plugins, each encrypted with a Keystore key of its own. TokenCipher
 * replaces a key that fails, so a shared key would take the other values with it.
 * Device backups contain only ciphertext, which another device cannot read.
 */
internal class PluginSecretStorage(
    private val store: DataStore<Preferences>,
    private val cipher: TokenCipher = TokenCipher(),
) {
    // A read must not lose its key to a write that replaces the value.
    private val lock = Mutex()

    /** Null also if the key is gone, for example after restoring a backup. Other failures throw. */
    suspend fun get(plugin: String, account: String, key: String): String? = lock.withLock {
        val saved = store.data.first()[name(plugin, account, key)] ?: return@withLock null
        try {
            cipher.decryptOrThrow(alias(saved), saved.substringAfter(':'))
        } catch (_: AEADBadTagException) {
            null
        }
    }

    suspend fun set(plugin: String, account: String, key: String, value: String) = lock.withLock {
        // The previous value and its key stay until this one is saved.
        val id = UUID.randomUUID().toString()
        val saved = "$id:${cipher.encrypt(alias(id), value)}"
        val name = name(plugin, account, key)
        edit { values -> listOfNotNull(values[name]).also { values[name] = saved } }
    }

    suspend fun delete(plugin: String, account: String, key: String) = lock.withLock {
        val name = name(plugin, account, key)
        edit { values -> listOfNotNull(values[name]).also { values.remove(name) } }
    }

    suspend fun keys(plugin: String, account: String): List<String> =
        store.data.first().asMap().keys.map { JSONArray(it.name) }
            .filter { it.getString(0) == plugin && it.getString(1) == account }
            .map { it.getString(2) }

    /** Without an account, this deletes the values of every account. */
    suspend fun clear(plugin: String, account: String?) = lock.withLock {
        edit { values ->
            val owned = values.asMap().filterKeys { key ->
                val owner = JSONArray(key.name)
                owner.getString(0) == plugin && (account == null || owner.getString(1) == account)
            }
            owned.keys.forEach { values -= it }
            owned.values.map { it.toString() }
        }
    }

    /** [change] returns the values that it removed. Their keys are deleted once that is saved. */
    private suspend fun edit(change: (MutablePreferences) -> List<String>) {
        var removed = emptyList<String>()
        store.edit { removed = change(it) }
        for (saved in removed) {
            // A leftover key protects nothing, so it is no reason to report a failure.
            runCatching { cipher.reset(alias(saved)) }
        }
    }

    private fun name(plugin: String, account: String, key: String) =
        stringPreferencesKey(JSONArray(listOf(plugin, account, key)).toString())

    /** A saved value starts with the ID of its key. */
    private fun alias(saved: String) = "plugin-secret:${saved.substringBefore(':')}"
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
