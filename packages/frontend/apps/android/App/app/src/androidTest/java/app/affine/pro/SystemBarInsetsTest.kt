package app.affine.pro

import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SystemBarInsetsTest {
    @Test
    fun mainActivityPreservesCapacitorKeyboardInsetHandling() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val decor = activity.window.decorView
                val visible = WindowInsetsCompat.Builder()
                    .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.of(0, 24, 0, 20))
                    .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 300))
                    .setVisible(WindowInsetsCompat.Type.ime(), true)
                    .build()
                try {
                    ViewCompat.dispatchApplyWindowInsets(decor, visible)
                    assertEquals(300, decor.paddingBottom)

                    val hidden = WindowInsetsCompat.Builder(visible)
                        .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                        .setVisible(WindowInsetsCompat.Type.ime(), false)
                        .build()
                    ViewCompat.dispatchApplyWindowInsets(decor, hidden)
                    assertTrue(decor.paddingBottom in setOf(0, 20))
                } finally {
                    ViewCompat.requestApplyInsets(decor)
                }
            }
        }
    }
}
