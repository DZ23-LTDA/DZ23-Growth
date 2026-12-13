import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { FISCAL_STATUSES } from "./api";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "./FiscalStatusBadge";
import { STATUS_PRESENTATION } from "./status-presentation";

describe("FiscalStatusBadge e selos (F4-I1)", () => {
  it("todo estado canônico tem texto próprio (nunca só cor) e nenhum repete o rótulo de outro", () => {
    const labels = FISCAL_STATUSES.map((status) => STATUS_PRESENTATION[status].label);
    expect(new Set(labels).size).toBe(FISCAL_STATUSES.length);
    for (const status of FISCAL_STATUSES) {
      const { unmount } = render(<FiscalStatusBadge status={status} />);
      expect(screen.getByText(STATUS_PRESENTATION[status].label)).toBeInTheDocument();
      unmount();
    }
  });

  it("os rótulos do plano", () => {
    expect(STATUS_PRESENTATION.autorizada.label).toBe("Autorizada");
    expect(STATUS_PRESENTATION.processando.label).toBe("Processando…");
    expect(STATUS_PRESENTATION.rejeitada.label).toBe("Rejeitada — veja o motivo");
    expect(STATUS_PRESENTATION.cancelada.label).toBe("Cancelada");
    expect(STATUS_PRESENTATION.situacao_incerta.label).toBe("Situação incerta — consultando");
    expect(STATUS_PRESENTATION.em_contingencia.label).toBe("Em contingência");
    expect(STATUS_PRESENTATION.cancelamento_pendente.label).toBe("Cancelamento em andamento");
  });

  it("só o que ainda espera resposta do emissor gira", () => {
    const { container, rerender } = render(<FiscalStatusBadge status="processando" />);
    expect(container.querySelector("svg")).toHaveClass("animate-spin");
    rerender(<FiscalStatusBadge status="autorizada" />);
    expect(container.querySelector("svg")).not.toHaveClass("animate-spin");
  });

  it("selo fixo de simulação e de homologação; produção sem selo", () => {
    const { rerender } = render(<FiscalEnvironmentSeal environment="simulacao" />);
    expect(screen.getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
    rerender(<FiscalEnvironmentSeal environment="homologacao" />);
    expect(screen.getByText("Homologação — sem valor fiscal")).toBeInTheDocument();
    rerender(<FiscalEnvironmentSeal environment="producao" />);
    expect(screen.queryByText(/sem valor fiscal/u)).toBeNull();
  });

  it("F4-J1: no tema claro o texto de 'Autorizada' e do selo de simulação usa a cor do texto, não a de destaque (verde e âmbar sobre o fundo tingido davam contraste abaixo de 4,5:1 no e2e:a11y); a cor fica no ícone e na borda", () => {
    const { container, rerender } = render(<FiscalStatusBadge status="autorizada" />);
    const badge = container.firstElementChild!;
    expect(badge).toHaveClass("text-foreground");
    expect(badge).not.toHaveClass("text-success");
    expect(badge.querySelector("svg")).toHaveClass("text-success");
    rerender(<FiscalStatusBadge status="situacao_incerta" />);
    expect(container.firstElementChild).toHaveClass("text-foreground");
    expect(container.firstElementChild).not.toHaveClass("text-warning");
    rerender(<FiscalEnvironmentSeal environment="simulacao" />);
    expect(container.firstElementChild).toHaveClass("text-foreground", "border-warning/40");
    expect(container.firstElementChild).not.toHaveClass("text-warning");
  });

  it("sem violações de acessibilidade", async () => {
    const { container } = render(<div>{FISCAL_STATUSES.map((status) => <FiscalStatusBadge key={status} status={status} />)}<FiscalEnvironmentSeal environment="simulacao" /></div>);
    await expectNoAxeViolations(container);
  });
});
