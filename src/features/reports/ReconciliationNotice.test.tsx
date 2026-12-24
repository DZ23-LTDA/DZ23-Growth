import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { ReconciliationNotice } from "./ReconciliationNotice";

const BATE = { label: "Faturamento × vendas confirmadas", reportCents: 62000, sourceCents: 62000, differenceCents: 0, source: "sales_orders + pos_sales" };
const NAO_BATE = { label: "Resultado × razão", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "fin_ledger_entries" };

describe("ReconciliationNotice — conferência do relatório com a fonte", () => {
  it("diferença de -100 centavos mostra o alerta em destaque com '-R$ 1,00'", () => {
    render(<ReconciliationNotice lines={[NAO_BATE]} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Resultado × razão");
    expect(alert).toHaveTextContent("-R$ 1,00");
    expect(alert).toHaveTextContent("R$ 619,00");
    expect(alert).toHaveTextContent("R$ 620,00");
  });

  it("diferença zero: sem alerta, só a confirmação de que bate", () => {
    render(<ReconciliationNotice lines={[BATE]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/confere com a fonte/iu)).toBeInTheDocument();
  });

  it("F6-FECHO-REQ: contagem sai como número e percentual como percentual, nunca como dinheiro", () => {
    render(<ReconciliationNotice lines={[
      { label: "Total de tarefas", reportCents: 1200, sourceCents: 1203, differenceCents: -3, source: "workspace_records", unit: "quantidade" },
      { label: "Conversão", reportCents: 6667, sourceCents: 5000, differenceCents: 1667, source: "crm_opportunities", unit: "pontos_base" },
      { label: "Recebido", reportCents: 100, sourceCents: 0, differenceCents: 100, source: "fin_settlements", unit: "centavos" },
    ]} />);
    const [tasks, conversion, received] = within(screen.getByRole("alert")).getAllByRole("listitem");
    expect(tasks).toHaveTextContent("Relatório 1.200 · fonte 1.203 · diferença -3");
    expect(tasks).not.toHaveTextContent("R$");
    expect(conversion).toHaveTextContent("Relatório 66,67 % · fonte 50,00 % · diferença 16,67 %");
    expect(received).toHaveTextContent("diferença R$ 1,00");
  });

  it("várias linhas: o alerta fala só das que não batem", () => {
    render(<ReconciliationNotice lines={[BATE, NAO_BATE]} />);
    const alert = screen.getByRole("alert");
    expect(within(alert).queryByText("Faturamento × vendas confirmadas")).toBeNull();
    expect(within(alert).getByText("Resultado × razão")).toBeInTheDocument();
  });

  it("sem linhas de conferência não desenha nada", () => {
    const { container } = render(<ReconciliationNotice lines={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("sem violação de acessibilidade", async () => {
    const { container } = render(<ReconciliationNotice lines={[BATE, NAO_BATE]} />);
    await expectNoAxeViolations(container);
  });
});
