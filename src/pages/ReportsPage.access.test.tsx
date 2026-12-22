import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource } from "../../backend/shared/src/access-control";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { ApiError } from "@/lib/http/ApiError";
import type { Tenant } from "@/types/tenant";

/**
 * Relatórios por perfil, com o QueryClient REAL do TanStack e os hooks reais de dados (só o acesso
 * à rede é trocado por funções falsas que respondem 403 para o recurso que o perfil não vê, como o
 * servidor).
 * - F1-FIX9: a tela não pede o que o perfil não vê nem vira "sem permissão" inteira por causa disso.
 * - F1-FIX12 (auditoria DeepSeek do FIX9, ALTO): consulta desligada (`enabled:false`) com
 *   `placeholderData` fica `success`+`isPlaceholderData`; a tela ficava em "Carregando…" para
 *   sempre. Os casos abaixo esperam a tela PRONTA para Financeiro, Contador e dono com estoque
 *   desligado.
 * - F1-FIX12 item 1: "sem permissão" só quando o perfil não vê nenhuma fonte por acesso; módulo
 *   desligado mostra o estado vazio.
 * - F2-I2: clientes, produtos e oportunidades vêm do domínio novo (`/api/parties`, `/api/catalog/items`,
 *   `/api/crm/*`), não mais de `contactsService`/`productsService`/`pipelineService`.
 */
let allowed: AccessResource[] = [];
let threads: Array<Record<string, unknown>> = [];
const ALL_MODULES = { contacts: true, products: true, tasks: true, crm: true, finance: true, inventory: true, pos: true, whatsapp: true };
let modules: Record<string, boolean> = ALL_MODULES;

const requested: Record<string, number> = {};
function source(name: string, resource: AccessResource | AccessResource[], data: () => unknown) {
  return vi.fn(async () => {
    requested[name] = (requested[name] ?? 0) + 1;
    const resources = Array.isArray(resource) ? resource : [resource];
    if (!resources.some((item) => allowed.includes(item))) {
      throw new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" });
    }
    return data();
  });
}

const invoice = { id: "f1", customer: "Padaria Sol", description: "Mensalidade", amount: 150, amountCents: 15_000, openCents: 15_000, direction: "receber", status: "aberta", createdAt: new Date().toISOString(), dueAt: new Date(Date.now() + 86_400_000).toISOString() };
let financeRows: Array<Record<string, unknown>> = [invoice];
let taskRows: Array<Record<string, unknown>> = [];
let financeTruncated = false;
const pipeline = { id: "pipe-1", name: "Funil de vendas", isDefault: true, position: 0, createdAt: "", updatedAt: "", stages: [
  { id: "st-novo", pipelineId: "pipe-1", name: "Novo lead", position: 0, probabilityBp: 1000, kind: "aberta", createdAt: "", updatedAt: "" },
  { id: "st-ganho", pipelineId: "pipe-1", name: "Fechado ganho", position: 1, probabilityBp: 10000, kind: "ganha", createdAt: "", updatedAt: "" },
] };
const opportunity = { id: "d1", pipelineId: "pipe-1", stageId: "st-novo", title: "Mercado Bom", contactName: "Ana", valueCents: 90_000, ownerId: "u1", status: "aberta", position: 0, isDemo: false, createdAt: "", updatedAt: "" };
const wonOpportunity = { ...opportunity, id: "d2", stageId: "st-ganho", title: "Padaria Ganha", status: "ganha", valueCents: 10_000 };
const task = { id: "t1", title: "Ligar para cliente", owner: "Ana", priority: "Alta", status: "Pendente" };
taskRows = [task];
const product = { id: "p1", type: "produto", format: "simples", name: "Farinha", sku: "F1", unit: "UN", salePriceCents: 1_000, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u1", isDemo: false, createdAt: "", updatedAt: "" };

// T-O18-03: o fuso da empresa vem de Dados da empresa (só a rede é trocada; o hook real roda).
const companyGet = vi.hoisted(() => vi.fn());
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: companyGet } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => modules }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});
vi.mock("@/stores/inboxStore", () => ({ useInboxStore: (selector: (state: { threads: unknown[] }) => unknown) => selector({ threads }) }));
vi.mock("@/features/parties/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/parties/api")>();
  return { ...original, listParties: source("contacts", "customers", () => ({ items: [], total: 0, page: 1, pageSize: 1 })) };
});
vi.mock("@/features/catalog/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/catalog/api")>();
  return { ...original, listCatalogItems: source("products", "products", () => ({ items: [product], total: 1, page: 1, pageSize: 100 })) };
});
// Proibido: os serviços antigos não podem mais ser chamados pelos relatórios.
// F2-I4: os serviços antigos (contacts, products, pipeline) saíram do código; que nenhum módulo os
// importe ou chame as rotas antigas é garantido por `src/test/legacy-front-sweep.test.ts`.
vi.mock("@/services/tasks.service", () => ({ tasksService: { list: source("tasks", "tasks", () => taskRows) } }));
// F3-C6: a leitura resumida do financeiro vem das parcelas novas; aqui só a rede é trocada.
vi.mock("@/features/finance/invoice-view", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/finance/invoice-view")>();
  return { ...original, listInvoices: source("finance", ["finance_receivables", "finance_payables"], () => ({ items: financeRows, truncated: financeTruncated })) };
});
vi.mock("@/services/inventory.service", () => ({
  inventoryService: {
    getMovements: source("inventory", "inventory", () => []),
    getMeta: source("inventoryMeta", "inventory", () => ({})),
  },
}));
vi.mock("@/services/pos.service", () => ({ posService: { getSales: source("pos", "pos", () => []) } }));
// F2-G8: a seção "Vendas" lê o relatório do servidor (F2-C8); aqui só a rede é trocada.
const salesReport = {
  from: "2026-12-01", to: "2026-12-02", groupBy: "dia", kind: "venda",
  totals: { count: 2, grossCents: 30_000, discountCents: 0, netCents: 30_000, averageTicketCents: 15_000, receivableOpenCents: null, receivedCents: null },
  groups: [{ key: "2026-12-01", label: "01/12/2026", count: 2, netCents: 30_000 }],
  reconciliation: { salesNetCents: 30_000, receivablesCents: null, differenceCents: null },
  restricted: true, generatedAt: "2026-12-02T12:00:00.000Z", source: "vendas confirmadas + contas a receber vinculadas",
};
vi.mock("@/features/sales-reports/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/sales-reports/api")>();
  return { ...original, getSalesReport: source("salesReport", "sales", () => salesReport) };
});
vi.mock("@/features/crm/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/crm/api")>();
  return {
    ...original,
    listPipelines: source("pipelines", "sales", () => [pipeline]),
    listOpportunities: source("deals", "sales", () => ({ items: [opportunity, wonOpportunity], total: 2 })),
  };
});

import { ReportsPage } from "./ReportsPage";

const FINANCEIRO: AccessResource[] = ["finance_receivables", "finance_payables", "bank_accounts", "customers", "purchases", "fiscal", "reports", "audit", "documents"];
const CONTADOR: AccessResource[] = ["finance_receivables", "finance_payables", "bank_accounts", "fiscal", "reports", "audit", "customers", "purchases"];
const VENDEDOR: AccessResource[] = ["customers", "products", "sales", "inbox", "tasks", "calendar"];
const DONO: AccessResource[] = [...FINANCEIRO, ...VENDEDOR, "inventory", "pos", "settings"];

const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={TENANT}>
        <MemoryRouter><ReportsPage /></MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

/** A tela saiu do "Carregando…" (pronta, vazia, erro ou sem permissão). */
async function settled() {
  await waitFor(() => expect(screen.queryByText("Carregando os relatórios…")).not.toBeInTheDocument());
}

describe("Relatórios por perfil (F1-FIX9/F1-FIX12, QueryClient real)", () => {
  beforeEach(() => {
    for (const key of Object.keys(requested)) delete requested[key];
    threads = [];
    modules = ALL_MODULES;
    financeRows = [invoice];
    financeTruncated = false;
    taskRows = [task];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("F3-FIX12: 'Receita (pago)' soma só contas a RECEBER pagas no período, pela data do pagamento (não pelo vencimento)", async () => {
    allowed = FINANCEIRO;
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const paid = { ...invoice, status: "paga", openCents: 0 };
    financeRows = [
      // Mês trocado: venceu há 60 dias, pago há 2 → entra no período de 30 dias.
      { ...paid, id: "r-late", amount: 123.45, amountCents: 12_345, dueAt: day(-60), paidAt: day(-2) },
      // Pago há 45 dias (venceu ontem) → fora do período.
      { ...paid, id: "r-old", amount: 500, amountCents: 50_000, dueAt: day(-1), paidAt: day(-45) },
      // Conta a PAGAR paga → nunca é receita.
      { ...paid, id: "p-1", direction: "pagar", amount: 999, amountCents: 99_900, dueAt: day(-3), paidAt: day(-3) },
    ];
    renderPage();
    await settled();
    const kpi = (await screen.findAllByText("Receita (pago)"))[0]!.parentElement!;
    expect(kpi).toHaveTextContent(/R\$\s*123,45/);
    expect(screen.queryByTestId("invoice-truncated-notice")).not.toBeInTheDocument();
  });

  it("F3-FIX12: leitura no teto (truncada) mostra o aviso de total incompleto", async () => {
    allowed = FINANCEIRO;
    financeTruncated = true;
    renderPage();
    await settled();
    expect(await screen.findByTestId("invoice-truncated-notice")).toHaveTextContent("os totais podem estar incompletos");
  });

  it.each([
    ["Financeiro", FINANCEIRO],
    ["Contador", CONTADOR],
  ])("%s abre Relatórios PRONTO com a seção do financeiro, sem pedir o que o perfil não vê", async (_name, profile) => {
    allowed = profile;
    renderPage();
    await settled();

    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();
    expect(await screen.findByText("Financeiro")).toBeInTheDocument();
    expect(screen.getAllByText("Padaria Sol").length).toBeGreaterThan(0);
    expect(screen.getByText("A receber")).toBeInTheDocument();
    expect(screen.queryByText("CRM")).not.toBeInTheDocument();
    expect(screen.queryByText("Tarefas atrasadas")).not.toBeInTheDocument();
    for (const name of ["products", "tasks", "deals", "pipelines", "pos", "inventory", "inventoryMeta"]) {
      expect(requested[name] ?? 0, name).toBe(0);
    }
    expect(requested.finance).toBeGreaterThan(0);
  });

  it("F2-I2: clientes, produtos e funil vêm do domínio novo; os serviços antigos nunca são chamados", async () => {
    allowed = DONO;
    renderPage();
    await settled();

    expect(await screen.findByText("CRM")).toBeInTheDocument();
    expect(screen.getAllByText("Mercado Bom").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Fechado ganho").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Farinha").length).toBeGreaterThan(0);
    expect(screen.getByText("Conversão")).toBeInTheDocument();
    expect(screen.getByText("50.0%")).toBeInTheDocument();
    expect(requested.contacts).toBeGreaterThan(0);
    expect(requested.products).toBeGreaterThan(0);
    expect(requested.deals).toBeGreaterThan(0);
  });

  it("vendedor vê as seções dele, pronto, e não pede o financeiro", async () => {
    allowed = VENDEDOR;
    renderPage();
    await settled();

    expect(await screen.findByText("CRM")).toBeInTheDocument();
    expect(screen.getByText("Tarefas")).toBeInTheDocument();
    expect(screen.getByText("Atendimentos (Inbox)")).toBeInTheDocument();
    expect(screen.queryByText("Financeiro")).not.toBeInTheDocument();
    expect(requested.finance ?? 0).toBe(0);
    expect(requested.pos ?? 0).toBe(0);
  });

  it("F2-G8: vendedor vê a seção Vendas do servidor, com o total líquido e recebíveis restritos", async () => {
    allowed = VENDEDOR;
    renderPage();
    await settled();

    const section = await screen.findByRole("region", { name: "Vendas" });
    expect(await within(section).findByRole("group", { name: "Valor líquido" })).toHaveTextContent("R$ 300,00");
    expect(within(section).getByRole("group", { name: "A receber em aberto" })).toHaveTextContent("Restrito ao seu perfil");
    expect(requested.salesReport).toBeGreaterThan(0);
  });

  it("F2-G8: quem não vê vendas não recebe a seção nem pede o relatório", async () => {
    allowed = FINANCEIRO;
    renderPage();
    await settled();

    expect(await screen.findByText("Financeiro")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Vendas" })).toBeNull();
    expect(requested.salesReport ?? 0).toBe(0);
  });

  describe("T-O17-06: tarefas atrasadas e prazo exportado pelo dia de Brasília", () => {
    const tarefa = (id: string, dueAt: string) => ({ ...task, id, title: `Tarefa ${id}`, dueAt });
    // Só a data é falsa: o resto (timers do React Query e do waitFor) segue real.
    const relogio = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };
    // A seção "Vendas" carrega por conta própria: espera ela assentar para não sobrar atualização fora do act.
    const vendasProntas = async () => {
      const secao = await screen.findByRole("region", { name: "Vendas" });
      await within(secao).findByRole("group", { name: "Valor líquido" });
    };
    const atrasadas = async () => {
      await vendasProntas();
      const secao = (await screen.findAllByText("Atrasadas"))[0]!.parentElement!;
      return secao.querySelector(".text-lg")!.textContent;
    };

    it("data pura 21/12 não atrasa às 22h de 20/12 em Brasília (UTC já virou); a de horário no passado atrasa", async () => {
      relogio("2026-12-21T01:00:00.000Z");
      allowed = VENDEDOR;
      taskRows = [tarefa("pura", "2026-12-21"), tarefa("horario", "2026-12-20T10:00:00.000Z"), tarefa("futuro", "2026-12-21T12:00:00.000Z")];
      renderPage();
      await settled();
      expect(await atrasadas()).toBe("1");
      expect(screen.getByText("Tarefas atrasadas").parentElement).toHaveTextContent("1");
    });

    it("data pura 21/12 atrasa a partir de 22/12 (meia-noite de Brasília)", async () => {
      relogio("2026-12-22T03:00:00.000Z");
      allowed = VENDEDOR;
      taskRows = [tarefa("pura", "2026-12-21")];
      renderPage();
      await settled();
      expect(await atrasadas()).toBe("1");
    });

    it("a exportação (CSV) e a tabela mostram o dia de Brasília: instante 22/12 01:30Z sai 2026-12-21; data pura fica; instante inválido sai vazio", async () => {
      relogio("2026-12-21T12:00:00.000Z");
      allowed = VENDEDOR;
      taskRows = [tarefa("instante", "2026-12-22T01:30:00.000Z"), tarefa("pura", "2026-12-21"), tarefa("ruim", "nao-e-data")];
      const baixados = new Map<string, Blob>();
      let blobAtual: Blob | null = null;
      vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobAtual = blob as Blob; return "blob:teste"; });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { baixados.set(this.download, blobAtual!); });
      renderPage();
      await settled();
      await vendasProntas();
      // Só o CSV do cartão "Tarefas" (o da seção Vendas tem estado próprio e não interessa aqui).
      const botao = (await screen.findAllByText("Tarefas")).map((titulo) => titulo.parentElement?.querySelector("button")).find(Boolean);
      expect(botao).toBeTruthy();
      fireEvent.click(botao!);
      const arquivo = baixados.get("tarefas.csv");
      expect(arquivo).toBeDefined();
      const texto = await new Promise<string>((resolve) => { const leitor = new FileReader(); leitor.onload = () => resolve(String(leitor.result)); leitor.readAsText(arquivo!); });
      const linhas = texto.split("\n").map((linha) => linha.split(","));
      const prazo = linhas[0]!.indexOf("Prazo");
      expect(prazo).toBeGreaterThan(-1);
      expect(linhas.slice(1).map((linha) => linha[prazo])).toEqual(["\"2026-12-21\"", "\"2026-12-21\"", "\"\""]);
    });
  });

  /**
   * T-O18-03: o "hoje" da tarefa atrasada e o dia do prazo exportado são os da EMPRESA (Dados da empresa), não os de
   * Brasília. Empresa em Manaus, 23h30 de 21/12 (= 22/12 03:30Z): prazo 21/12 ainda não atrasou. Sem `settings.view` o
   * fuso vale do mesmo jeito (T-O19-02: a rota é de qualquer membro); erro ou empresa sem fuso valem Brasília; enquanto o
   * fuso carrega, tarefa de data pura não conta.
   */
  describe("T-O18-03: tarefas atrasadas e prazo exportado pelo fuso da empresa", () => {
    const tarefa = (id: string, dueAt: string) => ({ ...task, id, title: `Tarefa ${id}`, dueAt });
    const MANAUS_23H30 = "2026-12-22T03:30:00.000Z";
    const relogio = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };
    const COM_CONFIG: AccessResource[] = [...VENDEDOR, "settings"];
    const vendasProntas = async () => {
      const secao = await screen.findByRole("region", { name: "Vendas" });
      await within(secao).findByRole("group", { name: "Valor líquido" });
    };
    const atrasadas = async () => {
      await vendasProntas();
      return (await screen.findAllByText("Atrasadas"))[0]!.parentElement!.querySelector(".text-lg")!.textContent;
    };

    beforeEach(() => { companyGet.mockReset(); });

    it("Manaus, 23h30 de 21/12: a tarefa com prazo 21/12 não atrasou (o dia de Brasília já é 22/12)", async () => {
      relogio(MANAUS_23H30);
      allowed = COM_CONFIG;
      companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
      taskRows = [tarefa("pura", "2026-12-21")];
      renderPage();
      await settled();
      await waitFor(() => expect(companyGet).toHaveBeenCalled());
      expect(await atrasadas()).toBe("0");
      expect(screen.getByText("Tarefas atrasadas").parentElement).toHaveTextContent("0");
    });

    it("Manaus: a tarefa com prazo 21/12 atrasa quando o relógio de Manaus vira 22/12", async () => {
      relogio("2026-12-22T04:30:00.000Z");
      allowed = COM_CONFIG;
      companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
      taskRows = [tarefa("pura", "2026-12-21")];
      renderPage();
      await settled();
      expect(await atrasadas()).toBe("1");
    });

    // T-O19-02: a rota de Dados da empresa é de qualquer membro; sem `settings.view` o fuso da empresa vale do mesmo jeito.
    it("sem permissão de configurações o fuso da empresa é lido e vale o dia dela, não o de Brasília (T-O19-02)", async () => {
      relogio(MANAUS_23H30);
      allowed = VENDEDOR;
      companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
      taskRows = [tarefa("pura", "2026-12-21")];
      renderPage();
      await settled();
      await waitFor(() => expect(companyGet).toHaveBeenCalled());
      expect(await atrasadas()).toBe("0");
      expect(screen.getByText("Tarefas atrasadas").parentElement).toHaveTextContent("0");
    });

    it("sem permissão de configurações a exportação usa o dia da empresa: instante 22/12 03:30Z sai 2026-12-21 em Manaus (T-O19-02)", async () => {
      relogio(MANAUS_23H30);
      allowed = VENDEDOR;
      companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
      taskRows = [tarefa("instante", "2026-12-22T03:30:00.000Z"), tarefa("pura", "2026-12-21"), tarefa("ruim", "nao-e-data")];
      const baixados = new Map<string, Blob>();
      let blobAtual: Blob | null = null;
      vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobAtual = blob as Blob; return "blob:teste"; });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { baixados.set(this.download, blobAtual!); });
      renderPage();
      await settled();
      await vendasProntas();
      await waitFor(() => expect(companyGet).toHaveBeenCalled());
      await waitFor(() => expect(screen.getAllByText("2026-12-21").length).toBeGreaterThan(1));
      const botao = (await screen.findAllByText("Tarefas")).map((titulo) => titulo.parentElement?.querySelector("button")).find(Boolean);
      fireEvent.click(botao!);
      const arquivo = baixados.get("tarefas.csv");
      expect(arquivo).toBeDefined();
      const texto = await new Promise<string>((resolve) => { const leitor = new FileReader(); leitor.onload = () => resolve(String(leitor.result)); leitor.readAsText(arquivo!); });
      const linhas = texto.split("\n").map((linha) => linha.split(","));
      const prazo = linhas[0]!.indexOf("Prazo");
      expect(linhas.slice(1).map((linha) => linha[prazo])).toEqual(["\"2026-12-21\"", "\"2026-12-21\"", "\"\""]);
    });

    it("empresa sem fuso gravado ou leitura com erro: vale Brasília", async () => {
      relogio(MANAUS_23H30);
      allowed = COM_CONFIG;
      companyGet.mockImplementation(async () => { throw new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }); });
      taskRows = [tarefa("pura", "2026-12-21")];
      renderPage();
      await settled();
      await waitFor(() => expect(companyGet).toHaveBeenCalled());
      expect(await atrasadas()).toBe("1");
    });

    it("fuso ainda carregando: tarefa de data pura não conta; depois que chega, conta pelo dia da empresa", async () => {
      relogio(MANAUS_23H30);
      allowed = COM_CONFIG;
      let liberar: (valor: { businessTimezone: string }) => void = () => undefined;
      companyGet.mockImplementation(() => new Promise((resolve) => { liberar = resolve; }));
      taskRows = [tarefa("pura", "2026-12-21"), tarefa("horario", "2026-12-20T10:00:00.000Z")];
      renderPage();
      await settled();
      // Só a de horário (instante no passado) conta; a de data pura espera o fuso.
      expect(await atrasadas()).toBe("1");
      liberar({ businessTimezone: "America/Sao_Paulo" });
      await waitFor(async () => expect((await screen.findAllByText("Atrasadas"))[0]!.parentElement!.querySelector(".text-lg")!.textContent).toBe("2"));
    });

    it("a exportação usa o dia da empresa: instante 22/12 03:30Z sai 2026-12-21 em Manaus; data pura fica; instante inválido sai vazio", async () => {
      relogio(MANAUS_23H30);
      allowed = COM_CONFIG;
      companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
      taskRows = [tarefa("instante", "2026-12-22T03:30:00.000Z"), tarefa("pura", "2026-12-21"), tarefa("ruim", "nao-e-data")];
      const baixados = new Map<string, Blob>();
      let blobAtual: Blob | null = null;
      vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobAtual = blob as Blob; return "blob:teste"; });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { baixados.set(this.download, blobAtual!); });
      renderPage();
      await settled();
      await vendasProntas();
      await waitFor(() => expect(companyGet).toHaveBeenCalled());
      // Espera o fuso chegar: a linha do instante só aparece com o dia da empresa.
      await waitFor(() => expect(screen.getAllByText("2026-12-21").length).toBeGreaterThan(1));
      const botao = (await screen.findAllByText("Tarefas")).map((titulo) => titulo.parentElement?.querySelector("button")).find(Boolean);
      fireEvent.click(botao!);
      const arquivo = baixados.get("tarefas.csv");
      expect(arquivo).toBeDefined();
      const texto = await new Promise<string>((resolve) => { const leitor = new FileReader(); leitor.onload = () => resolve(String(leitor.result)); leitor.readAsText(arquivo!); });
      const linhas = texto.split("\n").map((linha) => linha.split(","));
      const prazo = linhas[0]!.indexOf("Prazo");
      expect(linhas.slice(1).map((linha) => linha[prazo])).toEqual(["\"2026-12-21\"", "\"2026-12-21\"", "\"\""]);
    });

    it("data impossível importada (2026-02-30) nunca conta como atrasada", async () => {
      relogio("2027-03-05T15:00:00.000Z");
      allowed = VENDEDOR;
      taskRows = [tarefa("impossivel", "2026-02-30"), tarefa("absurda", "2026-13-45")];
      renderPage();
      await settled();
      expect(await atrasadas()).toBe("0");
    });
  });

  it("dono com o módulo de estoque desligado: tela pronta, sem pedir estoque", async () => {
    allowed = DONO;
    modules = { ...ALL_MODULES, inventory: false };
    renderPage();
    await settled();

    expect(await screen.findByText("Financeiro")).toBeInTheDocument();
    expect(screen.queryByText("Movimentações de estoque")).not.toBeInTheDocument();
    expect(requested.inventory ?? 0).toBe(0);
    expect(requested.inventoryMeta ?? 0).toBe(0);
  });

  it("sem nenhuma seção visível por acesso, a tela inteira fica sem permissão e nada é pedido", async () => {
    allowed = ["calendar", "documents"];
    renderPage();

    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(Object.values(requested).reduce((sum, value) => sum + value, 0)).toBe(0);
  });

  it("dono com só o módulo Clientes ligado vê o estado vazio, não 'sem permissão' (F1-FIX12 item 1)", async () => {
    allowed = DONO;
    modules = { contacts: true };
    renderPage();
    await settled();

    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();
    expect(await screen.findByText("Ainda não há dados para os relatórios")).toBeInTheDocument();
    for (const name of ["products", "tasks", "deals", "finance", "pos", "inventory"]) {
      expect(requested[name] ?? 0, name).toBe(0);
    }
  });

  it("perfil com acesso a seções mas nenhum módulo delas ligado vê o estado vazio (F1-FIX12 item 1)", async () => {
    allowed = VENDEDOR;
    modules = {};
    renderPage();
    await settled();

    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();
    expect(await screen.findByText("Ainda não há dados para os relatórios")).toBeInTheDocument();
  });

  it("estado vazio conta as conversas de quem vê o atendimento", async () => {
    allowed = ["inbox"];
    threads = [{ id: "th1", customer: "Joana", channel: "WhatsApp", priority: "Alta", status: "Aberta", slaDueAt: new Date().toISOString() }];
    renderPage();
    await settled();

    expect(screen.queryByText("Ainda não há dados para os relatórios")).not.toBeInTheDocument();
    expect(await screen.findByText("Atendimentos (Inbox)")).toBeInTheDocument();
  });

  it("conversas não contam para quem não vê o atendimento", async () => {
    allowed = ["inventory"];
    threads = [{ id: "th1", customer: "Joana", channel: "WhatsApp", priority: "Alta", status: "Aberta", slaDueAt: new Date().toISOString() }];
    renderPage();
    await settled();

    expect(await screen.findByText("Ainda não há dados para os relatórios")).toBeInTheDocument();
    expect(requested.inventory).toBeGreaterThan(0);
  });
});
