import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDebounced } from "./useDebounced";

/**
 * F3 FLAKY-ACT-RAIZ — o atraso de digitação espera só quando há texto. Quando a busca fica vazia
 * (limpar o campo, escolher um resultado), o valor muda na hora: não sobra timer que dispare depois
 * e atualize o componente fora do act (por exemplo, no meio do axe.run de um teste).
 */
describe("useDebounced", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("texto novo só aparece depois do atraso", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, 250), { initialProps: { value: "" } });
    rerender({ value: "ces" });
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(249));
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe("ces");
  });

  it("digitação seguida reinicia o atraso e fica só o último valor", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, 250), { initialProps: { value: "" } });
    rerender({ value: "ce" });
    act(() => vi.advanceTimersByTime(200));
    rerender({ value: "cesta" });
    act(() => vi.advanceTimersByTime(200));
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(50));
    expect(result.current).toBe("cesta");
  });

  it("valor vazio entra na hora, sem esperar o atraso e sem deixar timer pendente", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, 250), { initialProps: { value: "" } });
    rerender({ value: "cesta" });
    act(() => vi.advanceTimersByTime(250));
    expect(result.current).toBe("cesta");

    rerender({ value: "" });
    expect(result.current).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limpar no meio da digitação cancela o timer do texto anterior", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, 250), { initialProps: { value: "" } });
    rerender({ value: "ces" });
    rerender({ value: "" });
    expect(result.current).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(500));
    expect(result.current).toBe("");
  });

  it("montar com valor vazio não agenda timer", () => {
    renderHook(() => useDebounced("", 250));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("valor que já é o atual (montagem com texto, ou voltar ao mesmo texto) não agenda timer", () => {
    const { result, rerender } = renderHook(({ value }) => useDebounced(value, 250), { initialProps: { value: "cesta" } });
    expect(result.current).toBe("cesta");
    expect(vi.getTimerCount()).toBe(0);
    rerender({ value: "cestas" });
    expect(vi.getTimerCount()).toBe(1);
    rerender({ value: "cesta" });
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current).toBe("cesta");
  });
});
