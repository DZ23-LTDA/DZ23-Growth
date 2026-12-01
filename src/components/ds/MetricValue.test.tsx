import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MetricValue } from "@/components/ds/MetricValue";
import { expectNoAxeViolations } from "@/test/axe";

function renderMetric(ui: React.ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe("MetricValue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ok: mostra o valor formatado em reais com a fonte no title", async () => {
    const { container } = renderMetric(
      <MetricValue status="ok" value={1234.5} format="brl" source="Contas a receber" />,
    );
    expect(screen.getByText(/R\$\s1\.234,50/)).toBeInTheDocument();
    expect(container.querySelector('[title="Fonte: Contas a receber"]')).not.toBeNull();
    await expectNoAxeViolations(container);
  });

  it("zero: mostra R$ 0,00 e 'Nenhum lançamento no período' (zero real, não erro)", async () => {
    const { container } = renderMetric(
      <MetricValue status="zero" format="brl" source="Caixa" />,
    );
    expect(screen.getByText(/R\$\s0,00/)).toBeInTheDocument();
    expect(screen.getByText("Nenhum lançamento no período")).toBeInTheDocument();
    expect(screen.queryByText("—")).toBeNull();
    expect(container.querySelector('[title="Fonte: Caixa"]')).not.toBeNull();
    await expectNoAxeViolations(container);
  });

  it("indisponivel: mostra —, 'Não foi possível carregar' e 'Tentar de novo' que chama a ação", async () => {
    const tentar = vi.fn();
    const { container } = renderMetric(
      <MetricValue
        status="indisponivel"
        format="brl"
        source="Caixa"
        action={{ label: "Tentar de novo", onClick: tentar }}
      />,
    );
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getByText("Não foi possível carregar")).toBeInTheDocument();
    expect(screen.queryByText(/R\$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(tentar).toHaveBeenCalledTimes(1);
    await expectNoAxeViolations(container);
  });

  it("indisponivel sem ação explícita ainda oferece 'Tentar de novo'", () => {
    renderMetric(<MetricValue status="indisponivel" format="int" source="Estoque" />);
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("nao_configurado: mostra a ação de configurar como link", async () => {
    const { container } = renderMetric(
      <MetricValue
        status="nao_configurado"
        format="brl"
        source="Conta bancária"
        action={{ label: "Cadastrar conta bancária", to: "/financeiro/contas" }}
      />,
    );
    expect(screen.getByText("Ainda não configurado")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Cadastrar conta bancária" });
    expect(link).toHaveAttribute("href", "/financeiro/contas");
    expect(screen.queryByText(/R\$/)).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("desatualizado: mostra o valor e 'Atualizado há N min'", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    const { container } = renderMetric(
      <MetricValue
        status="desatualizado"
        value={12}
        format="int"
        source="Vendas"
        updatedAt="2026-12-01T11:48:00Z"
      />,
    );
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("Atualizado há 12 min")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("os cinco estados têm textos diferentes entre si", () => {
    const estados = ["ok", "zero", "indisponivel", "nao_configurado", "desatualizado"] as const;
    const textos = estados.map((status) => {
      const { container, unmount } = renderMetric(
        <MetricValue
          status={status}
          value={5}
          format="pct"
          source="Teste"
          updatedAt={new Date(Date.now() - 5 * 60_000).toISOString()}
        />,
      );
      const texto = container.textContent ?? "";
      unmount();
      return texto;
    });
    expect(new Set(textos).size).toBe(5);
  });

  it.each(["ok", "desatualizado"] as const)("FIX1: %s sem valor nunca mostra 0; mostra indisponível", (status) => {
    renderMetric(<MetricValue status={status} format="brl" source="Caixa" updatedAt="2026-12-01T11:00:00Z" />);
    expect(screen.queryByText(/R\$\s0,00/)).toBeNull();
    expect(screen.queryByText(/0/)).toBeNull();
    expect(screen.getByText("Valor indisponível")).toBeInTheDocument();
    expect(screen.getByText("Não foi possível carregar")).toBeInTheDocument();
  });

  it("FIX1: valor que não é número (NaN) também não vira 0", () => {
    renderMetric(<MetricValue status="ok" value={Number.NaN} format="int" source="Estoque" />);
    expect(screen.queryByText(/0/)).toBeNull();
    expect(screen.getByText("Valor indisponível")).toBeInTheDocument();
  });
});

