/* Push notifications client — registration + subscription helpers.
 * Safe in Lovable preview/dev: refuses to register the SW in those contexts
 * to avoid stale workers. The worker only handles `push`/`notificationclick`
 * and never caches app assets.
 */

const PUSH_SW_PATH = "/push-sw.js";
const PUSH_SW_SCOPE = "/push/";

function registrationScriptUrl(registration: ServiceWorkerRegistration): string | undefined {
  return (registration.active ?? registration.waiting ?? registration.installing)?.scriptURL;
}

function isPushWorker(registration: ServiceWorkerRegistration): boolean {
  const scriptUrl = registrationScriptUrl(registration);
  return Boolean(scriptUrl && new URL(scriptUrl, window.location.origin).pathname === PUSH_SW_PATH);
}

function isDedicatedPushRegistration(registration: ServiceWorkerRegistration): boolean {
  return (
    registration.scope === new URL(PUSH_SW_SCOPE, window.location.origin).href &&
    isPushWorker(registration)
  );
}

async function getPushRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const registrations = await navigator.serviceWorker.getRegistrations();
  return registrations.find(isDedicatedPushRegistration);
}

export type PushPermission = "default" | "granted" | "denied" | "unsupported";

export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function getPermission(): PushPermission {
  if (!isPushSupported()) return "unsupported";
  return Notification.permission as PushPermission;
}

function isPreviewHost(): boolean {
  if (typeof window === "undefined") return false;
  const h = window.location.hostname;
  return (
    h.startsWith("id-preview--") ||
    h.startsWith("preview--") ||
    h === "lovableproject.com" ||
    h.endsWith(".lovableproject.com") ||
    h === "lovableproject-dev.com" ||
    h.endsWith(".lovableproject-dev.com") ||
    h === "beta.lovable.dev" ||
    h.endsWith(".beta.lovable.dev")
  );
}

function canRegisterSw(): boolean {
  if (!isPushSupported()) return false;
  if (window.self !== window.top) return false; // iframe
  if (isPreviewHost()) return false;
  if (new URLSearchParams(window.location.search).has("sw") &&
      new URLSearchParams(window.location.search).get("sw") === "off") return false;
  return true;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}

export async function ensurePushSw(): Promise<ServiceWorkerRegistration | null> {
  if (!canRegisterSw()) return null;
  const registrations = await navigator.serviceWorker.getRegistrations();
  const existing = registrations.find(isDedicatedPushRegistration);
  if (existing) return existing;
  const registered = await navigator.serviceWorker.register(PUSH_SW_PATH, { scope: PUSH_SW_SCOPE });

  await Promise.all(
    registrations
      .filter((registration) => isPushWorker(registration) && !isDedicatedPushRegistration(registration))
      .map((registration) => registration.unregister()),
  );

  return registered;
}

export async function requestPermission(): Promise<PushPermission> {
  if (!isPushSupported()) return "unsupported";
  const result = await Notification.requestPermission();
  return result as PushPermission;
}

export async function subscribeToPush(
  vapidKey: string,
): Promise<PushSubscription | null> {
  const reg = await ensurePushSw();
  if (!reg) return null;
  const existing = await reg.pushManager.getSubscription();
  if (existing) return existing;
  return reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(vapidKey) as BufferSource,
  });
}

export async function unsubscribeFromPush(): Promise<boolean> {
  const reg = await getPushRegistration();
  if (!reg) return false;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return false;
  return sub.unsubscribe();
}

export async function getCurrentSubscription(): Promise<PushSubscription | null> {
  const reg = await getPushRegistration();
  if (!reg) return null;
  return reg.pushManager.getSubscription();
}

export function showLocalNotification(title: string, body: string) {
  if (!isPushSupported() || Notification.permission !== "granted") return;
  getPushRegistration().then((reg) => {
    if (reg) reg.showNotification(title, { body, icon: "/assets/logo/apple-touch-icon.png" });
  });
}
