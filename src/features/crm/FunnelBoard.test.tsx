import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";

import { FunnelBoard, type FunnelBoardProps } from "./FunnelBoard";
import { CESTA, PIPELINE, STAGES, UNIFORMES } from "./test-fixtures";

function props(overrides: Partial<FunnelBoardProps> = {}): FunnelBoardProps {
  return {
    pipeline: PIPELINE,
    opportunities: [CESTA, UNIFORMES],
    partyName: (id) => (id === "c-mercado" ? "Mercado Bom Preço" : undefined),
    salespersonName: (id) => (id === "v-ana" ? "Ana Souza" : undefined),
    canMove: () => true,
    onMove: vi.fn(),
    onOpen: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => setViewport(1280));
afterEach(() => restoreViewport());

describe("FunnelBoard (F2-G10)", () => {
  it("mostra uma coluna por etapa com quantidade, soma do valor e probabilidade", async () => {
    const { container } = render(<FunnelBoard {...props()} />);
    const novo = screen.getByRole("region", { name: "Novo lead" });
    expect(within(novo).getByText("2 oportunidades")).toBeInTheDocument();
    expect(within(novo).getByText("R$ 2.320,50")).toBeInTheDocument();
    expect(within(novo).getByText("Chance 10 % · ponderado R$ 232,05")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Perdido" })).getByText("Nenhuma oportunidade")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("cartão mostra cliente, valor, vendedor e data prevista", () => {
    render(<FunnelBoard {...props()} />);
    const cartao = screen.getByRole("article", { name: "Cestas de Natal" });
    expect(within(cartao).getByText("Mercado Bom Preço")).toBeInTheDocument();
    expect(within(cartao).getByText("R$ 1.500,00")).toBeInTheDocument();
    expect(within(cartao).getByText("Ana Souza")).toBeInTheDocument();
    expect(within(cartao).getByText("Previsão 20/12/2026")).toBeInTheDocument();
    const semCadastro = screen.getByRole("article", { name: "Uniformes 2027" });
    expect(within(semCadastro).getByText("Joana (sem cadastro)")).toBeInTheDocument();
    expect(within(semCadastro).getByText("Sem vendedor")).toBeInTheDocument();
  });

  it("move pelo teclado: espaço pega, seta para a direita escolhe a etapa, espaço solta", async () => {
    const onMove = vi.fn();
    const user = userEvent.setup();
    render(<FunnelBoard {...props({ onMove })} />);
    screen.getByRole("button", { name: "Mover Cestas de Natal" }).focus();
    await user.keyboard(" ");
    await user.keyboard("{ArrowRight}");
    await user.keyboard("{ArrowRight}");
    await user.keyboard(" ");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(CESTA, STAGES.proposta, 0);
  });

  it("Esc cancela a movimentação pelo teclado", async () => {
    const onMove = vi.fn();
    const user = userEvent.setup();
    render(<FunnelBoard {...props({ onMove })} />);
    screen.getByRole("button", { name: "Mover Cestas de Natal" }).focus();
    await user.keyboard(" ");
    await user.keyboard("{ArrowRight}");
    await user.keyboard("{Escape}");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("soltar na mesma etapa não chama a API", async () => {
    const onMove = vi.fn();
    const user = userEvent.setup();
    render(<FunnelBoard {...props({ onMove })} />);
    screen.getByRole("button", { name: "Mover Cestas de Natal" }).focus();
    await user.keyboard(" ");
    await user.keyboard(" ");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("cartão que a pessoa não pode mexer não tem alça de arrastar", () => {
    render(<FunnelBoard {...props({ canMove: (item) => item.id !== CESTA.id })} />);
    expect(screen.queryByRole("button", { name: "Mover Cestas de Natal" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mover Uniformes 2027" })).toBeInTheDocument();
  });

  it("clicar no título abre a oportunidade", async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(<FunnelBoard {...props({ onOpen })} />);
    await user.click(screen.getByRole("button", { name: "Abrir Cestas de Natal" }));
    expect(onOpen).toHaveBeenCalledWith(CESTA);
  });

  it("390 px: as colunas viram uma lista por etapa com seletor", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const { container } = render(<FunnelBoard {...props({ opportunities: [CESTA, { ...UNIFORMES, stageId: STAGES.proposta.id, position: 0 }] })} />);
    const seletor = screen.getByLabelText("Etapa");
    expect(screen.queryByRole("region", { name: "Proposta" })).not.toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Cestas de Natal" })).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Uniformes 2027" })).not.toBeInTheDocument();
    await user.selectOptions(seletor, STAGES.proposta.id);
    expect(screen.getByRole("article", { name: "Uniformes 2027" })).toBeInTheDocument();
    expect(screen.getByText("Proposta: 1 oportunidade · R$ 820,50")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
