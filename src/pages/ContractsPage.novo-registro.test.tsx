import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ContractsPage } from "./ContractsPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// F1-B7: a lista (a mesma consulta do useEntityCrud) decide o estado da tela.
vi.mock("@/services/hooks", () => ({ useContractsHooks: { useList: () => ({ data: [{ id: "k1" }], isSuccess: true }) }, useFinanceHooks: { useCreate: () => ({ mutate: vi.fn() }) } }));
vi.mock("@/services/hooks/useEntityCrud", () => ({
  useEntityCrud: () => ({
    items: [{ id: "k1", title: "Manutenção anual", clientName: "Padaria Sol", value: 100, startDate: "2026-01-01", endDate: "2026-12-31", status: "Assinado" }],
    isLoading: false, create: vi.fn(), update: vi.fn(), remove: vi.fn(),
  }),
}));
vi.mock("@/components/common/EntityFormDialog", () => ({
  EntityFormDialog: (props: { open: boolean; title: string }) => (props.open ? <div role="dialog" aria-label={props.title} /> : null),
}));
vi.mock("@/components/contracts/ContractDetailsDrawer", () => ({
  ContractDetailsDrawer: (props: { contract: { title: string } | null }) =>
    props.contract ? <div role="dialog" aria-label={`Detalhes ${props.contract.title}`} /> : null,
}));

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><ContractsPage /></MemoryRouter>);

describe("Contratos abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  it("?novo=1 abre o formulário de novo contrato", () => {
    renderAt("/dashboard/contratos?novo=1");
    expect(screen.getByRole("dialog", { name: "Novo contrato" })).toBeInTheDocument();
  });

  it("?registro=<id> abre os detalhes do contrato", () => {
    renderAt("/dashboard/contratos?registro=k1");
    expect(screen.getByRole("dialog", { name: "Detalhes Manutenção anual" })).toBeInTheDocument();
  });
});
