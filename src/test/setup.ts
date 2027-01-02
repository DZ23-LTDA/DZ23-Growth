import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";

import { clearDrafts, lockDrafts } from "@/features/drafts/draft-storage";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearDrafts();
  lockDrafts();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// jsdom polyfills for shadcn/radix
if (!("matchMedia" in window)) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

if (!("ResizeObserver" in window)) {
  // @ts-expect-error jsdom polyfill
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// Node 22 + jsdom nao expoe localStorage sem --localstorage-file.
// O beforeEach acima chama localStorage.clear(), entao sem este shim
// todos os 848 testes falham com "localStorage is not available".
// Mesma classe de falha já corrigida em outros projetos do DZ23.
class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  clear() {
    this.store.clear();
  }
  getItem(key: string) {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  key(index: number) {
    const keys = Array.from(this.store.keys());
    return index >= 0 && index < keys.length ? keys[index] : null;
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  setItem(key: string, value: string) {
    this.store.set(String(key), String(value));
  }
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  if (!(name in globalThis) || globalThis[name] == null) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: new MemoryStorage(),
    });
    Object.defineProperty(window, name, {
      configurable: true,
      writable: true,
      value: globalThis[name],
    });
  }
}