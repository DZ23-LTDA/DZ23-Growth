/**
 * Global error bus for the HTTP layer.
 *
 * The HTTP client emits every uncaught ApiError here. UI (typically a
 * shell mount, e.g. AppShell) subscribes and translates the error into:
 *
 *   - a toast (all errors), and/or
 *   - a full-screen StateShell for 401/403/5xx that must interrupt flow.
 *
 * Keeping this in a separate module avoids circular deps between api.ts
 * and sonner / react.
 */

import type { ApiError } from "@/lib/http/ApiError";

type Listener = (err: ApiError) => void;

const listeners = new Set<Listener>();

export function onGlobalApiError(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function emitGlobalError(err: ApiError): void {
  for (const l of listeners) {
    try {
      l(err);
    } catch {
      // never let a listener crash the emitter
    }
  }
}
