import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PwaInstallPrompt } from "./PwaInstallPrompt";

const DISMISSED_AT_KEY = "dz23:pwa-install-dismissed-at";

function installEvent(outcome: "accepted" | "dismissed" = "accepted") {
  const event = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
  };
  event.prompt = vi.fn().mockResolvedValue(undefined);
  event.userChoice = Promise.resolve({ outcome, platform: "web" });
  return event;
}

function offerInstall(outcome: "accepted" | "dismissed" = "accepted") {
  const event = installEvent(outcome);
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

function stubStandalone(standalone: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: standalone && query === "(display-mode: standalone)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

describe("PwaInstallPrompt", () => {
  beforeEach(() => {
    window.localStorage.clear();
    stubStandalone(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("convida a instalar quando o navegador oferece a instalação", () => {
    render(<PwaInstallPrompt />);
    expect(screen.queryByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeNull();

    const event = offerInstall();

    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Instalar" })).toBeVisible();
  });

  it("não convida quem já abriu o DZ23 instalado", () => {
    stubStandalone(true);
    render(<PwaInstallPrompt />);
    offerInstall();
    expect(screen.queryByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeNull();
  });

  it("'Agora não' esconde o convite por uma semana", () => {
    render(<PwaInstallPrompt />);
    offerInstall();
    fireEvent.click(screen.getByRole("button", { name: "Agora não" }));

    expect(screen.queryByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeNull();
    expect(Number(window.localStorage.getItem(DISMISSED_AT_KEY))).toBeGreaterThan(0);
  });

  it("instalar abre a caixa do navegador e some depois da escolha", async () => {
    render(<PwaInstallPrompt />);
    const event = offerInstall("accepted");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Instalar" }));
    });

    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeNull();
    expect(window.localStorage.getItem(DISMISSED_AT_KEY)).toBeNull();
  });

  it("funciona mesmo quando o navegador bloqueia o armazenamento local", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("bloqueado", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("bloqueado", "SecurityError");
    });

    render(<PwaInstallPrompt />);
    offerInstall();
    expect(screen.getByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Agora não" }));
    expect(screen.queryByRole("complementary", { name: "Instalar aplicativo DZ23" })).toBeNull();
  });

  it("no celular fica acima da barra de atalhos de baixo", () => {
    render(<PwaInstallPrompt />);
    offerInstall();
    const aside = screen.getByRole("complementary", { name: "Instalar aplicativo DZ23" });
    expect(aside.className).toContain("bottom-[calc(5.5rem+env(safe-area-inset-bottom))]");
    expect(aside.className).toContain("md:bottom-5");
  });
});
