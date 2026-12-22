import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { installFake, newFake, renderOs, type OsApiMock } from "@/features/service-orders/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ChecklistModelosPage } from "./ChecklistModelosPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: title }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;

describe("ChecklistModelosPage — /dashboard/ordens-de-servico/modelos-de-checklist (FIX-O11C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewport(1280);
    mocks.access.options = {};
    installFake(mockedApi, newFake());
  });

  it("tem o único h1, o título da aba, o caminho de volta e a lista dos modelos", async () => {
    const view = renderOs(<ChecklistModelosPage />, "/dashboard/ordens-de-servico/modelos-de-checklist");
    expect(screen.getByRole("heading", { level: 1, name: "Modelos de checklist" })).toBeInTheDocument();
    expect(title).toHaveBeenCalledWith("Modelos de checklist");
    expect(screen.getByRole("link", { name: "Voltar às ordens de serviço" })).toHaveAttribute("href", "/dashboard/ordens-de-servico");
    expect(await screen.findByRole("listitem", { name: "Entrada do equipamento" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await expectNoAxeViolations(view.container);
  });

  it("sem acesso às ordens de serviço, mostra a tela de acesso negado e não busca nada", async () => {
    mocks.access.options = { deny: ["service_orders"] };
    renderOs(<ChecklistModelosPage />, "/dashboard/ordens-de-servico/modelos-de-checklist");
    expect(await screen.findByText(/não inclui esta tela/u)).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });
});
