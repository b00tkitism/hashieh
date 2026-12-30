package app.affine.pro.plugin

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import java.security.ProviderException
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class PluginSecretStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val file = context.filesDir.resolve("datastore/${UUID.randomUUID()}.preferences_pb")
    private val store = PreferenceDataStoreFactory.create { file }
    private val cipher = UnreliableCipher()
    private val secrets = PluginSecretStorage(store, cipher)

    @After
    fun tearDown() = runBlocking {
        secrets.clear("org.example.a", null)
        secrets.clear("org.example.b", null)
        file.delete()
        Unit
    }

    @Test
    fun keepsPluginsAndAccountsApartAndEncrypted() = runBlocking {
        secrets.set("org.example.a", "alice", "token", "secret-one")
        secrets.set("org.example.a", "bob", "token", "secret-two")
        secrets.set("org.example.b", "alice", "token", "secret-three")

        assertEquals("secret-one", secrets.get("org.example.a", "alice", "token"))
        assertEquals("secret-two", secrets.get("org.example.a", "bob", "token"))
        assertEquals(listOf("token"), secrets.keys("org.example.b", "alice"))
        assertFalse(store.data.first().toString().contains("secret-"))

        secrets.clear("org.example.a", null)
        assertNull(secrets.get("org.example.a", "alice", "token"))
        assertNull(secrets.get("org.example.a", "bob", "token"))
        assertEquals("secret-three", secrets.get("org.example.b", "alice", "token"))
    }

    @Test
    fun simultaneousFirstWritesShareOneKey() = runBlocking {
        List(8) { index ->
            async { secrets.set("org.example.a", "alice", "key-$index", "value-$index") }
        }.awaitAll()

        repeat(8) { assertEquals("value-$it", secrets.get("org.example.a", "alice", "key-$it")) }
    }

    @Test
    fun failedEncryptionKeepsEveryOtherValue() = runBlocking {
        secrets.set("org.example.a", "alice", "refresh", "secret-one")
        secrets.set("org.example.a", "alice", "access", "secret-two")

        cipher.failures = 1
        secrets.set("org.example.a", "alice", "access", "secret-three")
        assertEquals("secret-one", secrets.get("org.example.a", "alice", "refresh"))
        assertEquals("secret-three", secrets.get("org.example.a", "alice", "access"))

        cipher.failures = 2
        assertThrows(ProviderException::class.java) {
            runBlocking { secrets.set("org.example.a", "alice", "access", "secret-four") }
        }
        cipher.failures = 0
        assertEquals("secret-one", secrets.get("org.example.a", "alice", "refresh"))
        assertEquals("secret-three", secrets.get("org.example.a", "alice", "access"))
    }

    @Test
    fun onlyLostKeysLookLikeMissingValues() = runBlocking {
        secrets.set("org.example.a", "alice", "token", "secret-one")

        cipher.failures = 1
        assertThrows(ProviderException::class.java) {
            runBlocking { secrets.get("org.example.a", "alice", "token") }
        }
        assertEquals("secret-one", secrets.get("org.example.a", "alice", "token"))

        cipher.resetAll()
        assertNull(secrets.get("org.example.a", "alice", "token"))
        secrets.set("org.example.a", "alice", "token", "secret-two")
        assertEquals("secret-two", secrets.get("org.example.a", "alice", "token"))
    }

    /** The real Keystore, which fails the next [failures] times. */
    private class UnreliableCipher : TokenCipher() {
        var failures = 0
        private val used = mutableSetOf<String>()

        override fun encryptWithAlias(alias: String, plaintext: String): String {
            failIfAsked()
            return super.encryptWithAlias(alias, plaintext)
        }

        override fun decryptOrThrow(endpoint: String, encoded: String): String {
            failIfAsked()
            used.add(endpoint)
            return super.decryptOrThrow(endpoint, encoded)
        }

        /** What restoring a backup on another device does. */
        fun resetAll() = used.forEach { reset(it) }

        private fun failIfAsked() {
            if (failures > 0) {
                failures--
                throw ProviderException("Keystore is busy")
            }
        }
    }
}
