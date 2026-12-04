package dev.gripi.android

import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

// What the distributor tells the app, by server: each server has a UnifiedPush instance named by its id.
class UnifiedPushService : PushService() {
    // The distributor decrypts the server's Web Push, encrypted end to end, with the keys that it gave the server.
    override fun onMessage(message: PushMessage, instance: String) {
        val server = ServerStore(this).list.byId(instance) ?: return
        if (!message.decrypted) return
        PushNotification.parse(message.content.decodeToString())?.let { show(server, it) }
    }

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {}

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {}

    override fun onUnregistered(instance: String) {}
}
