import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { WIDE_LAYOUT_QUERY, useWideLayout } from "./useWideLayout";

/**
 * F1-I3: o corte "tabela em tela larga, lista em tela estreita" é um só no design system
 * (640 px), usado pela DataTable e por toda grade larga (ex.: matriz de permissões).
 */
const original = window.matchMedia;

function fakeMatchMedia(initial: boolean) {
  const listeners = new Set<() => void>();
  const state = { matches: initial };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      get matches() {
        return query === WIDE_LAYOUT_QUERY ? state.matches : false;
      },
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      dispatchEvent: () => false,
    }),
  });
  return {
    set(next: boolean) {
      state.matches = next;
      for (const fn of listeners) fn();
    },
  };
}

afterEach(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: original });
});

describe("useWideLayout", () => {
  it("o corte é 640 px", () => {
    expect(WIDE_LAYOUT_QUERY).toBe("(min-width: 640px)");
  });

  it("acompanha a largura da janela", () => {
    const media = fakeMatchMedia(false);
    const { result } = renderHook(() => useWideLayout());
    expect(result.current).toBe(false);
    act(() => media.set(true));
    expect(result.current).toBe(true);
  });

  it("sem matchMedia (ambiente sem janela real) assume tela larga", () => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
    const { result } = renderHook(() => useWideLayout());
    expect(result.current).toBe(true);
  });
});
