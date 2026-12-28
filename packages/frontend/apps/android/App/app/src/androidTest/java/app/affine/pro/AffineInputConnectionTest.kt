package app.affine.pro

import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AffineInputConnectionTest {
    private class RecordingConnection : BaseInputConnection(View(ApplicationProvider.getApplicationContext()), true) {
        val calls = mutableListOf<String>()

        override fun setComposingRegion(start: Int, end: Int): Boolean {
            calls.add("region:$start:$end")
            return false
        }

        override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
            calls.add("compose:$text:$newCursorPosition")
            return false
        }

        override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
            calls.add("commit:$text:$newCursorPosition")
            return false
        }

        override fun finishComposingText(): Boolean {
            calls.add("finish")
            return false
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            calls.add("delete:$beforeLength:$afterLength")
            return false
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
            calls.add("delete-code-points:$beforeLength:$afterLength")
            return false
        }

        override fun setSelection(start: Int, end: Int): Boolean {
            calls.add("selection:$start:$end")
            return false
        }

        override fun performEditorAction(editorAction: Int): Boolean {
            calls.add("action:$editorAction")
            return false
        }

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            calls.add("key:${event.action}:${event.keyCode}")
            return false
        }
    }

    @Test
    fun plainInputsKeepNativeCompositionSelectionAndDeletion() {
        val target = RecordingConnection()
        val state = AndroidImeState()
        var editorDeletes = 0
        val connection = AffineInputConnection(target, state, { editorDeletes++ }, { editorDeletes++ })
        state.nextClearRequestGeneration()

        assertFalse(connection.setComposingRegion(1, 4))
        assertFalse(connection.setComposingText("سلام", -1))
        assertFalse(connection.commitText("سلام", 2))
        assertFalse(connection.finishComposingText())
        assertFalse(connection.deleteSurroundingText(2, 1))
        assertFalse(connection.deleteSurroundingTextInCodePoints(1, 2))
        assertFalse(connection.setSelection(0, 4))
        assertFalse(connection.performEditorAction(EditorInfo.IME_ACTION_DONE))
        assertFalse(connection.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL)))
        assertFalse(connection.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL)))

        assertEquals(
            listOf(
                "region:1:4", "compose:سلام:-1", "commit:سلام:2", "finish",
                "delete:2:1", "delete-code-points:1:2", "selection:0:4",
                "action:6", "key:0:67", "key:1:67",
            ),
            target.calls,
        )
        assertEquals(0, editorDeletes)
    }

    @Test
    fun focusTransitionsDoNotReplayThePreviousEditorsComposition() {
        val target = RecordingConnection()
        val state = AndroidImeState().apply { editorFocused = true }
        val connection = AffineInputConnection(target, state, {}, {})
        connection.setComposingText("hello", 1)
        connection.setComposingText("help", 1)

        state.editorFocused = false
        connection.setComposingRegion(0, 4)
        connection.setComposingText("سلام", 1)
        connection.finishComposingText()

        state.editorFocused = true
        connection.setComposingText("world", 1)
        assertEquals(
            listOf(
                "commit:hello:1", "delete:2:0", "commit:p:1",
                "region:0:4", "compose:سلام:1", "finish", "commit:world:1",
            ),
            target.calls,
        )
    }
}
