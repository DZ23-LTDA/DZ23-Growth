import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { ComparisonBadge } from "./ComparisonBadge";

describe("ComparisonBadge — variação que o servidor calculou", () => {
  it("5500 pontos-base aparece como '+55,00 %' e diz que subiu", () => {
    render(<ComparisonBadge percentBp={5500} />);
    const badge = screen.getByTestId("comparison-badge");
    expect(badge).toHaveTextContent("+55,00 %");
    expect(badge).toHaveAccessibleName(/subiu/iu);
  });

  it("variação negativa mantém o sinal e diz que caiu", () => {
    render(<ComparisonBadge percentBp={-1250} />);
    expect(screen.getByTestId("comparison-badge")).toHaveTextContent("-12,50 %");
    expect(screen.getByTestId("comparison-badge")).toHaveAccessibleName(/caiu/iu);
  });

  it("null = 'sem base' (o período anterior era zero), nunca 0 %", () => {
    render(<ComparisonBadge percentBp={null} />);
    const badge = screen.getByTestId("comparison-badge");
    expect(badge).toHaveTextContent("sem base");
    expect(badge).not.toHaveTextContent("0,00 %");
  });

  it("zero ponto-base = '0,00 %' (igual ao período anterior)", () => {
    render(<ComparisonBadge percentBp={0} />);
    expect(screen.getByTestId("comparison-badge")).toHaveTextContent("0,00 %");
  });

  it("mostra a diferença em texto quando a tela a recebe formatada", () => {
    render(<ComparisonBadge percentBp={5500} deltaText="+R$ 220,00" />);
    expect(screen.getByTestId("comparison-badge")).toHaveTextContent("+R$ 220,00");
  });

  it("sem violação de acessibilidade", async () => {
    const { container } = render(<ul><li><ComparisonBadge percentBp={5500} /></li><li><ComparisonBadge percentBp={null} /></li></ul>);
    await expectNoAxeViolations(container);
  });
});
