import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

type WorkerHandler = (event: {
  notification: { close(): void; data: { url: string } };
  waitUntil(value: Promise<void>): void;
}) => void;

function loadNotificationClickHandler(openWindow: ReturnType<typeof vi.fn>): WorkerHandler {
  const handlers = new Map<string, WorkerHandler>();
  const self = {
    location: { origin: "https://app.dz23.com.br" },
    clients: {
      matchAll: vi.fn(async () => []),
      openWindow,
      claim: vi.fn(),
    },
    registration: { showNotification: vi.fn() },
    skipWaiting: vi.fn(),
    addEventListener: vi.fn((name: string, handler: WorkerHandler) => handlers.set(name, handler)),
  };

  runInNewContext(readFileSync("public/push-sw.js", "utf8"), { self, URL });
  const handler = handlers.get("notificationclick");
  if (!handler) throw new Error("notificationclick handler was not registered");
  return handler;
}

async function click(handler: WorkerHandler, url: string): Promise<void> {
  let task: Promise<void> | undefined;
  handler({
    notification: { close: vi.fn(), data: { url } },
    waitUntil(value) { task = value; },
  });
  await task;
}

describe("push service worker navigation policy", () => {
  it("falls back to the home path for an external notification URL", async () => {
    const openWindow = vi.fn(async () => undefined);
    await click(loadNotificationClickHandler(openWindow), "https://evil.example/phishing");
    expect(openWindow).toHaveBeenCalledWith("/");
  });

  it("preserves an application path, query and hash", async () => {
    const openWindow = vi.fn(async () => undefined);
    await click(loadNotificationClickHandler(openWindow), "/dashboard/atendimento?ticket=1#latest");
    expect(openWindow).toHaveBeenCalledWith("/dashboard/atendimento?ticket=1#latest");
  });
});
