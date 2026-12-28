package server

import (
	"encoding/json"
	"net/http"
)

const (
	gripiIconG    = `<path fill="#F24405" d="M0 0H300V100H100V300H200V200H300V400H0Z"/>`
	gripiIconPI   = `<g fill="#F1EFE9" transform="translate(400 0)"><path fill-rule="evenodd" d="M0 0H300V200H200V300H100V400H0ZM100 100V200H200V100Z"/><path d="M300 200H400V400H300Z"/></g>`
	serviceWorker = `importScripts("/assets/notification_preview.js", "/assets/web_push_worker.js");

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function displayNotification(data) {
  return self.gripiDisplayPushNotification(data, self);
}

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (!["gripi-notification", "gripi-notification-test"].includes(data.type)) return;
  event.waitUntil(displayNotification(data));
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch (_error) {
    return;
  }
  if (!["gripi-notification", "gripi-notification-test"].includes(data.type)) return;
  event.waitUntil(displayNotification(data));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  if (event.action === "deny") {
    event.waitUntil(self.gripiDenySudo(event.notification, self));
    return;
  }
  const url = event.notification.data?.url || "/";
  event.waitUntil((async () => {
    const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clientList) {
      if ("focus" in client) {
        await client.focus();
        if ("navigate" in client) await client.navigate(url);
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
`
)

type manifest struct {
	Name            string         `json:"name"`
	ShortName       string         `json:"short_name"`
	StartURL        string         `json:"start_url"`
	Scope           string         `json:"scope"`
	Display         string         `json:"display"`
	BackgroundColor string         `json:"background_color"`
	ThemeColor      string         `json:"theme_color"`
	Icons           []manifestIcon `json:"icons"`
	// The instance name alone, which Gripi's own apps name a server after.
	InstanceName string `json:"gripi_instance_name"`
}

type manifestIcon struct {
	Source  string `json:"src"`
	Sizes   string `json:"sizes"`
	Type    string `json:"type"`
	Purpose string `json:"purpose"`
}

func (app *application) registerPWARoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /manifest.webmanifest", app.webManifest)
	mux.HandleFunc("/manifest.webmanifest", http.NotFound)
	mux.HandleFunc("GET /app-icon.svg", app.appIcon)
	mux.HandleFunc("/app-icon.svg", http.NotFound)
	mux.HandleFunc("GET /app-icon-maskable.svg", app.maskableAppIcon)
	mux.HandleFunc("/app-icon-maskable.svg", http.NotFound)
	mux.HandleFunc("GET /service-worker.js", app.serviceWorker)
	mux.HandleFunc("/service-worker.js", http.NotFound)
	mux.HandleFunc("GET /notification-test", app.notificationTest)
	mux.HandleFunc("/notification-test", http.NotFound)
}

func (app *application) webManifest(response http.ResponseWriter, _ *http.Request) {
	response.Header().Set("Content-Type", "application/manifest+json")
	writeJSON(response, manifest{
		Name:            "Gripi (" + app.config.InstanceName + ")",
		ShortName:       "Gripi (" + app.config.InstanceName + ")",
		StartURL:        "/",
		Scope:           "/",
		Display:         "standalone",
		BackgroundColor: "#18181e",
		ThemeColor:      "#18181e",
		Icons: []manifestIcon{
			{Source: "/app-icon.svg", Sizes: "any", Type: "image/svg+xml", Purpose: "any"},
			{Source: "/app-icon-maskable.svg", Sizes: "any", Type: "image/svg+xml", Purpose: "maskable"},
		},
		InstanceName: app.config.InstanceName,
	})
}

func (app *application) appIcon(response http.ResponseWriter, _ *http.Request) {
	response.Header().Set("Content-Type", "image/svg+xml")
	_, _ = response.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800">
  <rect width="800" height="800" rx="96" fill="#18181e"/>
  <g transform="translate(100 250) scale(0.75)">` + gripiIconG + gripiIconPI + `</g>
</svg>
`))
}

func (app *application) maskableAppIcon(response http.ResponseWriter, _ *http.Request) {
	response.Header().Set("Content-Type", "image/svg+xml")
	_, _ = response.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800">
  <rect width="800" height="800" fill="#18181e"/>
  <g transform="translate(140 270) scale(0.65)">` + gripiIconG + gripiIconPI + `</g>
</svg>
`))
}

func (app *application) serviceWorker(response http.ResponseWriter, _ *http.Request) {
	response.Header().Set("Content-Type", "application/javascript;charset=utf-8")
	response.Header().Set("Cache-Control", "no-cache")
	instanceName, _ := json.Marshal(app.config.InstanceName)
	_, _ = response.Write([]byte("self.gripiInstanceName = " + string(instanceName) + ";\n" + serviceWorker))
}

func (app *application) notificationTest(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = app.templates.ExecuteTemplate(response, "notification_test.html", struct {
		Nonce        string
		InstanceName string
	}{requestNonce(request), app.config.InstanceName})
}
