package app.affine.pro.plugin

import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

class PluginHttpTest {

    @get:Rule
    val temporaryFolder = TemporaryFolder()

    private class Received(val head: String, val body: ByteArray)

    private val received = LinkedBlockingQueue<Received>()
    private val sockets = ConcurrentLinkedQueue<Socket>()
    private var respond: (Socket) -> Unit = { it.send("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n") }
    private val server = ServerSocket(0)
    private val url = "http://127.0.0.1:${server.localPort}/"

    init {
        thread(isDaemon = true) {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                sockets += socket
                thread(isDaemon = true) {
                    runCatching {
                        while (true) {
                            received += socket.getInputStream().request() ?: break
                            respond(socket)
                        }
                    }
                }
            }
        }
    }

    @After
    fun tearDown() {
        server.close()
        sockets.forEach { it.close() }
    }

    private fun Socket.send(text: String) = getOutputStream().run {
        write(text.toByteArray())
        flush()
    }

    private fun InputStream.request(): Received? {
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val byte = read()
            if (byte < 0) return null
            head.append(byte.toChar())
        }
        val size = Regex("content-length: (\\d+)", RegexOption.IGNORE_CASE).find(head)
            ?.groupValues?.get(1)?.toInt() ?: 0
        val body = ByteArray(size)
        var read = 0
        while (read < size) read += read(body, read, size - read)
        return Received(head.toString(), body)
    }

    private val uploads by lazy { File(temporaryFolder.root, "plugin-http") }
    private val http by lazy { PluginHttp(uploads) }

    private fun PluginHttp.request(
        id: String,
        address: String = url,
        method: String = "GET",
        headers: List<Pair<String, String>> = emptyList(),
    ): PluginHttp.Answer {
        val answers = LinkedBlockingQueue<Result<PluginHttp.Answer>>()
        open(id, address, method, headers, answers::add)
        return answers.poll(10, TimeUnit.SECONDS)!!.getOrThrow()
    }

    private fun PluginHttp.text(id: String) =
        generateSequence { read(id) }.fold(ByteArray(0), ByteArray::plus).decodeToString()

    @Test
    fun sendsTheStagedBodyAndNothingOfTheApp() {
        respond = { it.send("HTTP/1.1 201 Made\r\nSet-Cookie: session=1\r\nX-A: 1\r\nX-A: 2\r\nContent-Length: 4\r\n\r\ndone") }
        http.write("a", byteArrayOf(1, 2))
        http.write("a", byteArrayOf(3))
        val answer = http.request(
            "a", method = "POST", headers = listOf("content-type" to "text/x", "authorization" to "Bearer service"),
        )
        assertEquals(201, answer.status)
        assertEquals("Made", answer.statusText)
        assertEquals(listOf("1", "2"), answer.headers.values("x-a"))
        assertEquals("done", http.text("a"))

        val (first) = listOf(received.take())
        assertArrayEquals(byteArrayOf(1, 2, 3), first.body)
        assertTrue(first.head.contains("content-type: text/x\r\n", ignoreCase = true))
        assertTrue(first.head.contains("authorization: Bearer service\r\n", ignoreCase = true))
        assertFalse(first.head.contains("x-affine", ignoreCase = true))
        assertTrue(uploads.listFiles()!!.isEmpty())

        http.request("b", method = "POST")
        assertFalse(received.take().head.contains("cookie", ignoreCase = true))
    }

    @Test
    fun leavesRedirectsToThePage() {
        respond = { it.send("HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\n\r\n") }
        val answer = http.request("a")
        assertEquals(302, answer.status)
        assertEquals("/next", answer.headers["location"])
        assertEquals(1, received.size)
    }

    @Test
    fun passesOnEachPartAsItArrives() {
        respond = { it.send("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nfirst") }
        http.request("a")
        assertEquals("first", http.read("a")!!.decodeToString())
        sockets.first().send("again")
        assertEquals("again", http.read("a")!!.decodeToString())
        assertNull(http.read("a"))
    }

    @Test
    fun aSlowReaderHoldsTheServerBack() {
        val size = 64L * 1024 * 1024
        val sent = AtomicLong()
        respond = { socket ->
            socket.send("HTTP/1.1 200 OK\r\nContent-Length: $size\r\n\r\n")
            val part = ByteArray(64 * 1024)
            while (sent.get() < size) {
                socket.getOutputStream().write(part)
                sent.addAndGet(part.size.toLong())
            }
        }
        http.request("a")
        Thread.sleep(500)
        assertTrue("sent ${sent.get()}", sent.get() < size / 2)
        assertEquals(size, generateSequence { http.read("a") }.sumOf { it.size.toLong() })
    }

    @Test
    fun reportsAResponseThatBreaksOff() {
        respond = {
            it.send("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nfirst")
            it.close()
        }
        http.request("a")
        assertEquals("first", http.read("a")!!.decodeToString())
        assertThrows(IOException::class.java) { http.read("a") }
        assertThrows(IOException::class.java) { http.read("a") }
    }

    @Test
    fun closingEndsARequestAndARead() {
        respond = {}
        val answers = LinkedBlockingQueue<Result<PluginHttp.Answer>>()
        http.write("a", ByteArray(3))
        http.open("a", url, "PUT", emptyList(), answers::add)
        received.take()
        http.close("a")
        assertTrue(answers.poll(10, TimeUnit.SECONDS)!!.isFailure)
        assertTrue(uploads.listFiles()!!.isEmpty())

        respond = { it.send("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n") }
        http.request("b")
        val read = LinkedBlockingQueue<Result<ByteArray?>>()
        thread { read += runCatching { http.read("b") } }
        Thread.sleep(100)
        http.closeAll()
        assertTrue(read.poll(10, TimeUnit.SECONDS)!!.isFailure)
        // The server sees that its client left.
        assertEquals(-1, sockets.last().getInputStream().read())
    }

    @Test
    fun aForgottenResponseEndsWithALaterRequest() {
        var now = 0L
        val http = PluginHttp(uploads, now = { now })
        respond = { it.send("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nfirst") }
        http.request("a")
        now = TimeUnit.MINUTES.toNanos(4)
        http.request("b")
        now = TimeUnit.MINUTES.toNanos(6)
        http.request("c")
        assertThrows(IOException::class.java) { http.read("a") }
        assertEquals("first", http.read("b")!!.decodeToString())
    }

    @Test
    fun unreadResponsesDoNotHoldUpOtherRequests() {
        val size = 4 * 1024 * 1024
        respond = {
            it.send("HTTP/1.1 200 OK\r\nContent-Length: $size\r\n\r\n")
            it.getOutputStream().write(ByteArray(size))
        }
        var now = 0L
        val slow = PluginHttp(uploads, now = { now })
        repeat(70) {
            assertEquals(200, slow.request("$it").status)
            now += TimeUnit.SECONDS.toNanos(1)
        }
        assertThrows(IOException::class.java) { slow.read("0") }
        // The latest ones can still be read.
        assertEquals(size, generateSequence { slow.read("60") }.sumOf { it.size })
        slow.closeAll()

        // More at once than one server gets. The oldest end after a while, without another request.
        val answers = LinkedBlockingQueue<Result<PluginHttp.Answer>>()
        repeat(100) { http.open("at once $it", url, "GET", emptyList(), answers::add) }
        repeat(100) { assertEquals(200, answers.poll(30, TimeUnit.SECONDS)!!.getOrThrow().status) }
    }

    @Test
    fun responsesThatArriveTogetherCanAllBeRead() {
        val size = 3 * 1024 * 1024
        val count = 60
        val arrived = CountDownLatch(count)
        respond = {
            arrived.countDown()
            arrived.await()
            it.send("HTTP/1.1 200 OK\r\nContent-Length: $size\r\n\r\n")
            it.getOutputStream().write(ByteArray(size))
        }
        val answers = LinkedBlockingQueue<Result<PluginHttp.Answer>>()
        repeat(count) { http.open("$it", url, "GET", emptyList(), answers::add) }
        repeat(count) { assertEquals(200, answers.poll(10, TimeUnit.SECONDS)!!.getOrThrow().status) }
        repeat(count) { id -> assertEquals(size, generateSequence { http.read("$id") }.sumOf { it.size }) }
    }

    @Test
    fun aRequestThatStillWaitsIsNotForgotten() {
        var now = 0L
        val http = PluginHttp(uploads, now = { now })
        val answer = CountDownLatch(1)
        respond = {
            answer.await()
            it.send("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone")
        }
        val answers = LinkedBlockingQueue<Result<PluginHttp.Answer>>()
        http.write("a", ByteArray(3))
        http.open("a", url, "PUT", emptyList(), answers::add)
        received.take()
        now = TimeUnit.MINUTES.toNanos(6)
        http.write("b", ByteArray(3))
        answer.countDown()
        assertEquals(200, answers.poll(10, TimeUnit.SECONDS)!!.getOrThrow().status)
        assertEquals("done", http.text("a"))
    }

    @Test
    fun refusesPlainTextToAPublicServerAndInvalidRequests() {
        val error = assertThrows(IOException::class.java) { http.request("a", "http://example.test/") }
        assertTrue(error.message!!.contains("local network"))
        assertThrows(IllegalArgumentException::class.java) { http.request("b", "file:///etc/hosts") }
        assertThrows(IllegalArgumentException::class.java) {
            http.request("c", headers = listOf("x-a" to "a\nb"))
        }
    }
}
