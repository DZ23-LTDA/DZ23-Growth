import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { makeDoc, newFake, renderFiscal } from "../test-utils";
import { ReformaTab } from "./ReformaTab";
import { reformaRoutes, withReforma, type FakeReforma } from "./reforma-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeReforma;

const monthStart = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`; };

function renderTab(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderFiscal(<ReformaTab />);
}

describe("ReformaTab — aba Reforma Tributária (F4-I6)", () => {
  beforeEach(() => {
    server = withReforma(newFake({ documents: [makeDoc({ number: "401", factDate: monthStart() })] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("reúne o simulador, o IBS/CBS por nota e o crédito por fornecedor, cada um com o seu título", async () => {
    renderTab();
    expect(await screen.findByRole("heading", { name: "Simulador por item" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "IBS e CBS por nota emitida" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Crédito de IBS e CBS por fornecedor" })).toBeInTheDocument();
    await screen.findByRole("link", { name: "Abrir a nota 1-401" });
  });

  it("traz a ajuda sobre CBS e IBS (REQ-R27-047)", async () => {
    renderTab();
    expect(await screen.findByText("Ajuda: o que muda com CBS e IBS em 2027")).toBeInTheDocument();
  });

  it("a conferência da apuração nota a nota aparece como 'chega depois'", async () => {
    renderTab();
    const later = await screen.findByRole("region", { name: "Conferência da apuração nota a nota" });
    expect(within(later).getByText("Chega depois")).toBeInTheDocument();
    expect(later).toHaveTextContent("apuração assistida");
    expect(later.querySelector("button, a, input")).toBeNull();
  });

  it("o selo 'Simulação — sem valor fiscal' fica visível na aba", async () => {
    renderTab();
    await screen.findByRole("heading", { name: "Simulador por item" });
    expect(screen.getAllByText("Simulação — sem valor fiscal").length).toBeGreaterThan(0);
  });

  it("cada parte respeita o acesso: sem emitir, o simulador pede acesso; as notas emitidas continuam à vista", async () => {
    renderTab({ denyActions: [["fiscal", "create"]] });
    expect(await screen.findByText("Sem permissão para simular")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-401" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Crédito de IBS e CBS por fornecedor" })).toBeInTheDocument();
  });

  it("sem acesso às notas recebidas, só o crédito pede acesso", async () => {
    renderTab({ denyActions: [["fiscal_received", "view"]] });
    expect(await screen.findByText("Sem permissão para ver as notas recebidas")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-401" })).toBeInTheDocument();
    expect(await screen.findByRole("option", { name: "Venda de mercadoria" })).toBeInTheDocument();
  });

  it("390 px: sem tabelas e sem rolagem horizontal em nenhuma parte", async () => {
    setViewport(390);
    const { container } = renderTab();
    await screen.findByRole("link", { name: "Abrir a nota 1-401" });
    await screen.findByText("Distribuidora Alfa");
    expect(container.querySelector("table")).toBeNull();
    expect(container.innerHTML).not.toMatch(/overflow-x-(auto|scroll)/u);
  });

  it("sem violações de acessibilidade (largo e 390 px)", async () => {
    const wide = renderTab();
    await screen.findByRole("link", { name: "Abrir a nota 1-401" });
    await screen.findByText("Distribuidora Alfa");
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderTab();
    await screen.findByRole("link", { name: "Abrir a nota 1-401" });
    await screen.findByText("Distribuidora Alfa");
    await expectNoAxeViolations(narrow.container);
  });
});
