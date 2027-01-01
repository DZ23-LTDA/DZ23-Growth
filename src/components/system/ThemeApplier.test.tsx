import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ThemeApplier } from "@/components/system/ThemeApplier";
import { contrastRatio } from "@/design/brand-color";
import { useSettingsStore } from "@/stores/settingsStore";

const root = document.documentElement;

afterEach(() => {
  // Desmonta antes de mexer na store: senão o reset atualiza o ThemeApplier fora do act().
  cleanup();
  root.classList.remove("dark");
  for (const name of ["--primary", "--primary-foreground", "--primary-hover", "--ring", "--sidebar-primary", "--sidebar-primary-foreground", "--sidebar-ring"]) {
    root.style.removeProperty(name);
  }
  useSettingsStore.getState().reset();
});

describe("ThemeApplier — cor da marca com contraste AA (F1-I2)", () => {
  it("no tema escuro, o verde-azulado padrão ganha texto legível no botão e como link", () => {
    root.classList.add("dark");
    useSettingsStore.setState({ primaryColor: "#0f766e" });
    render(<ThemeApplier />);
    const primary = root.style.getPropertyValue("--primary");
    const foreground = root.style.getPropertyValue("--primary-foreground");
    expect(contrastRatio(foreground, primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(foreground, root.style.getPropertyValue("--primary-hover"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(primary, "#0f141b")).toBeGreaterThanOrEqual(4.5);
    expect(root.style.getPropertyValue("--sidebar-primary-foreground")).toBe(foreground);
  });

  it("ao trocar de claro para escuro, recalcula a cor da marca para o tema novo (F1-FIX9)", async () => {
    useSettingsStore.setState({ primaryColor: "#0f766e" });
    render(<ThemeApplier />);
    const lightPrimary = root.style.getPropertyValue("--primary");
    expect(contrastRatio(lightPrimary, "#ffffff")).toBeGreaterThanOrEqual(4.5);

    root.classList.add("dark");
    await waitFor(() => {
      const primary = root.style.getPropertyValue("--primary");
      expect(contrastRatio(primary, "#0f141b")).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(root.style.getPropertyValue("--primary-foreground"), primary)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("no tema claro, uma marca clara demais escurece até passar", () => {
    useSettingsStore.setState({ primaryColor: "#ffeb3b" });
    render(<ThemeApplier />);
    const primary = root.style.getPropertyValue("--primary");
    expect(contrastRatio(primary, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(root.style.getPropertyValue("--primary-foreground"), primary)).toBeGreaterThanOrEqual(4.5);
  });
});
