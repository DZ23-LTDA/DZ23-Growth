/* DZ23 — Push Notifications Service Worker
 * Handles only Web Push (`push` + `notificationclick`). It does NOT cache
 * app assets and is not an offline app-shell worker.
 */

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (_e) {
    payload = { title: "DZ23", body: event.data ? event.data.text() : "" };
  }

  const title = payload.title || "DZ23";
  const options = {
    body: payload.body || "Você tem uma nova notificação.",
    icon: payload.icon || "/assets/logo/apple-touch-icon.png",
    badge: payload.badge || "/assets/logo/favicon-32.png",
    image: payload.image,
    tag: payload.tag,
    data: { url: payload.url || "/", ...(payload.data || {}) },
    actions: payload.actions || [],
    requireInteraction: !!payload.requireInteraction,
    silent: !!payload.silent,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const requestedUrl = (event.notification.data && event.notification.data.url) || "/";
  let targetUrl = "/";
  try {
    const parsed = new URL(requestedUrl, self.location.origin);
    if (parsed.origin === self.location.origin) {
      targetUrl = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch (_e) { /* keep the safe home fallback */ }

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        try {
          const url = new URL(client.url);
          if (url.origin === self.location.origin) {
            await client.focus();
            if ("navigate" in client) await client.navigate(targetUrl);
            return;
          }
        } catch (_e) { /* ignore */ }
      }
      if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
    })(),
  );
});
