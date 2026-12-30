package app.affine.pro

import android.os.Handler
import android.os.SystemClock
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class NativeTextCompositionTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    private fun evaluate(webView: WebView, script: String): String {
        val completion = CountDownLatch(1)
        val result = AtomicReference<String>()
        instrumentation.runOnMainSync {
            webView.evaluateJavascript(script) { value ->
                result.set(value)
                completion.countDown()
            }
        }
        assertTrue("WebView evaluation timed out", completion.await(10, TimeUnit.SECONDS))
        return result.get()
    }

    private fun awaitCondition(webView: WebView, expression: String) {
        val deadline = SystemClock.uptimeMillis() + 30_000
        while (SystemClock.uptimeMillis() < deadline) {
            if (evaluate(webView, "Boolean($expression)") == "true") return
            SystemClock.sleep(100)
        }
        throw AssertionError("WebView condition timed out: $expression")
    }

    private fun input(connection: InputConnection, action: InputConnection.() -> Boolean) {
        val completion = CountDownLatch(1)
        val failure = AtomicReference<Throwable?>()
        val callback = Runnable {
            try {
                assertTrue(connection.action())
            } catch (error: Throwable) {
                failure.set(error)
            } finally {
                completion.countDown()
            }
        }
        val handler = connection.handler
        if (handler == null) instrumentation.runOnMainSync(callback)
        else assertTrue(Handler(handler.looper).post(callback))
        assertTrue("Native input timed out", completion.await(10, TimeUnit.SECONDS))
        failure.get()?.let { throw it }
    }

    private fun awaitInputConnection(webView: WebView): InputConnection {
        val deadline = SystemClock.uptimeMillis() + 10_000
        val connection = AtomicReference<InputConnection?>()
        while (SystemClock.uptimeMillis() < deadline) {
            instrumentation.runOnMainSync {
                if (webView.hasWindowFocus() && webView.hasFocus()) {
                    connection.set(webView.onCreateInputConnection(EditorInfo()))
                }
            }
            connection.get()?.let { return it }
            SystemClock.sleep(50)
        }
        throw AssertionError("Focused WebView did not provide a native input connection")
    }

    @Test
    fun nativeCompositionPreservesUnicodeAndComposingInput() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var webView: WebView
            scenario.onActivity { webView = it.bridge.webView }
            awaitCondition(webView, "document.querySelector('#app')?.getAttribute('data-version')")
            evaluate(
                webView,
                """
                (() => {
                  const input = document.createElement('textarea');
                  input.id = 'native-composition-fixture';
                  input.style.cssText = 'position:fixed;top:80px;left:20px;width:240px;height:80px;z-index:2147483647';
                  window.nativeCompositionEvents = [];
                  for (const type of ['compositionstart', 'compositionupdate', 'compositionend', 'input']) {
                    input.addEventListener(type, event => window.nativeCompositionEvents.push({
                      type: event.type, data: event.data, trusted: event.isTrusted,
                      composing: event.isComposing, inputType: event.inputType,
                    }));
                  }
                  document.body.append(input);
                  input.focus();
                })()
                """.trimIndent(),
            )
            try {
                awaitCondition(webView, "document.activeElement?.id === 'native-composition-fixture'")
                val connection = awaitInputConnection(webView)
                input(connection) { setComposingText("ni", 1) }
                awaitCondition(webView, "document.getElementById('native-composition-fixture').value === 'ni'")
                input(connection) { setComposingText("你好", 1) }
                awaitCondition(webView, "document.getElementById('native-composition-fixture').value === '你好'")
                input(connection) { commitText("你好", 1) }
                awaitCondition(webView, "window.nativeCompositionEvents.some(event => event.type === 'compositionend')")
                input(connection) { commitText(" ", 1) }
                awaitCondition(webView, "document.getElementById('native-composition-fixture').value === '你好 '")
                val result = JSONObject(
                    evaluate(
                        webView,
                        """
                        ({
                          value: document.getElementById('native-composition-fixture').value,
                          started: window.nativeCompositionEvents.some(event => event.type === 'compositionstart' && event.trusted),
                          input: window.nativeCompositionEvents.some(event => event.type === 'input' && event.composing && event.trusted),
                          ended: window.nativeCompositionEvents.some(event => event.type === 'compositionend' && event.data === '你好'),
                          committed: window.nativeCompositionEvents.some(event => event.type === 'input' && !event.composing && event.trusted && event.data === ' '),
                          events: window.nativeCompositionEvents,
                        })
                        """.trimIndent(),
                    ),
                )
                assertEquals("你好 ", result.getString("value"))
                assertTrue(result.toString(), result.getBoolean("started"))
                assertTrue(result.toString(), result.getBoolean("input"))
                assertTrue(result.toString(), result.getBoolean("ended"))
                assertTrue(result.toString(), result.getBoolean("committed"))
            } finally {
                evaluate(webView, "document.getElementById('native-composition-fixture')?.remove(); delete window.nativeCompositionEvents")
            }
        }
    }
}
