package app.affine.pro.plugin

import android.util.Base64
import android.webkit.WebView
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.Dispatchers
import org.json.JSONArray
import java.io.File
import java.io.InterruptedIOException

/**
 * Answers the requests of plugin-host/types/preload.d.ts. Never log them: addresses and headers
 * hold credentials. All but `read` run on the thread of Capacitor, which keeps their order.
 */
@CapacitorPlugin(name = "PluginHttp")
class PluginHttpPlugin : Plugin() {
    private val http by lazy { PluginHttp(File(context.cacheDir, "plugin-http")) }

    override fun load() {
        // A page that starts again cannot read the responses of the last one.
        bridge.addWebViewListener(object : WebViewListener() {
            override fun onPageStarted(webView: WebView) = http.closeAll()
        })
    }

    override fun handleOnDestroy() = http.closeAll()

    @PluginMethod
    fun write(call: PluginCall) = answer(call) {
        http.write(call.id(), Base64.decode(call.getStringEnsure("data"), Base64.DEFAULT))
        call.resolve()
    }

    @PluginMethod
    fun open(call: PluginCall) = answer(call) {
        val headers = JSONArray(call.getArray("headers").toString()).let { list ->
            List(list.length()) { list.getJSONArray(it).run { getString(0) to getString(1) } }
        }
        http.open(
            call.id(), call.getStringEnsure("url"), call.getStringEnsure("method"), headers,
        ) { result ->
            result.fold({
                call.resolve(
                    JSObject()
                        .put("status", it.status)
                        .put("statusText", it.statusText)
                        .put(
                            "headers",
                            JSONArray(it.headers.map { (name, value) -> JSONArray(listOf(name, value)) }),
                        )
                )
            }, { fail(call, it) })
        }
    }

    @PluginMethod
    fun read(call: PluginCall) {
        launch(Dispatchers.IO) {
            answer(call) {
                val data = http.read(call.id())
                call.resolve(JSObject().put("data", data?.let { Base64.encodeToString(it, Base64.NO_WRAP) }))
            }
        }
    }

    @PluginMethod
    fun close(call: PluginCall) = answer(call) {
        http.close(call.id())
        call.resolve()
    }

    private fun PluginCall.id() = getStringEnsure("id")

    private fun answer(call: PluginCall, block: () -> Unit) {
        try {
            block()
        } catch (error: Exception) {
            fail(call, error)
        }
    }

    private fun fail(call: PluginCall, error: Throwable) {
        val code = when (error) {
            is IllegalArgumentException -> "invalid"
            is InterruptedIOException -> "timeout"
            else -> "unavailable"
        }
        call.reject(error.message ?: "The request failed", code)
    }
}
