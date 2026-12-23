/**
 * FIX-J2 (parte 2): nenhuma tela pede ao servidor o que o perfil da pessoa não deixa ver, e no lugar do dado aparece um aviso útil.
 * Cada caso roda duas vezes: COM o acesso (o pedido existe: prova que o teste enxerga a chamada) e SEM ele (nenhum pedido).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAgendaCustomerOptions, useCustomerNames as useAgendaNames, useLinkedOpportunityTitle } from "@/features/appointments/hooks";
import { useBankAccounts, usePartySearch, useTitleParty } from "@/features/finance/hooks";
import { CashFlowView } from "@/features/finance-reports/CashFlowView";
import { UtilityCycleIssue } from "@/features/fiscal/utility/UtilityCycleIssue";
import { GasUnitsSection } from "@/features/fiscal/settings/gas/GasUnitsSection";
import { NfcomProfilesSection } from "@/features/fiscal/settings/telecom/NfcomProfilesSection";
import { NfcomSubscribersSection } from "@/features/fiscal/settings/telecom/NfcomSubscribersSection";
import { usePartyOptions } from "@/features/fiscal/transport/hooks";
import { useProductNames, useProductSearch, useProductUnits } from "@/features/inventory/hooks";
import { ProductPicker } from "@/features/inventory/parts";
import { CatalogItemSearch } from "@/features/pricing/pricing-ui";
import { OrderForm } from "@/features/purchases/OrderForm";
import { QuotationForm } from "@/features/purchases/QuotationForm";
import { ReconciliationWorkspace } from "@/features/reconciliation/ReconciliationWorkspace";
import { useCustomerNames as useOsNames, useCustomerOptions, usePartSearch, useServiceSearch } from "@/features/service-orders/hooks";
import { ServiceOrderForm } from "@/features/service-orders/ServiceOrderForm";
import { fakeAccess, type FakeAccessOptions } from "@/test/access";

const access = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));
const net = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess(access.options as FakeAccessOptions) }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  /** Resposta vazia que serve de lista, de página e de cadastro (`name`, sempre presente no servidor) ao mesmo tempo. */
  const empty = () => Object.assign([] as unknown[], { name: "Maria SINTETICA", items: [], total: 0, page: 1, pageSize: 20, orders: [], today: "2026-12-23", models: [], primary: [], secondary: [] });
  const get = async (path: string, options?: { query?: Record<string, unknown> }) => {
    net.paths.push(`${path}?${JSON.stringify(options?.query ?? {})}`);
    return { success: true, data: empty() };
  };
  return { ...original, api: { ...original.api, get, post: get, patch: get, put: get, delete: get } };
});

const ID = "11111111-1111-4111-8111-111111111111";
const noop = () => undefined;

function mount(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}
/** Deixa passar o atraso da digitação e as respostas (nenhum pedido "tardio" escapa). */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });

function Probe({ use }: { use: () => unknown }) {
  use();
  return null;
}

interface Case {
  name: string;
  deny: NonNullable<FakeAccessOptions["deny"]>;
  forbidden: RegExp;
  ui: () => ReactElement;
  /** Digitar num campo de busca para disparar o pedido (só quando ele existe na tela). */
  type?: string;
  /** O que a pessoa sem o acesso lê no lugar do dado. */
  says?: RegExp;
}

const CATALOG = /^\/api\/catalog\//u;
const PARTIES = /^\/api\/parties/u;
const BANKS = /^\/api\/finance\/bank-accounts/u;
const CONTRACTS = /^\/api\/sales\/contracts/u;

const CASES: Case[] = [
  { name: "estoque: nomes de produto", deny: ["products"], forbidden: CATALOG, ui: () => <Probe use={() => useProductNames()} /> },
  { name: "estoque: unidades de produto", deny: ["products"], forbidden: CATALOG, ui: () => <Probe use={() => useProductUnits()} /> },
  { name: "estoque: busca de produto", deny: ["products"], forbidden: CATALOG, ui: () => <Probe use={() => useProductSearch("cabo")} /> },
  { name: "estoque: escolha de produto", deny: ["products"], forbidden: CATALOG, ui: () => <ProductPicker value={null} onChange={noop} />, type: "Produto", says: /Restrito ao seu perfil.*produtos/u },
  { name: "compras: pedido sem ver produtos", deny: ["products"], forbidden: CATALOG, ui: () => <OrderForm open onOpenChange={noop} />, says: /Restrito ao seu perfil.*produtos/u },
  { name: "compras: pedido sem ver fornecedores", deny: ["suppliers"], forbidden: PARTIES, ui: () => <OrderForm open onOpenChange={noop} />, says: /Restrito ao seu perfil.*fornecedores/u },
  { name: "compras: cotação sem ver produtos", deny: ["products"], forbidden: CATALOG, ui: () => <QuotationForm open onOpenChange={noop} />, says: /Restrito ao seu perfil.*produtos/u },
  { name: "compras: cotação sem ver fornecedores", deny: ["suppliers"], forbidden: PARTIES, ui: () => <QuotationForm open onOpenChange={noop} />, says: /Restrito ao seu perfil.*fornecedores/u },
  { name: "ordem de serviço: busca de serviço", deny: ["products"], forbidden: CATALOG, ui: () => <Probe use={() => useServiceSearch("troca")} /> },
  { name: "ordem de serviço: busca de peça", deny: ["products"], forbidden: CATALOG, ui: () => <Probe use={() => usePartSearch("cabo")} /> },
  { name: "ordem de serviço: busca de cliente", deny: ["customers"], forbidden: PARTIES, ui: () => <Probe use={() => useCustomerOptions("maria")} /> },
  { name: "ordem de serviço: nome do cliente", deny: ["customers", "suppliers"], forbidden: PARTIES, ui: () => <Probe use={() => useOsNames([ID])} /> },
  { name: "ordem de serviço: formulário", deny: ["customers"], forbidden: PARTIES, ui: () => <ServiceOrderForm open onOpenChange={noop} />, type: "Cliente", says: /Restrito ao seu perfil.*clientes/u },
  { name: "agenda: busca de cliente", deny: ["customers"], forbidden: PARTIES, ui: () => <Probe use={() => useAgendaCustomerOptions("maria")} /> },
  { name: "agenda: nome do cliente", deny: ["customers", "suppliers"], forbidden: PARTIES, ui: () => <Probe use={() => useAgendaNames([ID])} /> },
  { name: "agenda: oportunidade ligada", deny: ["sales"], forbidden: /^\/api\/(crm|sales|opportunities)/u, ui: () => <Probe use={() => useLinkedOpportunityTitle(ID, true)} /> },
  { name: "preços e propostas: busca no catálogo", deny: ["products"], forbidden: CATALOG, ui: () => <CatalogItemSearch actionLabel="Adicionar" onPick={noop} />, type: "Buscar item", says: /Restrito ao seu perfil.*produtos/u },
  { name: "financeiro: contas bancárias", deny: ["bank_accounts"], forbidden: BANKS, ui: () => <Probe use={() => useBankAccounts()} /> },
  { name: "financeiro: busca de cliente", deny: ["customers"], forbidden: PARTIES, ui: () => <Probe use={() => usePartySearch("receber", "maria")} /> },
  { name: "financeiro: busca de fornecedor", deny: ["suppliers"], forbidden: PARTIES, ui: () => <Probe use={() => usePartySearch("pagar", "padaria")} /> },
  { name: "financeiro: pessoa do título em edição", deny: ["customers", "suppliers"], forbidden: PARTIES, ui: () => <Probe use={() => useTitleParty(ID)} /> },
  { name: "fluxo de caixa sem ver contas bancárias", deny: ["bank_accounts"], forbidden: BANKS, ui: () => <CashFlowView />, says: /Restrito ao seu perfil.*contas bancárias/u },
  { name: "conciliação sem ver contas bancárias", deny: ["bank_accounts"], forbidden: BANKS, ui: () => <ReconciliationWorkspace />, says: /Sem acesso às contas bancárias/u },
  { name: "transporte e DC-e: pessoas", deny: ["customers", "suppliers"], forbidden: PARTIES, ui: () => <Probe use={() => usePartyOptions()} /> },
  { name: "NFCom e NFGás do ciclo sem ver contratos", deny: ["contracts"], forbidden: CONTRACTS, ui: () => <UtilityCycleIssue model="nfcom" />, says: /não inclui os contratos/u },
  { name: "gás: unidades sem ver contratos", deny: ["contracts"], forbidden: CONTRACTS, ui: () => <GasUnitsSection />, says: /Restrito ao seu perfil.*contratos/u },
  { name: "telecom: assinantes sem ver contratos", deny: ["contracts"], forbidden: CONTRACTS, ui: () => <NfcomSubscribersSection />, says: /Restrito ao seu perfil.*contratos/u },
  { name: "telecom: perfis sem ver produtos", deny: ["products"], forbidden: CATALOG, ui: () => <NfcomProfilesSection />, says: /Restrito ao seu perfil.*produtos/u },
];

async function run(item: Case, options: FakeAccessOptions) {
  access.options = { ...options };
  mount(item.ui());
  await settle();
  const field = item.type ? screen.queryAllByLabelText(item.type).find((node) => node instanceof HTMLInputElement) : undefined;
  if (field) {
    fireEvent.change(field, { target: { value: "maria" } });
    await settle();
  }
  return net.paths.filter((path) => item.forbidden.test(path));
}

describe("telas não pedem o que o perfil não vê", () => {
  beforeEach(() => { net.paths = []; });
  afterEach(cleanup);

  it.each(CASES)("com o acesso, pede: $name", async (item) => {
    expect((await run(item, {})).length).toBeGreaterThan(0);
    if (item.says) expect(screen.queryByText(item.says)).not.toBeInTheDocument();
  });

  it.each(CASES)("sem o acesso, não pede e explica: $name", async (item) => {
    expect(await run(item, { deny: item.deny })).toEqual([]);
    if (item.says) expect(screen.getAllByText(item.says).length).toBeGreaterThan(0);
  });

  it("transporte: quem vê só clientes recebe os clientes, sem pedir fornecedor nem transportadora", async () => {
    access.options = { deny: ["suppliers"] };
    mount(<Probe use={() => usePartyOptions()} />);
    await settle();
    expect(net.paths.filter((path) => /"role":"customer"/u.test(path)).length).toBeGreaterThan(0);
    expect(net.paths.filter((path) => /"role":"(supplier|carrier)"/u.test(path))).toEqual([]);
  });
});
