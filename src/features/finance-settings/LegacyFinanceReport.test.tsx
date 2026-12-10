import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { LegacyFinanceReport } from "./LegacyFinanceReport";
import { apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn(async () => ({ businessTimezone: "America/Sao_Paulo" })) } }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

const ID = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("O que não veio do financeiro antigo (F3-I7)", () => {
  it("lista cada item com o motivo e o que fazer", async () => {
    server.legacy = {
      notMigratedCount: 4,
      generatedAt: "2026-12-02T12:00:00.000Z",
      items: [
        { resource: "finance", id: ID(1), reason: "Título sem vencimento: lance de novo no Financeiro com a data de vencimento.", label: "Aluguel da loja — Padaria Sol" },
        { resource: "finance", id: ID(2), reason: "valor_ausente", label: null },
        { resource: "finance-categories", id: ID(3), reason: "Categoria sem nome: não foi copiada.", label: null },
        { resource: "contacts", id: ID(4), reason: "cliente_ausente", label: "Cliente antigo" },
      ],
    };
    renderSettings(<LegacyFinanceReport />);
    expect(await screen.findByText("3 registros do financeiro antigo não vieram.")).toBeInTheDocument();
    const titulos = screen.getByRole("region", { name: "Título (conta a receber ou a pagar)" });
    expect(within(titulos).getByText("Aluguel da loja — Padaria Sol")).toBeInTheDocument();
    expect(within(titulos).getByText(/Título sem vencimento: lance de novo/u)).toBeInTheDocument();
    expect(within(titulos).getAllByText(/Lance o título de novo, com o valor e o vencimento certos\./u)).toHaveLength(2);
    expect(within(titulos).getAllByRole("link", { name: "Ir para o Financeiro" })[0]).toHaveAttribute("href", "/dashboard/financeiro");
    expect(within(titulos).getByText("Não tinha valor.")).toBeInTheDocument();
    expect(within(titulos).getByText(/Registro bbbbbbbb/u)).toBeInTheDocument();
    const cats = screen.getByRole("region", { name: "Categoria" });
    expect(within(cats).getByRole("link", { name: "Ver categorias" })).toHaveAttribute("href", "/dashboard/configuracoes/financeiro?aba=categorias");
    // Itens de outras áreas não entram na lista do financeiro, só um aviso.
    expect(screen.queryByText("Cliente antigo")).toBeNull();
    expect(screen.getByText(/1 registro de outras áreas/u)).toBeInTheDocument();
    expect(screen.getByText(/Relatório de 02\/12\/2026/u)).toBeInTheDocument();
  });

  it("F3-J2: título que veio com aviso (\"Migrado, confira\") não conta como \"não veio\" nem manda lançar de novo", async () => {
    server.legacy = {
      notMigratedCount: 2,
      generatedAt: "2026-12-09T12:00:00.000Z",
      items: [
        { resource: "finance", id: ID(6), reason: "Título com valor zero: não foi copiado.", label: "Valor zero legado", code: "valor_zero" },
        { resource: "finance", id: ID(7), reason: "Migrado, confira: título sem categoria; ficou em Importadas › Sem categoria.", label: "Consultoria antiga legado", code: "aviso" },
      ],
    };
    renderSettings(<LegacyFinanceReport />);
    expect(await screen.findByText("1 registro do financeiro antigo não veio.")).toBeInTheDocument();
    const missing = screen.getByRole("region", { name: "Título (conta a receber ou a pagar)" });
    expect(within(missing).getByText("Valor zero legado")).toBeInTheDocument();
    expect(within(missing).queryByText("Consultoria antiga legado")).toBeNull();
    const came = screen.getByRole("region", { name: "Vieram, mas confira" });
    expect(within(came).getByText("Consultoria antiga legado")).toBeInTheDocument();
    expect(within(came).queryByText(/Lance o título de novo/u)).toBeNull();
    expect(within(came).getByRole("link", { name: "Conferir no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro");
  });

  it("sem pendências: diz que nada ficou para trás", async () => {
    renderSettings(<LegacyFinanceReport />);
    expect(await screen.findByText(/Nada ficou para trás/u)).toBeInTheDocument();
  });

  it("só quem administra a empresa (settings.edit) vê; os outros não disparam a consulta", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["settings", "edit"]] });
    renderSettings(<LegacyFinanceReport />);
    expect(screen.getByText(/Só quem administra a empresa vê este relatório/u)).toBeInTheDocument();
    expect(server.calls.some((c) => c.path === "/api/legacy-migration-report")).toBe(false);
  });

  it("erro do servidor tem 'Tentar de novo'", async () => {
    server.overrides.set("GET /api/legacy-migration-report", () => { throw apiError(500, "X", "O servidor falhou."); });
    renderSettings(<LegacyFinanceReport />);
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("axe: sem violações", async () => {
    server.legacy = { notMigratedCount: 1, generatedAt: null, items: [{ resource: "finance-cost-centers", id: ID(5), reason: "id_em_uso", label: "Matriz" }] };
    const { container } = renderSettings(<LegacyFinanceReport />);
    await screen.findByText("Matriz");
    await expectNoAxeViolations(container);
  });
});
