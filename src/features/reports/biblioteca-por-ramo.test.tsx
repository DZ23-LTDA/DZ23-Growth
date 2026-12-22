import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "./test-utils";

/*
 * DEC-63 (menu enxuto por ramo) vale também dentro de Relatórios: a biblioteca mostra só o que o SERVIDOR lista (módulo ligado
 * na empresa + acesso da fonte). A tela não decide por ramo: ela repete a lista. Aqui, a lista que o servidor devolve para
 * cada ramo (módulos desligados somem da lista, como em `reports-library.ts`) e o que a tela mostra.
 */
const listReportLibrary = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), listReportLibrary }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({}) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: [] }) };
});

import { ReportLibrary } from "./ReportLibrary";

const FINANCE = { key: "dre_gerencial", title: "DRE gerencial", module: "finance" };
const FLUXO = { key: "fluxo_caixa", title: "Fluxo de caixa", module: "finance" };
const VENDAS = { key: "vendas", title: "Vendas por canal", module: "crm" };
const COMPRAS = { key: "compras", title: "Compras", module: "purchases" };
const ESTOQUE = { key: "estoque", title: "Posição de estoque", module: "inventory" };
const CMV = { key: "cmv", title: "CMV — custo das mercadorias vendidas", module: "inventory" };
const CONTRATOS = { key: "contratos", title: "Contratos recorrentes", module: "contracts" };

const RAMOS = [
  { ramo: "serviços (sem módulo de estoque)", lista: [FINANCE, FLUXO, VENDAS, CONTRATOS], presentes: ["DRE gerencial", "Vendas por canal", "Contratos recorrentes"], ausentes: ["Posição de estoque", "CMV — custo das mercadorias vendidas", "Compras"] },
  { ramo: "comércio", lista: [FINANCE, FLUXO, VENDAS, COMPRAS, ESTOQUE, CMV], presentes: ["Posição de estoque", "Compras", "CMV — custo das mercadorias vendidas"], ausentes: ["Contratos recorrentes"] },
  { ramo: "ainda não definido, só finanças", lista: [FINANCE, FLUXO], presentes: ["DRE gerencial", "Fluxo de caixa"], ausentes: ["Vendas por canal", "Compras", "Posição de estoque", "CMV — custo das mercadorias vendidas", "Contratos recorrentes"] },
] as const;

beforeEach(() => listReportLibrary.mockReset());

describe("Biblioteca de relatórios por ramo (DEC-63)", () => {
  it.each(RAMOS)("$ramo: mostra só o que o servidor listou", async ({ lista, presentes, ausentes }) => {
    listReportLibrary.mockResolvedValue([...lista]);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText(presentes[0]!);
    for (const title of presentes) expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    // Tudo o que o servidor listou aparece (não só os exemplos).
    for (const { title } of lista) expect(screen.getAllByText(title).length, title).toBeGreaterThan(0);
    for (const title of ausentes) expect(screen.queryByText(title)).toBeNull();
  });

  it("a biblioteca não cria item de menu nem rota nova: a aba é a mesma página de Relatórios", async () => {
    listReportLibrary.mockResolvedValue([FINANCE]);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText("DRE gerencial");
    expect(screen.queryByRole("navigation")).toBeNull();
  });
});
