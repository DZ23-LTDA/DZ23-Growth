const REGISTRATION_DELAY_MS = 5_000;

function registerServiceWorker(): void {
  void import("@/pwa/registerSW")
    .then(({ registerSW }) => registerSW())
    .catch(() => undefined);
}

function scheduleRegistration(): void {
  window.setTimeout(registerServiceWorker, REGISTRATION_DELAY_MS);
}

export function scheduleServiceWorkerRegistration(): void {
  if (document.readyState === "complete") {
    scheduleRegistration();
    return;
  }

  window.addEventListener("load", scheduleRegistration, { once: true });
}
