package dev.gripi.android

import android.app.Activity
import android.content.Intent
import org.json.JSONObject

// A server's Web Push subscription through UnifiedPush, which its page stores on the server.
data class Subscription(val endpoint: String, val p256dh: String, val auth: String) {
    fun toJson(): JSONObject = JSONObject().put("endpoint", endpoint).put("keys", JSONObject().put("p256dh", p256dh).put("auth", auth))
}

// A server whose notifications are on: the server's VAPID key, which the distributor registers it with, and the
// subscription that the distributor gave, once it did.
data class Registration(val vapidKey: String, val subscription: Subscription? = null)

// The distributor, through which each server has a UnifiedPush instance named by its id.
interface Distributor {
    fun installed(): Boolean

    // Uses the default distributor, or the one picked in Android's picker if there are several, and tells whether it does.
    fun choose(activity: Activity, done: (Boolean) -> Unit)

    // The result of an activity that choose started.
    fun chosen(requestCode: Int, resultCode: Int, data: Intent?)

    fun register(server: String, vapidKey: String)

    fun unregister(server: String)
}

// A server's page, at its end of the bridge.
interface Page {
    fun post(message: String)
}

// The app's side of the bridge contract in PLAN.md, with the servers' registrations, which it keeps outside the activity
// as UnifiedPush answers whenever it does. Only for Android's main thread.
class Push(
    var distributor: Distributor,
    private val load: () -> String?,
    private val save: (String) -> Unit,
    // Whether Android lets the app notify.
    private val allowed: () -> Boolean,
    private val later: (delayMillis: Long, action: () -> Unit) -> Unit,
) {
    // A server's page, and the endpoint that the app gave it last, which the page has stored on the server.
    private class Channel(val page: Page, var given: String?)

    // A server's push-enable, until its page gives up on it.
    private class Request(val page: Page, val id: Any, var waiting: Boolean = true)

    private val channels = mutableMapOf<String, Channel>()
    private val enabling = mutableMapOf<String, Request>()

    private var registrations: Map<String, Registration>
        get() {
            val data = runCatching { JSONObject(load()!!) }.getOrNull() ?: return emptyMap()
            return data.keys().asSequence().associateWith { server ->
                val registration = data.getJSONObject(server)
                val subscription = registration.optJSONObject("subscription")?.let {
                    Subscription(it.getString("endpoint"), it.getJSONObject("keys").getString("p256dh"), it.getJSONObject("keys").getString("auth"))
                }
                Registration(registration.getString("vapidKey"), subscription)
            }
        }
        set(value) = save(JSONObject(value.mapValues { (_, it) -> JSONObject().put("vapidKey", it.vapidKey).put("subscription", it.subscription?.toJson()) }).toString())

    fun subscription(server: String) = registrations[server]?.subscription

    fun receive(server: String, page: Page, message: String, prepare: (done: (error: String?) -> Unit) -> Unit) {
        val request = runCatching { JSONObject(message) }.getOrNull() ?: return
        val id = request.opt("id") ?: return
        // A page loaded again has nothing from the app yet.
        if (channels[server]?.page != page) channels[server] = Channel(page, null)
        when (request.optString("type")) {
            "push-subscription" -> {
                val registration = registrations[server]
                if (registration != null && !allowed()) answer(server, id, "error", "blocked") else answer(server, id, "subscription", registration?.subscription)
            }
            "push-enable" -> enable(server, Request(page, id), request.optString("vapidKey"), prepare)
            "push-disable" -> {
                turnOff(server)
                answer(server, id, "ok", true)
            }
        }
    }

    private fun enable(server: String, request: Request, vapidKey: String, prepare: (done: (error: String?) -> Unit) -> Unit) {
        enabling[server] = request
        // The page gives up after a minute, so a registration that comes later reaches it as a change instead.
        later(59_000) {
            request.waiting = false
            sync(server)
        }
        prepare { error ->
            // Unless the page turned notifications off since, having given up.
            if (enabling[server] != request) return@prepare
            if (error == null && runCatching { distributor.register(server, vapidKey) }.isSuccess) {
                registrations += server to Registration(vapidKey, registrations[server]?.subscription)
            } else {
                finish(server, "error", error ?: "failed")
            }
        }
    }

    // Registers again, as UnifiedPush recommends on every start, the servers whose notifications are on.
    fun registerAll() = registrations.forEach { (server, registration) -> runCatching { distributor.register(server, registration.vapidKey) } }

    fun newEndpoint(server: String, subscription: Subscription) {
        // Unless notifications went off since.
        val registration = registrations[server] ?: return distributor.unregister(server)
        registrations += server to registration.copy(subscription = subscription)
        finish(server, "subscription", subscription)
    }

    fun failed(server: String) = finish(server, "error", "failed")

    // The distributor dropped the registration, as when it was uninstalled.
    fun unregistered(server: String) {
        registrations -= server
        finish(server, "error", "failed")
    }

    fun remove(server: String) {
        turnOff(server)
        channels -= server
    }

    private fun turnOff(server: String) {
        registrations -= server
        enabling -= server
        distributor.unregister(server)
    }

    // Answers the server's push-enable, if its page still waits, and then tells the page of anything else.
    private fun finish(server: String, key: String, value: Any?) {
        val request = enabling.remove(server)
        if (request != null && request.waiting && request.page == channels[server]?.page) answer(server, request.id, key, value)
        sync(server)
    }

    private fun answer(server: String, id: Any, key: String, value: Any?) {
        val channel = channels[server] ?: return
        if (key == "subscription") channel.given = (value as Subscription?)?.endpoint
        channel.page.post(JSONObject().put("id", id).put(key, (value as? Subscription)?.toJson() ?: value ?: JSONObject.NULL).toString())
    }

    // Tells the server's page of a subscription that it doesn't have, with the one it has, unless it waits for its
    // push-enable's answer.
    private fun sync(server: String) {
        val channel = channels[server] ?: return
        if (enabling[server]?.takeIf { it.waiting && it.page == channel.page } != null) return
        val subscription = registrations[server]?.subscription
        if (subscription?.endpoint == channel.given) return
        channel.page.post(
            JSONObject()
                .put("type", "push-subscription-changed")
                .put("subscription", subscription?.toJson() ?: JSONObject.NULL)
                .put("previous", channel.given?.let { JSONObject().put("endpoint", it) } ?: JSONObject.NULL)
                .toString()
        )
        channel.given = subscription?.endpoint
    }
}
