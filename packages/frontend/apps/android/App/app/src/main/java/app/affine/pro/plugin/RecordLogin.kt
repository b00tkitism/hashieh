package app.affine.pro.plugin

import java.security.MessageDigest
import java.text.ParsePosition
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/** Local session metadata only. An offline read never needs a login credential. */
internal object RecordLogin {
    fun utcMillis(value: String): Long? = listOf(
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
        "yyyy-MM-dd'T'HH:mm:ss'Z'",
    ).firstNotNullOfOrNull { pattern ->
        val position = ParsePosition(0)
        val parsed = SimpleDateFormat(pattern, Locale.US).apply {
            isLenient = false
            timeZone = TimeZone.getTimeZone("UTC")
        }.parse(value, position)
        parsed?.time?.takeIf { position.index == value.length }
    }

    fun snapshot(
        id: String,
        refreshExpiry: String,
        absoluteExpiry: String,
        now: Long = System.currentTimeMillis(),
    ): Pair<String, Long>? {
        if (id.isBlank()) return null
        val until = minOf(utcMillis(refreshExpiry) ?: return null, utcMillis(absoluteExpiry) ?: return null)
        if (until <= now) return null
        val binding = MessageDigest.getInstance("SHA-256")
            .digest("record-page-login\u0000$id".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(Locale.ROOT, it) }
        return binding to until
    }
}
