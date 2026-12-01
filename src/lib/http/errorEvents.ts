/**
 * Global error bus for the HTTP layer.
 *
 * The HTTP client emits every uncaught ApiError here. UI (typically a
 * shell mount, e.g. AppShell) subscribes and translates the error into:
 *
 *   - a toast, and/or
 *   - a full-screen StateShell for 401/5xx that must interrupt flow.
 *   403 never covers the screen: reads (GET/HEAD) are handled by each screen's own
 *   "sem permissão" state; writes get a toast (see GlobalApiErrorBridge).
 *
 * Keeping this in a separate module avoids circular deps between api.ts
 * and sonner / react.
 */

import type { ApiError } from "@/lib/http/ApiError";

/** Contexto da requisição que falhou (o bridge decide a reação pelo método). */
export interface GlobalApiErrorContext {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
}

type Listener = (err: ApiError, ctx: GlobalApiErrorContext) => void;

const listeners = new Set<Listener>();

export function onGlobalApiError(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function emitGlobalError(err: ApiError, ctx: GlobalApiErrorContext = {}): void {
  for (const l of listeners) {
    try {
      l(err, ctx);
    } catch {
      // never let a listener crash the emitter
    }
  }
}
