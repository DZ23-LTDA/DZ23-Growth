/**
 * R-F6-73 e sobra da FIX-J2: as telas de vendas não pedem ao servidor o que o perfil não vê, e explicam o que falta.
 * O perfil é o Vendedor pronto do servidor, e CADA pedido é conferido contra o inventário de rotas do servidor.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canAccess, type AccessAction, type AccessResource, type EffectiveAccess } from "@/features/access/useAccess";
import { QuotePdfButton } from "@/features/quotes/QuotePdfButton";
import { api } from "@/lib/api";
import { apiMock, routeApi } from "@/test/parties";

import { PRESET_PROFILES } from "../../../backend/api/src/access-control/presets";
import { ROUTE_ACCESS_INVENTORY } from "../../../backend/api/src/access-control/route-access-inventory";
import { ContractsList } from "./ContractsList";
import { newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { CLIENTE_ID, makeContract, makeDoc } from "./g5-test-utils";
import { SalesDocumentForm } from "./SalesDocumentForm";
import { SalesEditScreen } from "./SalesEditScreen";
import { SalesLists } from "./SalesLists";
import { renderSales } from "./test-utils";

const state = vi.hoisted(() => ({ access: null as unknown }));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa SINTETICO", branding: { brandName: "E", accent: "#000" } } } }) }));
vi.mock("@/features/access/useAccess", async (original) => {
  const real = await original<typeof import("@/features/access/useAccess")>();
  return {
    ...real,
    useAccess: () => ({
      status: "ready", access: state.access,
      can: (resource: AccessResource, action?: AccessAction) => real.canAccess(state.access as EffectiveAccess, resource, action),
    }),
  };
});

const DOC = "doc-orc-1";
const noop = () => undefined;
let server: FakeSalesServer;

/** Perfil pronto do servidor, com recursos tirados ou acrescentados. */
function profile(options: { without?: readonly AccessResource[]; plus?: readonly AccessResource[] } = {}): EffectiveAccess {
  const grants = PRESET_PROFILES.vendedor.grants.filter((grant) => !options.without?.includes(grant.resource)).map((grant) => ({ ...grant, actions: [...grant.actions] }));
  for (const resource of options.plus ?? []) grants.push({ resource, actions: ["view", "create", "edit"], ownOnly: false });
  return { profileId: "p", profileName: "Vendedor", isOwner: false, grants, scopes: { bankAccountIds: "all", costCenterIds: "all" } };
}

const patterns = Object.entries(ROUTE_ACCESS_INVENTORY).filter(([route]) => route.startsWith("GET ")).map(([route, decision]) => {
  const path = route.slice(4);
  return { route, decision, fixed: !path.includes(":"), regex: new RegExp(`^${path.replace(/:[A-Za-z]+/gu, "[^/]+")}$`, "u") };
}).sort((a, b) => Number(b.fixed) - Number(a.fixed));

/** Pedidos que o servidor recusaria para este perfil (ou que não têm rota conhecida). */
function refused(access: EffectiveAccess): string[] {
  return server.calls.filter((call) => call.method === "GET").flatMap(({ path }) => {
    const found = patterns.find((entry) => entry.regex.test(path));
    if (!found) return [`${path}: rota desconhecida`];
    if (found.decision.kind !== "profile") return [];
    return found.decision.checks.some(([resource, action]) => canAccess(access, resource, action)) ? [] : [path];
  });
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });

async function mount(ui: ReactElement, access: EffectiveAccess) {
  state.access = access;
  renderSales(ui);
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  server = newServer({ docs: [makeDoc()], contracts: [makeContract()] });
  server.overrides.set("GET /api/sales/rules", () => ({ success: true, data: { rules: { maxDiscountBp: 1000, defaultValidityDays: 7, quoteFooter: "Rodapé SINTETICO" } } }));
  server.overrides.set("GET /api/companies/empresa-a/settings", () => ({ success: true, data: {} }));
  routeApi(apiMock(api), salesRoutes(server));
});
afterEach(cleanup);

const paths = () => server.calls.map((call) => call.path);

describe("vendedor pronto do servidor", () => {
  it("formulário: vale a validade da empresa, e nenhum pedido é proibido", async () => {
    const access = profile();
    expect(canAccess(access, "settings", "edit")).toBe(false);
    await mount(<SalesDocumentForm initialKind="orcamento" onDone={noop} />, access);
    expect(await screen.findByText(/Em branco: vale 7 dias/u)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Cliente *"), { target: { value: "maria" } });
    await settle();
    expect(paths()).toEqual(expect.arrayContaining(["/api/sales/rules", "/api/parties", "/api/finance/categories", "/api/finance/cost-centers"]));
    expect(refused(access)).toEqual([]);
    expect(screen.queryByText(/Restrito ao seu perfil/u)).not.toBeInTheDocument();
  });

  it("PDF do orçamento: baixa, e nenhum pedido é proibido", async () => {
    const access = profile();
    state.access = access;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:pdf"), revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(noop);
    render(<MemoryRouter><QuotePdfButton documentId={DOC} /></MemoryRouter>);
    await userEvent.setup().click(screen.getByRole("button", { name: "Baixar PDF do orçamento" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(paths()).toEqual(expect.arrayContaining(["/api/sales/rules", `/api/parties/${CLIENTE_ID}`]));
    expect(refused(access)).toEqual([]);
    click.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe("perfil que vende sem ver clientes nem financeiro", () => {
  const access = profile({ without: ["customers", "suppliers", "finance_receivables", "finance_payables", "finance_setup"], plus: ["contracts"] });

  it("formulário novo: explica cliente, categoria e centro de custo, sem pedir", async () => {
    await mount(<SalesDocumentForm initialKind="venda" onDone={noop} />, access);
    expect(screen.getByRole("group", { name: "Cliente *" })).toHaveTextContent("você não vê os clientes");
    expect(screen.getByRole("group", { name: "Categoria financeira" })).toHaveTextContent("a que já estiver gravada não muda");
    expect(screen.getByRole("group", { name: "Centro de custo" })).toHaveTextContent("o que já estiver gravado não muda");
    expect(refused(access)).toEqual([]);
  });

  it("formulário novo: salvar sem cliente mostra a falta junto do motivo, sem enviar", async () => {
    await mount(<SalesDocumentForm initialKind="venda" onDone={noop} />, access);
    await userEvent.setup().click(screen.getByRole("button", { name: "Salvar" }));
    expect(screen.getByRole("group", { name: "Cliente *" })).toHaveAccessibleDescription("Escolha o cliente.");
    expect(server.calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("editar: abre (não fica carregando para sempre) e não deixa trocar por um cliente que a pessoa não vê", async () => {
    await mount(<SalesEditScreen documentId={DOC} onSaved={noop} onCancel={noop} />, access);
    expect(await screen.findByRole("form")).toBeInTheDocument();
    expect(screen.getByText("Restrito ao seu perfil")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Trocar cliente" })).not.toBeInTheDocument();
    expect(refused(access)).toEqual([]);
  });

  it("lista de orçamentos: o nome e o filtro de cliente explicam a falta, sem pedir", async () => {
    await mount(<SalesLists kind="orcamento" onOpen={noop} />, access);
    expect(screen.getAllByText("Restrito ao seu perfil").length).toBeGreaterThan(0);
    expect(screen.getByRole("group", { name: "Cliente" })).toHaveTextContent("não dá para filtrar por cliente");
    expect(refused(access)).toEqual([]);
  });

  it("lista de contratos: o nome explica a falta, sem pedir", async () => {
    await mount(<ContractsList openId={null} onOpen={noop} onClose={noop} />, access);
    expect(screen.getAllByText("Restrito ao seu perfil").length).toBeGreaterThan(0);
    expect(refused(access)).toEqual([]);
  });
});

it("controle: a conferência enxerga um pedido proibido", () => {
  server.calls.push({ method: "GET", path: "/api/sales/settings" });
  expect(refused(profile())).toEqual(["/api/sales/settings"]);
});
