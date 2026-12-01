/**
 * Tenant-aware storage layer for DZ23 (mock multi-tenant).
 *
 * Every business store goes through `tenantStorage`. It namespaces the
 * persisted key with the current `tenantId`:
 *
 *   raw key  →  sofia_os_contacts
 *   actual   →  sofia_os_contacts::tenant_demo_1
 *
 * Switching tenant calls `switchTenantStores(newId)` which:
 *   1. Resets each registered store to its captured initial state.
 *   2. Updates the active tenant id (and persists it in plain localStorage).
 *   3. Re-runs `persist.rehydrate()` so each store picks up the data
 *      stored under the new namespace (or stays at the seed if empty).
 *
 * This mirrors the tenant isolation enforced by the backend API: each tenant
 * only ever sees its own rows. Pure UI/user prefs (theme, notifications,
 * profile, last-selected tenant) stay global — they do NOT use this storage.
 */

import type { PersistStorage, StorageValue } from "zustand/middleware";

const LAST_TENANT_KEY = "sofia_os_active_tenant";
const DEFAULT_TENANT_ID = "co_acme";

const isBrowser = () => typeof window !== "undefined" && !!window.localStorage;

function readInitialTenantId(): string {
  if (!isBrowser()) return DEFAULT_TENANT_ID;
  try {
    return window.localStorage.getItem(LAST_TENANT_KEY) ?? DEFAULT_TENANT_ID;
  } catch {
    return DEFAULT_TENANT_ID;
  }
}

let currentTenantId = readInitialTenantId();

export function getActiveTenantId(): string {
  return currentTenantId;
}

export function setActiveTenantId(id: string): void {
  currentTenantId = id;
  if (isBrowser()) {
    try {
      window.localStorage.setItem(LAST_TENANT_KEY, id);
    } catch {
      /* ignore quota */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Registry of persisted stores so we can rehydrate all of them on switch.    */
/* -------------------------------------------------------------------------- */

interface PersistedStore {
  getState: () => unknown;
  /** zustand ≥ 4.5: estado do criador, ANTES da hidratação do persist. */
  getInitialState?: () => unknown;
  setState: (partial: unknown, replace?: false) => void;
  persist?: {
    rehydrate: () => Promise<void> | void;
  };
}

const registry: Array<{ store: PersistedStore; initial: unknown }> = [];

/**
 * Enquanto as stores voltam ao estado inicial na troca de empresa, nada é gravado: o `persist`
 * grava a cada `setState`, e sem esta trava o estado inicial (ou o da empresa anterior)
 * sobrescreveria o que a empresa nova já tinha salvo (F1-E2).
 */
let writesSuspended = false;

export function registerTenantStore(store: unknown): void {
  const s = store as PersistedStore;
  // F1-E2: o `persist` com localStorage hidrata de forma síncrona ao criar a store, então
  // `getState()` aqui já traz os dados da empresa do boot. Guardar isso como "inicial" levava
  // os dados da empresa A para a B na troca. O estado inicial certo é o do criador.
  const initial = typeof s.getInitialState === "function" ? s.getInitialState() : s.getState();
  // Shallow snapshot so we can reset per-tenant data fields without losing action references.
  registry.push({ store: s, initial: { ...(initial as object) } });
}

export async function rehydrateAllTenantStores(): Promise<void> {
  // F1-FIX5: a gravação fica suspensa do reset ATÉ o fim do rehydrate de todas as stores. Antes,
  // ela voltava logo depois do reset: algo que gravasse enquanto a empresa nova ainda hidratava
  // (rehydrate assíncrono) sobrescrevia o que ela tinha salvo com o estado inicial.
  writesSuspended = true;
  try {
    for (const { store, initial } of registry) {
      // Reset data fields back to seed; action functions are stable refs and
      // are restored from `initial` (they were captured at boot).
      store.setState(initial);
      if (store.persist?.rehydrate) {
        try {
          await store.persist.rehydrate();
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    writesSuspended = false;
  }
}

export async function switchTenantStores(newTenantId: string): Promise<void> {
  if (newTenantId === currentTenantId) return;
  setActiveTenantId(newTenantId);
  await rehydrateAllTenantStores();
}

/* -------------------------------------------------------------------------- */
/* zustand `PersistStorage` impl that namespaces keys by current tenant.       */
/* -------------------------------------------------------------------------- */

function makeKey(name: string): string {
  return `${name}::${currentTenantId}`;
}

export const tenantStorage: PersistStorage<unknown> = {
  getItem: (name) => {
    if (!isBrowser()) return null;
    try {
      const raw = window.localStorage.getItem(makeKey(name));
      if (raw == null) return null;
      return JSON.parse(raw) as StorageValue<unknown>;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (!isBrowser() || writesSuspended) return;
    try {
      window.localStorage.setItem(makeKey(name), JSON.stringify(value));
    } catch {
      /* quota */
    }
  },
  removeItem: (name) => {
    if (!isBrowser()) return;
    try {
      window.localStorage.removeItem(makeKey(name));
    } catch {
      /* ignore */
    }
  },
};

/** List every tenant-namespaced key currently in localStorage (debugging). */
export function listTenantKeys(): string[] {
  if (!isBrowser()) return [];
  const out: string[] = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (k && k.includes("::")) out.push(k);
  }
  return out;
}
