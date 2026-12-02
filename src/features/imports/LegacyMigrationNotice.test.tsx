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
});
