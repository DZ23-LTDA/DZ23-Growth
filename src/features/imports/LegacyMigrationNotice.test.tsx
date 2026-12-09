import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, renderWithProviders } from "@/test/parties";

import { LegacyMigrationNotice } from "./LegacyMigrationNotice";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("F2-FIX16 — aviso do que não veio do sistema anterior (Importação)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessState.options = {};
  });

  it("com registros não trazidos: mostra a contagem e a lista com tipo, nome e motivo em português", async () => {
    mockedApi.get.mockResolvedValue({ success: true, data: {
      notMigratedCount: 3,
      items: [
        { resource: "contacts", id: A, reason: "erro_banco", label: "Cliente Antigo Ltda" },
        { resource: "pos-quotes", id: B, reason: "cliente_nao_migrado", label: null },
      ],
      generatedAt: "2026-12-02T10:00:00.000Z",
    } });
    const { container } = renderWithProviders(<LegacyMigrationNotice />);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("3 registros do sistema anterior não foram trazidos na migração.");
    expect(mockedApi.get).toHaveBeenCalledWith("/api/legacy-migration-report", expect.objectContaining({ skipGlobalErrorHandler: true }));
    await userEvent.click(screen.getByText("Ver a lista"));
    expect(screen.getByText(/Cliente Antigo Ltda/u)).toHaveTextContent("Cliente ou fornecedor: Cliente Antigo Ltda — erro ao gravar no sistema novo");
    expect(screen.getByText(/código 22222222/u)).toHaveTextContent("Orçamento: código 22222222 — o cliente dele não foi trazido");
    expect(screen.getByText("E mais 1 que não cabem aqui.")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("nada pendente, sem permissão de administrar ou com erro: não mostra nada", async () => {
    mockedApi.get.mockResolvedValueOnce({ success: true, data: { notMigratedCount: 0, items: [], generatedAt: null } });
    const empty = renderWithProviders(<LegacyMigrationNotice />);
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    empty.unmount();

    accessState.options = { denyActions: [["settings", "edit"]] };
    const denied = renderWithProviders(<LegacyMigrationNotice />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(mockedApi.get).toHaveBeenCalledTimes(1);
    denied.unmount();

    accessState.options = {};
    mockedApi.get.mockRejectedValueOnce(new Error("rede fora"));
    renderWithProviders(<LegacyMigrationNotice />);
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
  it("F3-FIX15: conta só o que não veio; os avisos (vieram, mas confira) ficam fora da contagem e da lista", async () => {
    const C = "33333333-3333-4333-8333-333333333333";
    mockedApi.get.mockResolvedValue({ success: true, data: {
      notMigratedCount: 7,
      missingCount: 3,
      items: [
        { resource: "finance", id: A, code: "aviso", reason: "Migrado, confira: título sem categoria.", label: "Aluguel antigo" },
        { resource: "contacts", id: B, reason: "erro_banco", label: "Cliente Antigo Ltda" },
        { resource: "finance", id: C, reason: "Migrado, confira: conta bancária não existe.", label: "Luz antiga" },
      ],
      generatedAt: "2026-12-09T10:00:00.000Z",
    } });
    renderWithProviders(<LegacyMigrationNotice />);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("3 registros do sistema anterior não foram trazidos na migração.");
    await userEvent.click(screen.getByText("Ver a lista"));
    expect(screen.getByText(/Cliente Antigo Ltda/u)).toBeInTheDocument();
    expect(screen.queryByText(/Aluguel antigo/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/Luz antiga/u)).not.toBeInTheDocument();
    expect(screen.getByText("E mais 2 que não cabem aqui.")).toBeInTheDocument();
  });

  it("F3-FIX15: sem missingCount (API antiga), desconta os avisos da lista; só avisos → não mostra nada", async () => {
    mockedApi.get.mockResolvedValueOnce({ success: true, data: {
      notMigratedCount: 2,
      items: [
        { resource: "finance", id: A, code: "aviso", reason: "Migrado, confira: x.", label: "Aluguel antigo" },
        { resource: "contacts", id: B, reason: "erro_banco", label: "Cliente Antigo Ltda" },
      ],
      generatedAt: "2026-12-09T10:00:00.000Z",
    } });
    const first = renderWithProviders(<LegacyMigrationNotice />);
    expect(await screen.findByRole("status")).toHaveTextContent("1 registro do sistema anterior não foi trazido na migração.");
    first.unmount();

    mockedApi.get.mockResolvedValueOnce({ success: true, data: {
      notMigratedCount: 1,
      missingCount: 0,
      items: [{ resource: "finance", id: A, code: "aviso", reason: "Migrado, confira: x.", label: "Aluguel antigo" }],
      generatedAt: "2026-12-09T10:00:00.000Z",
    } });
    renderWithProviders(<LegacyMigrationNotice />);
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
