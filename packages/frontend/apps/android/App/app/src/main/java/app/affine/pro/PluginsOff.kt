package app.affine.pro

import android.content.Context
import android.content.Intent
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import timber.log.Timber

/**
 * Safe mode for editor plugins. A plugin that breaks the app at startup can only be disabled
 * from outside the app, so its launcher icon offers a start without plugins.
 */
object PluginsOff {
    private const val ACTION = "app.affine.pro.action.PLUGINS_OFF"

    /** The web app reads this address the same way in a browser. */
    const val PATH = "/?plugins=off"

    fun isRequestedBy(intent: Intent): Boolean {
        // Returning from the list of recent apps repeats the intent that once started it.
        val repeated = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        return intent.action == ACTION && !repeated
    }

    /** Dynamic, because a static shortcut needs the package name of one build flavor. */
    fun offer(context: Context) {
        val label = context.getString(R.string.start_without_plugins)
        val shortcut = ShortcutInfoCompat.Builder(context, "plugins-off")
            .setShortLabel(label)
            .setLongLabel(label)
            .setIcon(IconCompat.createWithResource(context, R.mipmap.ic_launcher))
            .setIntent(Intent(context, MainActivity::class.java).setAction(ACTION))
            .build()
        runCatching { ShortcutManagerCompat.pushDynamicShortcut(context, shortcut) }
            .onFailure { Timber.w(it, "Could not add the shortcut to start without plugins") }
    }
}
