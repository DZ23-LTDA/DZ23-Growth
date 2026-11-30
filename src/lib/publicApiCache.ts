// DZ23 — ephemeral in-memory cache for public APIs.
// Results may contain company/address/geocoding data, so they are never persisted
// in browser storage or shared across browser sessions.

const PREFIX = "sofia_os_public_api::";

interface Entry<T> {
  v: T;
  exp: number;
}

const entries = new Map<string, Entry<unknown>>();

export function getCachedPublicApiResult<T>(key: string): T | null {
  const fullKey = PREFIX + key;
  const entry = entries.get(fullKey) as Entry<T> | undefined;
  if (!entry) return null;
  if (entry.exp < Date.now()) {
    entries.delete(fullKey);
    return null;
  }
  return entry.v;
}

export function setCachedPublicApiResult<T>(key: string, value: T, ttlMinutes: number): void {
  if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) return;
  entries.set(PREFIX + key, { v: value, exp: Date.now() + ttlMinutes * 60_000 });
}

export function clearPublicApiCache(prefix?: string): number {
  const fullPrefix = PREFIX + (prefix ?? "");
  const keys = [...entries.keys()].filter((key) => key.startsWith(fullPrefix));
  keys.forEach((key) => entries.delete(key));
  return keys.length;
}

export interface PublicApiCacheItem {
  key: string;
  expiresAt: number;
}

export function listPublicApiCache(): PublicApiCacheItem[] {
  const items: PublicApiCacheItem[] = [];
  for (const [key, entry] of entries) {
    if (!key.startsWith(PREFIX)) continue;
    if (entry.exp < Date.now()) {
      entries.delete(key);
      continue;
    }
    items.push({ key: key.slice(PREFIX.length), expiresAt: entry.exp });
  }
  return items;
}

export function removePublicApiCacheItem(key: string): boolean {
  return entries.delete(PREFIX + key);
}

/** Fetch with timeout — returns null on timeout/abort. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
