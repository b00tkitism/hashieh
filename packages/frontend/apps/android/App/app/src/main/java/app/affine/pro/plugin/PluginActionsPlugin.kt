package app.affine.pro.plugin

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.WebView
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import app.affine.pro.MainActivity
import app.affine.pro.R
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.UUID

/** This activity owns the incoming URI grant. Only a temporary opaque ID
 * and display metadata reach the host before a user confirms the read. */
@CapacitorPlugin(name = "PluginActions")
class PluginActionsPlugin : Plugin() {
    private val timer = Handler(Looper.getMainLooper())
    private val leases = mutableMapOf<String, Lease>()
    private var offer: Offer? = null
    private val expireOffer = Runnable { offer = null }
    private var started = false
    private val shortcutPrefix = "extension-action-"

    private data class Metadata(val name: String, val size: Int, val mime: String)
    private class Offer(val uri: Uri) {
        val id = UUID.randomUUID().toString()
        val expires = SystemClock.elapsedRealtime() + 120_000L
        val reviewed = NativeActionInput.Review<Metadata>()
    }

    private inner class Lease(val id: String, val route: String, val shortcut: Boolean) {
        private var waiting: PluginCall? = null
        private val expire = Runnable { close() }
        private val renew = Runnable { finish("renew") }

        fun refresh() {
            timer.removeCallbacks(expire)
            timer.postDelayed(expire, 45_000)
        }

        fun listen(call: PluginCall) {
            if (waiting != null) {
                call.resolve(reply("closed"))
                return
            }
            refresh()
            waiting = call
            timer.postDelayed(renew, 15_000)
        }

        fun finish(status: String) {
            timer.removeCallbacks(renew)
            val call = waiting
            waiting = null
            call?.resolve(reply(status))
        }

        fun close() {
            if (leases[id] !== this) return
            leases.remove(id)
            timer.removeCallbacks(expire)
            finish("closed")
            if (shortcut) removeShortcuts(listOf(shortcutPrefix + id))
        }
    }

    private fun reply(status: String) = JSObject().put("status", status)
    private fun shortcutsSupported() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1

    private fun removeShortcuts(ids: List<String>) {
        if (ids.isNotEmpty()) runCatching { ShortcutManagerCompat.removeDynamicShortcuts(context, ids) }
    }

    override fun load() {
        // Process death can leave old dynamic shortcuts in the launcher.
        // Never replace the separate plugins-off shortcut.
        if (shortcutsSupported()) runCatching {
            removeShortcuts(ShortcutManagerCompat.getDynamicShortcuts(context)
                .map { it.id }.filter { it.startsWith(shortcutPrefix) })
        }
        bridge.addWebViewListener(object : WebViewListener() {
            override fun onPageStarted(webView: WebView) {
                clear(started)
                started = true
            }
        })
    }

    private fun clear(files: Boolean) {
        leases.values.toList().forEach { it.close() }
        if (files) {
            timer.removeCallbacks(expireOffer)
            offer = null
        }
    }

    override fun handleOnDestroy() {
        clear(true)
        timer.removeCallbacksAndMessages(null)
        super.handleOnDestroy()
    }

    override fun handleOnNewIntent(intent: Intent) {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                val route = intent.dataString ?: return
                if (route.length <= 430) leases.values.firstOrNull { it.route == route }?.finish("pressed")
            }
            Intent.ACTION_SEND -> {
                timer.removeCallbacks(expireOffer)
                offer = null
                val incoming = runCatching {
                    if (intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) return
                    val uri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java) ?: return
                    if (!permitted(uri)) return
                    Offer(uri)
                }.getOrNull() ?: return
                offer = incoming
                timer.postDelayed(expireOffer, 120_000)
            }
        }
    }

    private fun permitted(uri: Uri): Boolean {
        val authority = uri.authority ?: return false
        if (uri.scheme != "content" || authority.isBlank() || '@' in authority ||
            authority == context.packageName || authority.startsWith(context.packageName + ".")
        ) return false
        if (context.packageManager.resolveContentProvider(authority, 0)?.applicationInfo?.uid == Process.myUid())
            return false
        return context.checkUriPermission(uri, Process.myPid(), Process.myUid(),
            Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED
    }

    private fun bind(call: PluginCall, id: String): JSObject {
        if (id in leases || leases.size >= 8) return reply("limit")
        val kind = call.getStringEnsure("kind")
        val title = call.getStringEnsure("title")
        if (!NativeActionInput.validTitle(title)) return reply("unavailable")
        val route = NativeActionInput.route(kind, call.getStringEnsure("plugin"),
            call.getStringEnsure("command"), id) ?: return reply("unavailable")
        if (leases.values.any { it.route == route }) return reply("conflict")
        val shortcut = kind == "shortcut"
        if (shortcut) {
            if (!shortcutsSupported() || ShortcutManagerCompat.isRateLimitingActive(context))
                return reply("unavailable")
            val count = ShortcutManagerCompat.getShortcuts(context,
                ShortcutManagerCompat.FLAG_MATCH_MANIFEST or ShortcutManagerCompat.FLAG_MATCH_DYNAMIC).size
            if (count >= ShortcutManagerCompat.getMaxShortcutCountPerActivity(context))
                return reply("limit")
            val item = ShortcutInfoCompat.Builder(context, shortcutPrefix + id)
                .setShortLabel(title)
                .setLongLabel(call.getStringEnsure("plugin") + " · " + title)
                .setIcon(IconCompat.createWithResource(context, R.mipmap.ic_launcher))
                .setIntent(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_VIEW)
                    .setData(Uri.parse(route))).build()
            if (!ShortcutManagerCompat.addDynamicShortcuts(context, listOf(item))) return reply("unavailable")
        }
        leases[id] = Lease(id, route, shortcut).apply { refresh() }
        return reply("bound")
    }

    private fun metadata(uri: Uri): Metadata? {
        if (!permitted(uri)) return null
        val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return context.contentResolver.query(uri, columns, null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) return null
            val name = cursor.getString(cursor.getColumnIndexOrThrow(columns[0])) ?: return null
            if (!NativeActionInput.validName(name)) return null
            val index = cursor.getColumnIndexOrThrow(columns[1])
            if (cursor.isNull(index)) return null
            val size = cursor.getLong(index)
            if (size < 0) return null
            Metadata(name, size.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(),
                NativeActionInput.contentType(context.contentResolver.getType(uri)))
        }
    }

    private suspend fun sharedFile(id: String?): JSObject {
        val current = offer ?: return reply(if (id == null) "empty" else "stale")
        if (id != null && id != current.id) return reply("stale")
        val file = withContext(Dispatchers.IO) { metadata(current.uri) } ?: return reply("unavailable")
        if (offer !== current || SystemClock.elapsedRealtime() >= current.expires) return reply("stale")
        if (file.size > NativeActionInput.FILE_LIMIT) return reply("limit")
        if (id == null) {
            if (!current.reviewed.freeze(file)) return reply("stale")
            return reply("incoming").put("id", current.id).put("name", file.name)
                .put("size", file.size).put("mime", file.mime)
        }
        if (!current.reviewed.matches(file)) return reply("stale")
        timer.removeCallbacks(expireOffer)
        offer = null
        val data = withContext(Dispatchers.IO) {
            context.contentResolver.openInputStream(current.uri)?.use {
                NativeActionInput.read(it, file.size)?.let { bytes -> Base64.encodeToString(bytes, Base64.NO_WRAP) }
            }
        } ?: return reply("stale")
        return reply("read").put("id", id).put("data", data)
    }

    @PluginMethod
    fun action(call: PluginCall) {
        launch {
            try {
                when (val type = call.getStringEnsure("type")) {
                    "support" -> call.resolve(reply("support").put("available", JSObject()
                        .put("tray", false).put("badge", false).put("deepLink", true)
                        .put("shortcut", shortcutsSupported()).put("sharedFile", true)))
                    "incoming" -> call.resolve(sharedFile(null))
                    else -> {
                        val id = call.getStringEnsure("id")
                        require(NativeActionInput.validId(id))
                        val lease = leases[id]
                        when (type) {
                            "bind" -> call.resolve(bind(call, id))
                            "read" -> call.resolve(sharedFile(id))
                            "release" -> {
                                lease?.close()
                                call.resolve(reply("closed"))
                            }
                            "wait" -> if (lease == null) call.resolve(reply("closed")) else lease.listen(call)
                            else -> call.resolve(reply("unavailable"))
                        }
                    }
                }
            } catch (_: Exception) {
                // A provider error can contain a private content URI.
                call.resolve(reply("unavailable"))
            }
        }
    }
}
