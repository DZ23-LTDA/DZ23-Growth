/**
 * FIX-J2 (parte 2): o mesmo contrato de `pedidos-sem-permissao.test.tsx`, para o Início, o atendimento, o financeiro resumido, os lotes
 * de pagamento, a conciliação, o transporte e o cadastro de pessoas. Os ganchos são os de verdade; só a rede é trocada.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
import { DashboardPage } from "@/pages/DashboardPage";
import type { DashboardSummaryDto } from "@/services/dashboard.service";
import { useFinance } from "@/services/hooks";
import type { InboxThread } from "@/stores/inboxStore";
import { fakeAccess, type FakeAccessOptions } from "@/test/access";

const access = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));
/** `answers`: no Início só estas rotas respondem; as outras falham (cada cartão mostra o próprio erro), sem mudar o que foi pedido. */
const net = vi.hoisted(() => ({ paths: [] as string[], answers: null as Record<string, unknown> | null }));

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
    if (net.answers) {
      if (path in net.answers) return { success: true, data: net.answers[path] };
      throw new Error("fora do teste SINTETICO");
    }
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
  // `OperationalOverview` não está em tela nenhuma desde 120ee964a; o Início de verdade (`DashboardPage`) é provado mais abaixo (J2-D13).
  { name: "visão operacional: tarefas", deny: ["tasks"], forbidden: /^\/api\/tasks/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "visão operacional: conversas", deny: ["inbox"], forbidden: /^\/api\/(inbox|whatsapp)/u, ui: () => <OperationalOverview />, says: /Você não vê as conversas/u },
  { name: "visão operacional: contas a receber", deny: ["finance_receivables"], forbidden: TITLES, ui: () => <OperationalOverview />, says: /Você não vê as contas a receber/u },
  { name: "visão operacional: documentos", deny: ["documents"], forbidden: /^\/api\/documents/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "visão operacional: aprovações da Sofia", deny: ["sofia"], forbidden: /^\/api\/agent-tool-operations/u, ui: () => <OperationalOverview />, says: /Nas áreas que o seu perfil vê/u },
  { name: "visão operacional: agenda", deny: ["calendar"], forbidden: /^\/api\/appointments/u, ui: () => <OperationalOverview />, says: /Você não vê a agenda/u },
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
    net.answers = null;
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: noop });
  });
  afterEach(cleanup);

  it.each(CASES)("com o acesso, pede: $name", async (item) => {
    expect((await run(item, {})).length).toBeGreaterThan(0);
    if (item.says) expect(screen.queryByText(item.says)).not.toBeInTheDocument();
  });

  it.each(CASES)("sem o acesso, não pede e explica: $name", async (item) => {
    const paths = await run(item, { deny: item.deny });
    expect(item.name === "visão operacional: contas a receber" || item.name.startsWith("sugestões da Sofia: contas") ? paths.filter((path) => /"receber"/u.test(path)) : paths).toEqual([]);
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

  it("visão operacional com o acesso ainda carregando: não pede nada das áreas nem diz que é restrito", async () => {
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

/** O resumo como o servidor o dá a quem não vê a área: a parte dela vem "unavailable", com o motivo. */
function homeSummary(deny: readonly string[]): DashboardSummaryDto {
  const sees = (resource: string) => !deny.includes(resource);
  const [tasks, inbox, receivables] = [sees("tasks"), sees("inbox"), sees("finance_receivables")];
  return {
    contractVersion: "2026-08-15", availability: "partial",
    period: { from: "2026-11-23T12:00:00.000Z", to: "2026-12-23T12:00:00.000Z", timezone: "America/Sao_Paulo" }, definitions: {},
    datasets: [
      { resource: "tasks", status: tasks ? "available" : "unavailable", recordCount: 0, ...(tasks ? {} : { reasonCode: "PERMISSION_DENIED" }) },
      { resource: "whatsapp", status: inbox ? "available" : "unavailable", recordCount: 0, ...(inbox ? {} : { reasonCode: "PERMISSION_DENIED" }) },
    ],
    metrics: [], revenue: [], attention: { items: [], total: 0 }, commercialJourney: [],
    financeOverview: { status: "available", received: receivables ? 100 : null, receivableForecast: receivables ? 200 : null, receivableOverdue: receivables ? 0 : null, payablesOpen: 50, expensesPaid: 10, netCashFlow: receivables ? 90 : null, projectedNetFlow: receivables ? 150 : null },
    serviceOverview: { status: inbox ? "available" : "unavailable", awaitingTeamResponse: inbox ? 3 : null, inProgress: inbox ? 1 : null, unassigned: inbox ? 0 : null, aboveSla: inbox ? 0 : null, firstResponseAverageMinutes: null, volumeByChannel: [], priorities: [] },
    operationOverview: { tasks: { status: tasks ? "available" : "unavailable", dueToday: tasks ? 2 : null, overdue: tasks ? 0 : null, open: tasks ? 4 : null }, enabledOptionalModules: [] },
    recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false }, generatedAt: "2026-12-23T12:00:00.000Z",
  };
}

interface HomeCase {
  name: string;
  deny: NonNullable<FakeAccessOptions["deny"]>;
  /** O que a tela mostra a quem vê. */
  shows: RegExp;
  /** A frase no lugar do bloco, uma vez só. */
  says: string;
  /** O nome da área na faixa do alto. */
  banner: string;
  forbidden: RegExp;
}

const HOME_CASES: HomeCase[] = [
  { name: "tarefas", deny: ["tasks"], shows: /^Tarefas para hoje$/u, says: "Você não vê as tarefas. Peça acesso a quem administra a empresa.", banner: "Tarefas", forbidden: /^\/api\/tasks/u },
  { name: "conversas", deny: ["inbox"], shows: /^Aguardando resposta$/u, says: "Você não vê as conversas. Peça acesso a quem administra a empresa.", banner: "Atendimento", forbidden: /^\/api\/inbox/u },
  { name: "contas a receber", deny: ["finance_receivables"], shows: /^A receber vencido$/u, says: "Você não vê as contas a receber. Peça acesso a quem administra a empresa.", banner: "Contas a receber", forbidden: /^\/api\/finance\/titles.*"receber"/u },
  { name: "agenda", deny: ["calendar"], shows: /^Ver agenda$/u, says: "Você não vê a agenda. Peça acesso a quem administra a empresa.", banner: "Agenda", forbidden: /^\/api\/(appointments|calendar)/u },
];

describe("Início de verdade (DashboardPage) diz o que o perfil não vê (J2-D13)", () => {
  async function home(options: FakeAccessOptions) {
    access.options = { ...options };
    net.answers = {
      "/api/dashboard/summary": homeSummary(options.deny ?? []),
      "/api/onboarding/missions": { missions: [], done: 0, total: 0 },
      "/api/demo-data": { loaded: false, records: 0, canManage: false },
      "/api/companies/empresa-1/settings": { timezone: "America/Sao_Paulo" },
    };
    mount(<DashboardPage />);
    await screen.findByRole("heading", { name: "Visão geral" });
    await settle();
  }

  beforeEach(() => { net.paths = []; });
  afterEach(() => {
    cleanup();
    net.answers = null;
  });

  it.each(HOME_CASES)("com o acesso, mostra e não fala em falta de acesso: $name", async ({ shows, says }) => {
    await home({});
    expect(net.paths.some((path) => path.startsWith("/api/dashboard/summary"))).toBe(true);
    expect(screen.getByText(shows)).toBeInTheDocument();
    expect(screen.queryByText(says)).not.toBeInTheDocument();
    expect(screen.queryByText(/Você não tem acesso/u)).not.toBeInTheDocument();
  });

  it.each(HOME_CASES)("sem o acesso, explica no bloco e na faixa, sem pedir: $name", async ({ deny, shows, says, banner, forbidden }) => {
    await home({ deny });
    expect(screen.getAllByText(says)).toHaveLength(1);
    expect(screen.queryByText(shows)).not.toBeInTheDocument();
    expect(within(screen.getByRole("status", { name: "Disponibilidade dos indicadores" })).getByText(`Você não tem acesso a ${banner}`)).toBeInTheDocument();
    expect(net.paths.filter((path) => forbidden.test(path))).toEqual([]);
  });

  it("documentos e Sofia: o Início não pede documentos a ninguém, e o resumo da Sofia só a quem a vê", async () => {
    const asked = (pattern: RegExp) => net.paths.filter((path) => pattern.test(path));
    await home({});
    expect(asked(/^\/api\/documents/u)).toEqual([]);
    expect(asked(/^\/api\/dashboard\/insight/u).length).toBeGreaterThan(0);
    cleanup();
    net.paths = [];
    await home({ deny: ["sofia"] });
    expect(asked(/^\/api\/(dashboard\/insight|agent-tool-operations)/u)).toEqual([]);
    expect(screen.getByText("Você não tem acesso a Sofia")).toBeInTheDocument();
  });

  it("com o acesso ainda carregando: não pede as áreas nem chama ninguém de sem acesso", async () => {
    await home({ status: "loading" });
    expect(net.paths.filter((path) => /^\/api\/(tasks|inbox|documents|agent-tool-operations|appointments|finance)/u.test(path))).toEqual([]);
    expect(screen.queryByText(/Você não vê|não tem acesso|não vê as áreas/u)).not.toBeInTheDocument();
  });
});
