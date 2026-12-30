package app.affine.pro.plugin

import android.Manifest
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import kotlinx.coroutines.Dispatchers

/** Called only after host review for enable or disable. No endpoint, bearer
 * credential or distributor token crosses the WebView boundary. */
@CapacitorPlugin(
    name = "PluginRecordPush",
    permissions = [Permission(alias = "alerts", strings = [Manifest.permission.POST_NOTIFICATIONS])],
)
class PluginRecordPush : Plugin() {
    @PluginMethod
    fun session(call: PluginCall) {
        launch(Dispatchers.IO) {
            val result = runCatching {
                val origin = call.getStringEnsure("origin")
                require(AuthSessionBroker.canonical(origin) == origin)
                RecordPushHttp.validateOrigin(origin)
                nativeAuthBroker.recordSession(origin)
            }.getOrNull()
            if (result == null) call.resolve()
            else call.resolve(JSObject().put("binding", result.first).put("until", result.second))
        }
    }

    @PluginMethod
    fun request(call: PluginCall) {
        if (call.getString("action") == "enable" && Build.VERSION.SDK_INT >= 33 &&
            RecordPushReceiver.permission(context) == "default"
        ) {
            RecordPushReceiver.prompted(context)
            requestPermissionForAlias("alerts", call, "permissionResult")
        } else {
            deliver(call)
        }
    }

    @PermissionCallback
    private fun permissionResult(call: PluginCall) = deliver(call)

    private fun deliver(call: PluginCall) {
        launch(Dispatchers.IO) {
            try {
                val origin = call.getStringEnsure("origin")
                require(AuthSessionBroker.canonical(origin) == origin)
                RecordPushHttp.validateOrigin(origin)
                val result = RecordPushReceiver.request(
                    context.applicationContext, origin, call.getStringEnsure("account"),
                    call.getStringEnsure("action"), nativeAuthBroker.validAccessToken(origin),
                )
                call.resolve(JSObject(result.toString()))
            } catch (_: Exception) {
                call.resolve(
                    JSObject().put("native", "android").put("supported", false)
                        .put("transport", "unavailable").put("permission", "unsupported")
                        .put("enabled", false)
                )
            }
        }
    }
}
