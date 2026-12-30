package app.affine.pro.plugin;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.IBinder;

/** UnifiedPush distributors can hold a short foreground binding during delivery.
 * This service offers no application methods, data or credentials. */
public final class RecordPushImportance extends Service {
    @Override public IBinder onBind(Intent intent) {
        return "org.unifiedpush.android.connector.RAISE_TO_FOREGROUND".equals(intent.getAction())
            ? new Binder() : null;
    }
}
