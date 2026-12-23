/**
 * FIX-J2 (parte 2): o mesmo contrato de `pedidos-sem-permissao.test.tsx`, para o Início, o atendimento, o financeiro resumido, os lotes
 * de pagamento, a conciliação, o transporte e o cadastro de pessoas. Os ganchos são os de verdade; só a rede é trocada.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OperationalOverview } from "@/components/dashboard/OperationalOverview";
import { ConversationPanel } from "@/components/inbox/ConversationPanel";
import { SofiaSuggestionsPanel } from "@/components/inbox/SofiaSuggestionsPanel";
import { DceForm } from "@/features/fiscal/dce/DceForm";
import { TransportServiceForm } from "@/features/fiscal/transport/TransportServiceForm";
import { PartyForm } from "@/features/parties/PartyForm";
import { BatchForm } from "@/features/payment-batches/BatchForm";
import { ChooseOtherPanel } from "@/features/reconciliation/ChooseOtherPanel";
import { CreateTitleFromLine } from "@/features/reconciliation/CreateTitleFromLine";
import { RulesPanel } from "@/features/reconciliation/RulesPanel";
import { makeLine } from "@/features/reconciliation/reconciliation.fixtures";
import { useFinance } from "@/services/hooks";
import type { InboxThread } from "@/stores/inboxStore";
import { fakeAccess, type FakeAccessOptions } from "@/test/access";

const access = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));
const net = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess(access.options as FakeAccessOptions) }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { name: "Ana SINTETICO" } }) }));
vi.mock("@/features/modules/workspaceModulesApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/modules/workspaceModulesApi")>()),
  useEffectiveModuleActiveMap: () => ({ "sofia-ai": true }),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  const empty = () => Object.assign([] as unknown[], { items: [], total: 0, page: 1, pageSize: 20, orders: [], today: "2026-12-23", models: [], primary: [], secondary: [] });
  const get = async (path: string, options?: { query?: Record<string, unknown> }) => {
    net.paths.push(`${path}?${JSON.stringify(options?.query ?? {})}`);
    return { success: true, data: empty() };
  };
  return { ...original, apiRequest: get, api: { ...original.api, get, post: get, patch: get, put: get, delete: get } };
});

const thread: InboxThread = {
  id: "conversa-1", customer: "Cliente SINTETICO", channel: "WhatsApp", priority: "Média", status: "Em atendimento", assignee: null, tags: [], unread: false,
  slaDueAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z", messages: [], notes: [],
};
const noop = () => undefined;
const incoming = makeLine({ amountCents: 1_000 });
const lookups = { accounts: new Map(), categories: new Map(), titles: new Map() } as unknown as Parameters<typeof ChooseOtherPanel>[0]["lookups"];

function mount(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });

function Finance() {
  useFinance();
  return null;
}

interface Case {
  name: string;
  deny: NonNullable<FakeAccessOptions["deny"]>;
  forbidden: RegExp;
  ui: () => ReactElement;
  says?: RegExp;
}

const TITLES = /^\/api\/finance\/titles/u;
const CATEGORIES = /^\/api\/finance\/categories/u;
const ANY_FINANCE = ["finance_receivables", "finance_payables", "finance_setup"] as const;

const CASES: Case[] = [
  { name: "Início: tarefas", deny: ["tasks"], forbidden: /^\/api\/tasks/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "Início: conversas", deny: ["inbox"], forbidden: /^\/api\/(inbox|whatsapp)/u, ui: () => <OperationalOverview />, says: /Você não vê as conversas/u },
  { name: "Início: contas a receber", deny: ["finance_receivables"], forbidden: TITLES, ui: () => <OperationalOverview />, says: /Você não vê as contas a receber/u },
  { name: "Início: documentos", deny: ["documents"], forbidden: /^\/api\/documents/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "Início: aprovações da Sofia", deny: ["sofia"], forbidden: /^\/api\/agent-tool-operations/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "Início: agenda", deny: ["calendar"], forbidden: /^\/api\/appointments/u, ui: () => <OperationalOverview />, says: /Você não vê a agenda/u },
  { name: "financeiro resumido", deny: ["finance_receivables", "finance_payables"], forbidden: TITLES, ui: () => <Finance /> },
  { name: "sugestões da Sofia: tarefas", deny: ["tasks"], forbidden: /^\/api\/tasks/u, ui: () => <SofiaSuggestionsPanel thread={thread} />, says: /Restrito ao seu perfil.*as tarefas/u },
  { name: "sugestões da Sofia: contas a receber", deny: ["finance_receivables"], forbidden: TITLES, ui: () => <SofiaSuggestionsPanel thread={thread} />, says: /Restrito ao seu perfil.*contas a receber/u },
  { name: "sugestões da Sofia: base de conhecimento", deny: ["sofia"], forbidden: /^\/api\/knowledge/u, ui: () => <SofiaSuggestionsPanel thread={thread} />, says: /Restrito ao seu perfil.*Base de Conhecimento/u },
  { name: "conversa: base de conhecimento", deny: ["sofia"], forbidden: /^\/api\/knowledge/u, ui: () => <ConversationPanel thread={thread} /> },
  { name: "pessoa: tabelas de preço e vendedores", deny: ["sales", "products"], forbidden: /^\/api\/(price-lists|salespeople)/u, ui: () => <PartyForm open onOpenChange={noop} role="customer" party={null} />, says: /Sem acesso às tabelas de preço/u },
  { name: "lote: conta de saída", deny: ["bank_accounts"], forbidden: /^\/api\/finance\/bank-accounts/u, ui: () => <BatchForm open onOpenChange={noop} mode={{ kind: "new" }} onSaved={noop} />, says: /Restrito ao seu perfil.*contas bancárias/u },
  { name: "lote: contas a pagar", deny: ["finance_payables"], forbidden: TITLES, ui: () => <BatchForm open onOpenChange={noop} mode={{ kind: "new" }} onSaved={noop} />, says: /Restrito ao seu perfil.*contas a pagar/u },
  { name: "conciliação: escolher outra parcela", deny: ["finance_receivables"], forbidden: TITLES, ui: () => <ChooseOtherPanel line={incoming} open onOpenChange={noop} lookups={lookups} canConfirm />, says: /Restrito ao seu perfil.*contas a receber/u },
  { name: "conciliação: criar lançamento", deny: [...ANY_FINANCE], forbidden: CATEGORIES, ui: () => <CreateTitleFromLine line={incoming} open onOpenChange={noop} />, says: /Restrito ao seu perfil.*categorias/u },
  { name: "conciliação: regras", deny: [...ANY_FINANCE], forbidden: CATEGORIES, ui: () => <RulesPanel accounts={[]} />, says: /Restrito ao seu perfil.*categorias/u },
  { name: "DC-e: remetente e destinatário", deny: ["customers", "suppliers"], forbidden: /^\/api\/parties/u, ui: () => <DceForm open onOpenChange={noop} declaration={null} onSaved={noop} />, says: /Restrito ao seu perfil.*clientes nem fornecedores/u },
  { name: "transporte: pessoas da prestação", deny: ["customers", "suppliers"], forbidden: /^\/api\/parties/u, ui: () => <TransportServiceForm open onOpenChange={noop} defaultKind="carga" />, says: /Restrito ao seu perfil.*clientes nem fornecedores/u },
];

async function run(item: Case, options: FakeAccessOptions) {
  access.options = { ...options };
  mount(item.ui());
  await settle();
  return net.paths.filter((path) => item.forbidden.test(path));
}

describe("Início, atendimento e financeiro não pedem o que o perfil não vê", () => {
  beforeEach(() => {
    net.paths = [];
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: noop });
  });
  afterEach(cleanup);

  it.each(CASES)("com o acesso, pede: $name", async (item) => {
    expect((await run(item, {})).length).toBeGreaterThan(0);
    if (item.says) expect(screen.queryByText(item.says)).not.toBeInTheDocument();
  });

  it.each(CASES)("sem o acesso, não pede e explica: $name", async (item) => {
    const paths = await run(item, { deny: item.deny });
    expect(item.name === "Início: contas a receber" || item.name.startsWith("sugestões da Sofia: contas") ? paths.filter((path) => /"receber"/u.test(path)) : paths).toEqual([]);
    if (item.says) expect(screen.getAllByText(item.says).length).toBeGreaterThan(0);
  });

  it("financeiro resumido: quem vê só as contas a pagar não pede as contas a receber", async () => {
    access.options = { deny: ["finance_receivables"] };
    mount(<Finance />);
    await settle();
    const titles = net.paths.filter((path) => TITLES.test(path));
    expect(titles.filter((path) => /"pagar"/u.test(path)).length).toBeGreaterThan(0);
    expect(titles.filter((path) => /"receber"/u.test(path))).toEqual([]);
  });

  it("Início com o acesso ainda carregando: não pede nada das áreas nem diz que é restrito", async () => {
    access.options = { status: "loading" };
    mount(<OperationalOverview />);
    await settle();
    expect(net.paths.filter((path) => /^\/api\/(tasks|inbox|whatsapp|documents|agent-tool-operations|appointments|finance)/u.test(path))).toEqual([]);
    expect(screen.queryByText("Restrito ao seu perfil")).not.toBeInTheDocument();
  });

  it("sugestões da Sofia: quem não cria tarefa não vê o botão", async () => {
    access.options = { denyActions: [["tasks", "create"]] };
    mount(<SofiaSuggestionsPanel thread={thread} />);
    await settle();
    expect(screen.getByText("Tarefa recomendada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Criar tarefa/u })).not.toBeInTheDocument();
  });

  it("conversa: sem a Base de Conhecimento o botão explica, em vez de dizer que não há artigo", async () => {
    access.options = { deny: ["sofia"] };
    mount(<ConversationPanel thread={thread} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Base de Conhecimento/u }));
    expect(await screen.findByText(/Restrito ao seu perfil: você não vê a Base de Conhecimento/u)).toBeInTheDocument();
    expect(screen.queryByText("Nenhum artigo publicado.")).not.toBeInTheDocument();
  });
});
