import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { ImportDataPage } from "./ImportDataPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function batch(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    target: "produtos",
    source: "bling",
    status: "previa",
    fileName: "produtos-bling.xlsx",
    fileSha256: "f".repeat(64),
    counts: { total: 2, valid: 2, invalid: 0, duplicates: 0 },
    createdCount: 0,
    updatedCount: 0,
    columnMap: [{ column: 0, header: "Código", field: "sku" }, { column: 1, header: "Descrição", field: "name" }],
    duplicateMode: null,
    commitResult: null,
    undoResult: null,
    createdBy: "u1",
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

const state = vi.hoisted(() => ({ batch: null as unknown }));

describe("ImportDataPage — Configurações › Importar dados (F2-G7)", () => {
  beforeEach(() => {
    accessState.options = {};
    state.batch = batch();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === `/api/imports/${ID}`) return ok(state.batch);
        if (path === `/api/imports/${ID}/rows`) return ok({ items: [], total: 0, page: 1, pageSize: 50 });
        throw new Error(`GET inesperado ${path}`);
      },
    });
    setViewport(1280);
  });

  it("sem data_imports: sem permissão, sem chamar o servidor", async () => {
    accessState.options = { deny: ["data_imports"] };
    renderWithProviders(<ImportDataPage />);
    expect(await screen.findByText("Sem permissão para importar dados")).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("título, explicação e o destino vindo do endereço (?destino=fornecedores)", async () => {
    const { container } = renderWithProviders(<ImportDataPage />, { url: "/dashboard/configuracoes/importar-dados?destino=fornecedores" });
    expect(screen.getByRole("heading", { level: 1, name: "Importar dados" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Fornecedores/ })).toBeChecked();
    await expectNoAxeViolations(container);
  });

  it("?lote=<id> retoma a importação em prévia pelo GET /api/imports/:id", async () => {
    renderWithProviders(<ImportDataPage />, { url: `/dashboard/configuracoes/importar-dados?lote=${ID}` });
    expect(await screen.findByRole("heading", { name: /Conferir/ })).toBeInTheDocument();
    expect(mockedApi.get).toHaveBeenCalledWith(`/api/imports/${ID}`, expect.anything());
    expect(screen.getByText(/Formato reconhecido: Bling/)).toBeInTheDocument();
    expect(screen.getByText(/produtos-bling\.xlsx/)).toBeInTheDocument();
  });

  it("?lote=<id> de lote já gravado abre o resultado", async () => {
    state.batch = batch({ status: "concluida", createdCount: 2, commitResult: { status: "concluida", created: 2, updated: 0, skipped: 0, failed: 0, duplicateMode: "pular" } });
    renderWithProviders(<ImportDataPage />, { url: `/dashboard/configuracoes/importar-dados?lote=${ID}` });
    expect(await screen.findByRole("heading", { name: /Resultado/ })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Resultado da importação" })).toHaveTextContent("2criados");
  });

  it("?lote=<id> que não existe nesta empresa: aviso e recomeço", async () => {
    routeApi(mockedApi, {
      get: () => {
        throw Object.assign(new Error("Importação não encontrada nesta empresa."), {});
      },
    });
    renderWithProviders(<ImportDataPage />, { url: `/dashboard/configuracoes/importar-dados?lote=${ID}` });
    expect(await screen.findByText("Não foi possível abrir esta importação")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Começar outra importação" })).toBeInTheDocument();
  });
});
