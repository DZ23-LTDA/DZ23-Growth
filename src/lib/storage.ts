/**
 * Safe localStorage helpers with the `sofia_os_` namespace.
 * All persisted data in the app should flow through these.
 */

const PREFIX = "sofia_os_";

const isBrowser = () => typeof window !== "undefined" && !!window.localStorage;

export function storageKey(name: string): string {
  return name.startsWith(PREFIX) ? name : `${PREFIX}${name}`;
}

export function getStorageItem<T>(name: string, fallback: T): T {
  if (!isBrowser()) return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey(name));
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function setStorageItem<T>(name: string, value: T): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(storageKey(name), JSON.stringify(value));
  } catch {
    /* quota / serialization errors are non-fatal for local compatibility storage */
  }
}

export function removeStorageItem(name: string): void {
  if (!isBrowser()) return;
  window.localStorage.removeItem(storageKey(name));
}

export function resetStorageNamespace(): void {
  if (!isBrowser()) return;
  const keys: string[] = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (k && k.startsWith(PREFIX)) keys.push(k);
  }
  keys.forEach((k) => window.localStorage.removeItem(k));
}

export const STORAGE_PREFIX = PREFIX;
