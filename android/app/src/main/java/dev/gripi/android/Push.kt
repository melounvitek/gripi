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
    load: () -> String?,
    private val save: (String) -> Unit,
    // Whether Android lets the app notify.
    private val allowed: () -> Boolean,
    private val later: (delayMillis: Long, action: () -> Unit) -> Unit,
) {
    // A server's push-enable, until the app answers it.
    private class Request(val page: Page, val id: Any)

    // Each server's page since it asked something, until it goes.
    private val pages = mutableMapOf<String, Page>()
    private val enabling = mutableMapOf<String, Request>()

    private val registrations: MutableMap<String, Registration>

    // The endpoint that the app gave each server's pages last, which they stored on the server. A page loaded since may
    // not know it, as when the distributor dropped it while no page was there.
    private val stored: MutableMap<String, String>

    init {
        val saved = runCatching { JSONObject(load()!!) }.getOrNull() ?: JSONObject()
        val savedRegistrations = saved.optJSONObject("registrations") ?: JSONObject()
        registrations = savedRegistrations.keys().asSequence().associateWith { server ->
            val registration = savedRegistrations.getJSONObject(server)
            val subscription = registration.optJSONObject("subscription")?.let {
                Subscription(it.getString("endpoint"), it.getJSONObject("keys").getString("p256dh"), it.getJSONObject("keys").getString("auth"))
            }
            Registration(registration.getString("vapidKey"), subscription)
        }.toMutableMap()
        val savedStored = saved.optJSONObject("stored") ?: JSONObject()
        stored = savedStored.keys().asSequence().associateWith(savedStored::getString).toMutableMap()
    }

    private fun save() = save(
        JSONObject()
            .put("registrations", JSONObject(registrations.mapValues { (_, it) -> JSONObject().put("vapidKey", it.vapidKey).put("subscription", it.subscription?.toJson()) }))
            .put("stored", JSONObject(stored.toMap()))
            .toString()
    )

    // prepare gets what turning a server's notifications on needs first, such as Android's permission, and gives a way to
    // stop waiting for it.
    fun receive(server: String, page: Page, message: String, prepare: (done: (error: String?) -> Unit) -> () -> Unit) {
        val request = runCatching { JSONObject(message) }.getOrNull() ?: return
        val id = request.opt("id") ?: return
        pages[server] = page
        when (request.optString("type")) {
            "push-subscription" -> {
                if (server in registrations && !allowed()) answer(server, id, "error", "blocked") else give(server, id)
            }
            "push-enable" -> enable(server, Request(page, id), request.optString("vapidKey"), prepare)
            "push-disable" -> {
                turnOff(server)
                answer(server, id, "ok", true)
            }
        }
    }

    private fun enable(server: String, request: Request, vapidKey: String, prepare: (done: (error: String?) -> Unit) -> () -> Unit) {
        enabling[server] = request
        val stop = prepare { error ->
            if (enabling[server] != request) return@prepare
            if (error == null && runCatching { distributor.register(server, vapidKey) }.isSuccess) {
                registrations[server] = Registration(vapidKey, registrations[server]?.subscription)
                save()
            } else {
                finish(server) { answer(server, it, "error", error ?: "failed") }
            }
        }
        // Before the page gives up after a minute, so that it doesn't miss an answer. A registration that comes later
        // reaches it as a change.
        later(59_000) {
            if (enabling[server] != request) return@later
            stop()
            finish(server) { answer(server, it, "error", "failed") }
        }
    }

    // Registers again, as UnifiedPush recommends on every start, the servers whose notifications are on.
    fun registerAll() = registrations.forEach { (server, registration) -> runCatching { distributor.register(server, registration.vapidKey) } }

    fun newEndpoint(server: String, subscription: Subscription) {
        // Unless notifications went off since.
        val registration = registrations[server] ?: return distributor.unregister(server)
        registrations[server] = registration.copy(subscription = subscription)
        save()
        finish(server) { if (allowed()) give(server, it) else answer(server, it, "error", "blocked") }
    }

    fun failed(server: String) = finish(server) { answer(server, it, "error", "failed") }

    // The distributor dropped the registration, as when it was uninstalled.
    fun unregistered(server: String) {
        registrations -= server
        save()
        finish(server) { answer(server, it, "error", "failed") }
    }

    // The server's page went, as when it loads another one, and can't hear the app until the next one asks.
    fun left(server: String) {
        pages -= server
    }

    // Forgets a removed server, and gives the endpoint that its pages stored on it.
    fun remove(server: String): String? {
        val endpoint = stored[server]
        turnOff(server)
        pages -= server
        return endpoint
    }

    // After the page deleted the subscription on the server.
    private fun turnOff(server: String) {
        registrations -= server
        stored -= server
        save()
        enabling -= server
        distributor.unregister(server)
    }

    // Answers the server's push-enable, if its page is still there, and then tells the page of anything else.
    private fun finish(server: String, answer: (id: Any) -> Unit) {
        val request = enabling.remove(server)
        if (request != null && request.page == pages[server]) answer(request.id)
        sync(server)
    }

    private fun answer(server: String, id: Any, key: String, value: Any) {
        pages[server]?.post(JSONObject().put("id", id).put(key, value).toString())
    }

    // Answers with the server's subscription, which the page stores. An event right before tells it of another one that
    // the server's pages stored, which it may not know, and deletes then.
    private fun give(server: String, id: Any) {
        val subscription = registrations[server]?.subscription
        if (server !in stored && subscription != null) {
            stored[server] = subscription.endpoint
            save()
        }
        sync(server)
        answer(server, id, "subscription", subscription?.toJson() ?: JSONObject.NULL)
    }

    // Tells the server's page of a subscription that the server's pages didn't store, with the one they did. A new one
    // waits until Android lets the app notify. A pending push-enable never sees one, as each change answers it first.
    private fun sync(server: String) {
        val page = pages[server] ?: return
        val subscription = registrations[server]?.subscription
        if (subscription?.endpoint == stored[server] || (subscription != null && !allowed())) return
        page.post(
            JSONObject()
                .put("type", "push-subscription-changed")
                .put("subscription", subscription?.toJson() ?: JSONObject.NULL)
                .put("previous", stored[server]?.let { JSONObject().put("endpoint", it) } ?: JSONObject.NULL)
                .toString()
        )
        if (subscription == null) stored -= server else stored[server] = subscription.endpoint
        save()
    }
}
