package app.affine.pro.plugin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordLoginTest {
    private val early = "1970-01-01T00:00:05.001Z"
    private val late = "1970-01-01T00:01:00Z"

    @Test
    fun usesTheEarlierNativeDeadlineAndPinsTheLoginAcrossRefresh() {
        val first = requireNotNull(RecordLogin.snapshot("one", early, late, 0))
        assertEquals(5001L, first.second)
        assertTrue(first.first.matches(Regex("[a-f0-9]{64}")))
        assertEquals(first, RecordLogin.snapshot("one", late, early, 1))
        assertEquals(first.first, RecordLogin.snapshot("one", late, late, 1)?.first)
        assertNotEquals(first.first, RecordLogin.snapshot("two", early, late, 1)?.first)
    }

    @Test
    fun rejectsMissingMalformedOrExpiredSignIns() {
        assertNull(RecordLogin.snapshot("", early, late, 0))
        assertNull(RecordLogin.snapshot("one", early, late, 5001))
        assertNull(RecordLogin.snapshot("one", late, early, 5002))
        assertNull(RecordLogin.snapshot("one", early, "1970-02-31T00:00:00Z", 0))
        assertNull(RecordLogin.snapshot("one", "1970-01-01T00:01:00Z-extra", late, 0))
    }
}
