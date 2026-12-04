package dev.gripi.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.LinkActivityHelper
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class UnifiedPushDistributor(private val context: Context) : Distributor {
    private var link: Pair<LinkActivityHelper, (Boolean) -> Unit>? = null

    override fun installed() = UnifiedPush.getDistributors(context).isNotEmpty()

    // The first time, through the distributor's link activity, which also wakes a distributor that nobody opened since it
    // was installed, and that Android keeps the registration from until then.
    override fun choose(activity: Activity, done: (Boolean) -> Unit) {
        val helper = LinkActivityHelper(activity)
        if (UnifiedPush.getAckDistributor(context) == null && helper.startLinkActivityForResult()) {
            link = helper to done
        } else {
            UnifiedPush.tryUseCurrentOrDefaultDistributor(activity, done)
        }
    }

    override fun chosen(requestCode: Int, resultCode: Int, data: Intent?) {
        val (helper, done) = link ?: return
        link = null
        done(helper.onLinkActivityResult(requestCode, resultCode, data))
    }

    // Asking for the distributor first tells the app of registrations that went with it if it was uninstalled.
    override fun register(server: String, vapidKey: String) {
        if (UnifiedPush.getSavedDistributor(context) == null) return
        UnifiedPush.register(context, server, ServerStore(context).list.byId(server)?.name, vapidKey)
    }

    override fun unregister(server: String) = UnifiedPush.unregister(context, server)
}

// What the distributor tells the app, by server: each server has a UnifiedPush instance named by its id.
class UnifiedPushService : PushService() {
    // The distributor decrypts the server's Web Push, encrypted end to end, with the keys that it gave the server.
    override fun onMessage(message: PushMessage, instance: String) {
        val server = ServerStore(this).list.byId(instance) ?: return
        if (!message.decrypted) return
        PushNotification.parse(message.content.decodeToString())?.let { show(server, it) }
    }

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        onMain { if (keys == null) push.failed(instance) else push.newEndpoint(instance, Subscription(endpoint.url, keys.pubKey, keys.auth)) }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = onMain { push.failed(instance) }

    override fun onUnregistered(instance: String) = onMain { push.unregistered(instance) }

    // Where Push lives, rather than the distributor's thread.
    private fun onMain(action: () -> Unit) {
        Handler(Looper.getMainLooper()).post(action)
    }
}
