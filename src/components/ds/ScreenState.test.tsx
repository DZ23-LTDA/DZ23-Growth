import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ScreenState } from "./ScreenState";
import { expectNoAxeViolations } from "@/test/axe";

describe("ScreenState", () => {
  it("error sem action explícita ainda mostra o botão Tentar de novo", () => {
    render(<ScreenState kind="error" />);
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("error com action chama o onClick", () => {
    const onClick = vi.fn();
    render(<ScreenState kind="error" action={{ label: "Recarregar lista", onClick }} />);
    fireEvent.click(screen.getByRole("button", { name: "Recarregar lista" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("action com to vira link", () => {
    render(
      <MemoryRouter>
        <ScreenState kind="error" title="Este link não vale mais" action={{ label: "Pedir um novo link", to: "/auth/forgot" }} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Pedir um novo link" })).toHaveAttribute("href", "/auth/forgot");
    expect(screen.getByRole("heading", { name: "Este link não vale mais" })).toBeInTheDocument();
  });

  it("loading mostra esqueleto e, antes de 3 s, não fala em demora", () => {
    const { container } = render(<ScreenState kind="loading" elapsedMs={1000} />);
    // FIX1: o aviso fica numa região viva que NÃO está ocupada (aria-busy fixo seguraria o anúncio);
    // ocupada é só a área do conteúdo (o esqueleto).
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).not.toHaveAttribute("aria-busy", "true");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(status).toHaveTextContent("Carregando…");
    expect(screen.queryByText(/Ainda carregando/)).not.toBeInTheDocument();
  });

  it("loading com elapsedMs 3500 mostra Ainda carregando com os segundos", () => {
    render(<ScreenState kind="loading" elapsedMs={3500} />);
    expect(screen.getByText(/Ainda carregando…/)).toBeInTheDocument();
    expect(screen.getByText("(3 s)")).toBeInTheDocument();
  });

  it("FIX1: o Ainda carregando é anunciado na região viva, sem o contador de segundos (que mudaria todo segundo)", () => {
    render(<ScreenState kind="loading" elapsedMs={3500} />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).not.toHaveAttribute("aria-busy", "true");
    expect(status).toHaveTextContent(/Ainda carregando/);
    expect(screen.getByText("(3 s)")).toHaveAttribute("aria-hidden", "true");
  });

  it("loading sem elapsedMs conta o tempo sozinho", () => {
    vi.useFakeTimers();
    try {
      render(<ScreenState kind="loading" />);
      expect(screen.queryByText(/Ainda carregando/)).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(4100);
      });
      expect(screen.getByText("(4 s)")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forbidden orienta a pedir acesso", () => {
    render(<ScreenState kind="forbidden" />);
    expect(screen.getByText("Peça acesso a quem administra a empresa")).toBeInTheDocument();
  });

  it("offline, empty e stale têm texto próprio", () => {
    const { rerender } = render(<ScreenState kind="offline" />);
    expect(screen.getByText("Você está sem internet")).toBeInTheDocument();
    rerender(<ScreenState kind="empty" />);
    expect(screen.getByText("Nada por aqui ainda")).toBeInTheDocument();
    rerender(<ScreenState kind="stale" />);
    expect(screen.getByText("Estes dados podem estar desatualizados")).toBeInTheDocument();
  });

  it("ready não renderiza nada", () => {
    const { container } = render(<ScreenState kind="ready" />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each(["loading", "empty", "error", "forbidden", "stale", "offline"] as const)(
    "%s não tem violação de acessibilidade (wcag2a/wcag2aa)",
    async (kind) => {
      const { container } = render(
        <MemoryRouter>
          <main>
            <ScreenState kind={kind} elapsedMs={5000} />
          </main>
        </MemoryRouter>,
      );
      await expectNoAxeViolations(container);
    },
  );
});
