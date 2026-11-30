import { afterEach, describe, expect, it, vi } from "vitest";

import { ensurePushSw } from "./push";

describe("push service worker registration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses a dedicated scope so it cannot replace the app service worker", async () => {
    Object.defineProperty(window, "PushManager", { configurable: true, value: class PushManager {} });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission: vi.fn() },
    });

    const registration = {
      scope: `${window.location.origin}/push/`,
      active: { scriptURL: `${window.location.origin}/push-sw.js` },
      pushManager: {},
    } as ServiceWorkerRegistration;
    const appRegistration = {
      scope: `${window.location.origin}/`,
      active: { scriptURL: `${window.location.origin}/sw.js` },
    } as ServiceWorkerRegistration;
    const getRegistrations = vi.fn().mockResolvedValue([appRegistration]);
    const register = vi.fn().mockResolvedValue(registration);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations, register },
    });

    await expect(ensurePushSw()).resolves.toBe(registration);
    expect(getRegistrations).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledWith("/push-sw.js", { scope: "/push/" });
  });

  it("does not mistake the root app registration for the push registration", async () => {
    Object.defineProperty(window, "PushManager", { configurable: true, value: class PushManager {} });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission: vi.fn() },
    });

    const appRegistration = {
      scope: `${window.location.origin}/`,
      active: { scriptURL: `${window.location.origin}/sw.js` },
    } as ServiceWorkerRegistration;
    const pushRegistration = {
      scope: `${window.location.origin}/push/`,
      active: { scriptURL: `${window.location.origin}/push-sw.js` },
      pushManager: {},
    } as ServiceWorkerRegistration;
    const register = vi.fn().mockResolvedValue(pushRegistration);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations: vi.fn().mockResolvedValue([appRegistration]), register },
    });

    await expect(ensurePushSw()).resolves.toBe(pushRegistration);
    expect(register).toHaveBeenCalledOnce();
  });

  it("removes only a legacy root push worker after the dedicated worker is registered", async () => {
    Object.defineProperty(window, "PushManager", { configurable: true, value: class PushManager {} });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission: vi.fn() },
    });

    const unregisterLegacy = vi.fn().mockResolvedValue(true);
    const unregisterApp = vi.fn().mockResolvedValue(true);
    const legacyRegistration = {
      scope: `${window.location.origin}/`,
      active: { scriptURL: `${window.location.origin}/push-sw.js` },
      unregister: unregisterLegacy,
    } as unknown as ServiceWorkerRegistration;
    const appRegistration = {
      scope: `${window.location.origin}/`,
      active: { scriptURL: `${window.location.origin}/sw.js` },
      unregister: unregisterApp,
    } as unknown as ServiceWorkerRegistration;
    const pushRegistration = {
      scope: `${window.location.origin}/push/`,
      active: { scriptURL: `${window.location.origin}/push-sw.js` },
      pushManager: {},
    } as ServiceWorkerRegistration;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistrations: vi.fn().mockResolvedValue([legacyRegistration, appRegistration]),
        register: vi.fn().mockResolvedValue(pushRegistration),
      },
    });

    await expect(ensurePushSw()).resolves.toBe(pushRegistration);
    expect(unregisterLegacy).toHaveBeenCalledOnce();
    expect(unregisterApp).not.toHaveBeenCalled();
  });
});
