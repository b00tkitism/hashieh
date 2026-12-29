package app.affine.pro.plugin

import app.affine.pro.utils.LocalNetwork
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.Dispatcher
import okhttp3.Headers
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.Buffer
import okio.Pipe
import java.io.File
import java.io.IOException
import java.util.Timer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.schedule

/**
 * The requests of editor plugins, over a client without cookies, AFFiNE headers or logs. It
 * follows no redirect: the page checks each server first. A body arrives and leaves in parts,
 * so its size does not count against the memory of the app.
 */
internal class PluginHttp(
    private val uploads: File,
    private val client: OkHttpClient = CLIENT,
    private val now: () -> Long = System::nanoTime,
) {
    class Answer(val status: Int, val statusText: String, val headers: Headers)

    private inner class Exchange {
        /** The request body, until it is sent. */
        val upload = File(uploads, UUID.randomUUID().toString())
        val response = Pipe(PART_SIZE)

        @Volatile var call: Call? = null
        @Volatile var failure: IOException? = null

        /** Whether the page waits for this exchange, which then is not idle. */
        @Volatile var busy = false
        @Volatile var used = now()

        /** Whether the server still sends the response, which takes up a connection. */
        @Volatile var receiving = false

        fun rest() {
            used = now()
            busy = false
        }

        fun close() {
            call?.cancel()
            response.cancel()
            upload.delete()
        }
    }

    private val exchanges = ConcurrentHashMap<String, Exchange>()
    private val closesUnread = AtomicBoolean()

    init {
        // Bodies that a stopped app left behind.
        uploads.deleteRecursively()
    }

    fun write(id: String, data: ByteArray) {
        val exchange = exchange(id)
        uploads.mkdirs()
        exchange.upload.appendBytes(data)
        exchange.rest()
    }

    /** Throws if the request is not valid, and otherwise calls [done] once. */
    fun open(
        id: String,
        url: String,
        method: String,
        headers: List<Pair<String, String>>,
        done: (Result<Answer>) -> Unit,
    ) {
        val exchange = exchange(id)
        val call = try {
            val request = Request.Builder().url(url).method(method, exchange.body(method))
            headers.forEach { (name, value) -> request.addHeader(name, value) }
            client.newCall(request.build())
        } catch (error: IllegalArgumentException) {
            close(id)
            throw error
        }
        exchange.call = call
        // Sending a large body or waiting for the answer can take many minutes.
        exchange.busy = true
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                close(id)
                done(Result.failure(e))
            }

            override fun onResponse(call: Call, response: Response) = response.use {
                exchange.upload.delete()
                exchange.receiving = true
                exchange.rest()
                closeUnread()
                done(Result.success(Answer(it.code, it.message, it.headers)))
                try {
                    val source = it.body!!.source()
                    val part = Buffer()
                    // Passes on each part at once. Waits while the pipe is full, so a slow
                    // reader holds the server back.
                    while (source.read(part, PART_SIZE) != -1L) {
                        exchange.response.sink.write(part, part.size)
                    }
                } catch (error: IOException) {
                    exchange.failure = error
                }
                exchange.receiving = false
                try {
                    exchange.response.sink.close()
                } catch (_: IOException) {
                    // The page closed the response first.
                }
            }
        })
    }

    /** Waits for the next part of the response and takes all that has arrived. Null at the end. */
    fun read(id: String): ByteArray? {
        val exchange = exchanges[id] ?: throw IOException(
            "The app closed this response. It was unread for too long, or too many others were."
        )
        exchange.busy = true
        try {
            val part = Buffer()
            if (exchange.response.source.read(part, PART_SIZE) != -1L) {
                return part.readByteArray()
            }
            // A response that broke off must not look complete.
            exchange.failure?.let { throw it }
            close(id)
            return null
        } catch (error: IOException) {
            close(id)
            throw error
        } finally {
            exchange.rest()
        }
    }

    fun close(id: String) {
        exchanges.remove(id)?.close()
    }

    fun closeAll() = exchanges.keys.forEach(::close)

    /** Keeps the latest responses that the page may still read, so that requests can go on. */
    private fun closeUnread() {
        val (recent, old) = exchanges.entries
            .filter { (_, value) -> value.receiving && !value.busy }
            .map { (key, value) -> key to value.used }
            .sortedBy { (_, used) -> used }
            .dropLast(MAX_UNREAD)
            // The page may only be busy with others that arrived together.
            .partition { (_, used) -> now() - used < TimeUnit.MILLISECONDS.toNanos(UNREAD_MILLIS) }
        old.forEach { (key) -> close(key) }
        // Requests may be waiting for these connections, so do not rely on another one to come.
        if (recent.isNotEmpty() && closesUnread.compareAndSet(false, true)) {
            TIMER.schedule(UNREAD_MILLIS) {
                closesUnread.set(false)
                closeUnread()
            }
        }
    }

    private fun exchange(id: String) = exchanges[id] ?: run {
        // A page that drops a response does not say so.
        exchanges.forEach { (key, value) ->
            if (!value.busy && now() - value.used > IDLE_NANOS) close(key)
        }
        closeUnread()
        Exchange().also { exchanges[id] = it }
    }

    private fun Exchange.body(method: String): RequestBody? = when {
        upload.exists() -> upload.asRequestBody()
        method in setOf("POST", "PUT", "PATCH") -> ByteArray(0).toRequestBody()
        else -> null
    }

    private companion object {
        const val PART_SIZE = 1024L * 1024
        const val MAX_UNREAD = 32
        const val UNREAD_MILLIS = 10_000L
        val IDLE_NANOS: Long = TimeUnit.MINUTES.toNanos(5)

        val TIMER by lazy { Timer("plugin-http", true) }

        val CLIENT: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .addInterceptor(LocalNetwork.cleartextGuard)
                .followRedirects(false)
                .followSslRedirects(false)
                // A server may hold a request until it has news.
                .readTimeout(5, TimeUnit.MINUTES)
                .writeTimeout(1, TimeUnit.MINUTES)
                // An open stream or an unread response counts as a request until it ends.
                .dispatcher(Dispatcher().apply {
                    maxRequests = 256
                    maxRequestsPerHost = 2 * MAX_UNREAD
                })
                .build()
        }
    }
}
