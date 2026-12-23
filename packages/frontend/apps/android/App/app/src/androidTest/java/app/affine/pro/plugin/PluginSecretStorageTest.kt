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
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class PluginSecretStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val file = context.filesDir.resolve("datastore/${UUID.randomUUID()}.preferences_pb")
    private val store = PreferenceDataStoreFactory.create { file }
    private val secrets = PluginSecretStorage(store)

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
}
