import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scheduleServiceWorkerRegistration } from "./scheduleServiceWorkerRegistration";

const registerSW = vi.fn();

vi.mock("@/pwa/registerSW", () => ({ registerSW }));

describe("scheduleServiceWorkerRegistration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    registerSW.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits until after load and then delays registration", async () => {
    Object.defineProperty(document, "readyState", { configurable: true, value: "loading" });

    scheduleServiceWorkerRegistration();
    window.dispatchEvent(new Event("load"));

    await vi.advanceTimersByTimeAsync(4_999);
    expect(registerSW).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledOnce());
  });

  it("schedules immediately when the page has already loaded", async () => {
    Object.defineProperty(document, "readyState", { configurable: true, value: "complete" });

    scheduleServiceWorkerRegistration();
    expect(registerSW).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledOnce());
  });

  it("contains a rejected registration without an unhandled failure", async () => {
    Object.defineProperty(document, "readyState", { configurable: true, value: "complete" });
    registerSW.mockRejectedValueOnce(new Error("registration failed"));

    scheduleServiceWorkerRegistration();

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    expect(registerSW).toHaveBeenCalledOnce();
  });
});
