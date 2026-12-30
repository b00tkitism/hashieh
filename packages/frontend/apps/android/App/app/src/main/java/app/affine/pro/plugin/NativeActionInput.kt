package app.affine.pro.plugin

import java.io.InputStream

/** Values accepted at the native boundary. No incoming paths or query strings. */
internal object NativeActionInput {
    const val FILE_LIMIT = 4 * 1024 * 1024
    private val id = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
    private val plugin = Regex("[a-z][a-z0-9-]*(?:\\.[a-z][a-z0-9-]*)+")
    private val command = Regex("[a-zA-Z0-9._-]{1,200}")
    private val mime = Regex("[a-z0-9!#$&^_.+-]{1,64}/[a-z0-9!#$&^_.+-]{1,90}")
    private val unsafe = Regex("[\\p{Cc}\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]")

    /** A later caller cannot change the metadata on a review in progress. */
    class Review<T : Any> {
        private var value: T? = null

        fun freeze(candidate: T): Boolean {
            if (value == null) value = candidate
            return matches(candidate)
        }

        fun matches(candidate: T) = value == candidate
    }

    fun validId(value: String) = id.matches(value)

    fun route(kind: String, owner: String, action: String, token: String): String? {
        if (!validId(token) || owner.length > 160 || !plugin.matches(owner) ||
            !command.matches(action) || action == "." || action == ".."
        ) return null
        return when (kind) {
            "deepLink" -> "affine://plugin/$owner/action/$action"
            "shortcut" -> "affine://plugin/$owner/shortcut/$token"
            else -> null
        }
    }

    fun validTitle(title: String) =
        title.isNotBlank() && title.length <= 128 && !unsafe.containsMatchIn(title)

    fun validName(name: String) = name.isNotBlank() && name.length <= 160 &&
        !unsafe.containsMatchIn(name) && '/' !in name && '\\' !in name && name != "." && name != ".."

    fun contentType(type: String?) =
        type?.lowercase()?.takeIf(mime::matches) ?: "application/octet-stream"

    /** A provider may return fewer bytes than requested or grow the stream
     * during review. Never allocate past the reviewed size. */
    fun read(stream: InputStream, size: Int): ByteArray? {
        if (size !in 0..FILE_LIMIT) return null
        val bytes = ByteArray(size)
        var offset = 0
        while (offset < size) {
            val count = stream.read(bytes, offset, size - offset)
            if (count <= 0) return null
            offset += count
        }
        return bytes.takeIf { stream.read() == -1 }
    }
}
