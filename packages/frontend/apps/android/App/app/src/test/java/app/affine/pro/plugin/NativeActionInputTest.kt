package app.affine.pro.plugin

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.util.UUID

class NativeActionInputTest {
    private val id = UUID.randomUUID().toString()
    private val owner = "org.example.command"
    private val command = "example-test.action"

    @Test
    fun onlyAParameterlessApprovedRouteOrCurrentLauncherIdIsRecognized() {
        assertEquals("affine://plugin/$owner/action/$command",
            NativeActionInput.route("deepLink", owner, command, id))
        assertEquals("affine://plugin/$owner/shortcut/$id",
            NativeActionInput.route("shortcut", owner, command, id))
        for (invalid in listOf(".", "..", "", "a/callback", "foo?state=unknown", "foo#bar", "a%2fb")) {
            assertNull(NativeActionInput.route("deepLink", owner, invalid, id))
        }
        assertNull(NativeActionInput.route("shortcut", owner, command, "plugins-off"))
        assertNull(NativeActionInput.route("deepLink", "invalid", command, id))
        assertNull(NativeActionInput.route("callback", owner, command, id))
    }

    @Test
    fun aSecondReviewCannotOverwriteTheNameOrTypeOfTheFirst() {
        val review = NativeActionInput.Review<Triple<String, Int, String>>()
        val first = Triple("one.txt", 5, "text/plain")
        val second = Triple("two.csv", 5, "text/csv")
        assertFalse(review.matches(first))
        assertTrue(review.freeze(first))
        assertTrue(review.freeze(first.copy()))
        assertFalse(review.freeze(second))
        assertFalse(review.matches(second))
        assertTrue(review.matches(first))
    }

    @Test
    fun namesAndTypeLabelsCannotExposeLocationsOrDisguiseAFile() {
        assertTrue(NativeActionInput.validName("یادداشت.txt"))
        for (invalid in listOf(".", "..", "  ", "../name", "a\\b", "name\u202e.txt", "a\nb")) {
            assertFalse(NativeActionInput.validName(invalid))
        }
        assertEquals("text/plain", NativeActionInput.contentType("TEXT/PLAIN"))
        assertEquals("application/octet-stream", NativeActionInput.contentType("text/private/foo"))
        assertFalse(NativeActionInput.validTitle("Title\nHidden"))
    }

    @Test
    fun theNativeStreamMustMatchExactlyTheApprovedSize() {
        val bytes = "اشتراک".toByteArray()
        assertArrayEquals(bytes, NativeActionInput.read(ByteArrayInputStream(bytes), bytes.size))
        for (size in listOf(-1, 0, bytes.size - 1, bytes.size + 1, NativeActionInput.FILE_LIMIT + 1)) {
            assertNull(NativeActionInput.read(ByteArrayInputStream(bytes), size))
        }
        assertArrayEquals(byteArrayOf(), NativeActionInput.read(ByteArrayInputStream(byteArrayOf()), 0))
    }
}
