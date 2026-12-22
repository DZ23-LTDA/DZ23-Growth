import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, installPosFake, newPosFake, renderPos } from "@/features/pos/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { PosSettingsPage } from "./PosSettingsPage";

/**
 * P-D7-c — Configurações › Caixa: a página monta o cabeçalho e o formulário atrás do acesso ao caixa (`pos.view`). A rota e a
 * entrada no menu de Configurações (`pos.approve` para gravar) ficam com a junção.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/usePageTitle", () => title);
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);

describe("Configurações › Caixa (P-D7-c)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, newPosFake());
    mocks.access.options = {};
    setViewport(390);
  });

  it("título, o formulário do caixa e 390 px sem rolagem horizontal", async () => {
    const { container } = renderPos(<PosSettingsPage />, "/dashboard/configuracoes/caixa");
    expect(screen.getByRole("heading", { level: 1, name: "Configurações do caixa" })).toBeInTheDocument();
    expect(title.usePageTitle).toHaveBeenCalledWith("Configurações › Caixa");
    expect(await screen.findByRole("form", { name: "Configurações do caixa" })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/min-w-\[(?:[5-9]\d\d|\d{4,})px\]/u);
    await expectNoAxeViolations(container);
  });

  it("sem acesso ao caixa: estado sem permissão e nada é lido do servidor", async () => {
    mocks.access.options = { deny: ["pos"] };
    renderPos(<PosSettingsPage />, "/dashboard/configuracoes/caixa");
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalledWith("/api/pos/v2/settings", expect.anything());
  });
});
