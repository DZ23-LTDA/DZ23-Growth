import { afterEach, describe, expect, it, vi } from "vitest";

import { registerSW } from "./registerSW";

describe("registerSW", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("unregisters the app service worker on the first-login onboarding route", async () => {
    vi.stubEnv("PROD", true);
    window.history.pushState({}, "", "/onboarding/first-login?token=setup-token");

    const unregister = vi.fn().mockResolvedValue(true);
    const getRegistrations = vi.fn().mockResolvedValue([
      {
        active: { scriptURL: "https://app.dz23.com.br/sw.js" },
        unregister,
      },
      {
        active: { scriptURL: "https://app.dz23.com.br/push-sw.js" },
        unregister: vi.fn(),
      },
    ]);

    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations },
    });

    await registerSW();

    expect(getRegistrations).toHaveBeenCalledTimes(1);
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});
