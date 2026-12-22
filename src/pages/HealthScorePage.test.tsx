import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { DEFAULT_HEALTH_CONFIG, type HealthContext } from "@/stores/healthScoreStore";
import type { Tenant } from "@/types/tenant";
import type { AccessResource } from "../../backend/shared/src/access-control";

/**
 * T-O19-03 (R9-O-04): a tela de Saúde do cliente liga o fuso da empresa ao cálculo. Só a rede e os dados são trocados
 * (o hook do fuso, o QueryClient e o `computeSnapshot` reais rodam; o `computeSnapshot` só é espionado para ver o que a
 * tela lhe entrega). Empresa em Manaus, 23h30 de 21/12 (= 22/12 03:30Z): tarefa com prazo 21/12 ainda não atrasou.
 * T-O19-02: a leitura do fuso não depende de `settings.view` (a rota é de qualquer membro).
 */
let allowed: AccessResource[] = [];
let taskRows: Array<Record<string, unknown>> = [];

const companyGet = vi.hoisted(() => vi.fn());
const computeSnapshotSpy = vi.hoisted(() => vi.fn());

vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: companyGet } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});
vi.mock("@/features/parties/lookups", () => ({
  usePartyClients: () => ({ data: [{ id: "c-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-12-15T00:00:00.000Z" }] }),
}));
vi.mock("@/features/crm/lookups", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/crm/lookups")>();
  return { ...original, useOpportunityOptions: () => ({ data: [] }) };
});
vi.mock("@/services/hooks", () => ({
  useTasks: () => ({ data: taskRows }),
  useFinance: () => ({ data: [] }),
  useWhatsapp: () => ({ data: [] }),
}));
vi.mock("@/features/health-score/healthScoreSettingsApi", async () => {
  const { DEFAULT_HEALTH_CONFIG: config } = await import("@/stores/healthScoreStore");
  const settings = {
    config,
    overrides: {},
    isLoading: false,
    isSaving: false,
    error: null,
    setWeight: vi.fn(),
    setOverride: vi.fn(),
    resetConfig: vi.fn(),
  };
  return { useHealthScoreSettings: () => settings };
});
vi.mock("@/stores/healthScoreStore", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/stores/healthScoreStore")>();
  computeSnapshotSpy.mockImplementation(original.computeSnapshot);
  return { ...original, computeSnapshot: computeSnapshotSpy };
});

import { HealthScorePage } from "./HealthScorePage";

const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };
const MANAUS_23H30 = "2026-12-22T03:30:00.000Z";
const SEM_SETTINGS: AccessResource[] = ["customers", "sales"];
const COM_SETTINGS: AccessResource[] = ["customers", "sales", "settings"];
const CLIENTE = { id: "c-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-12-15T00:00:00.000Z" };

const tarefa = (dueAt: string) => ({ id: "t1", title: "Ligar", status: "Pendente", clientId: "c-1", dueAt });
const relogio = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={TENANT}>
        <HealthScorePage />
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

/** Nota de "Recência" do cartão do cliente. */
function recencia(): number {
  const rotulo = screen.getByText("Recência", { selector: "p" });
  return Number(within(rotulo.parentElement!).getByText(/^\d+(\.\d+)?$/).textContent);
}

/** O contexto que a tela entregou ao `computeSnapshot` na última chamada. */
function ultimoContexto(): HealthContext {
  const chamadas = computeSnapshotSpy.mock.calls;
  return chamadas[chamadas.length - 1]![3] as HealthContext;
}

/** A nota de recência que o cálculo real dá, sem tarefa nenhuma (o que "não atrasou" deve mostrar). */
function recenciaSemTarefa(): number {
  const original = computeSnapshotSpy.getMockImplementation() as typeof import("@/stores/healthScoreStore").computeSnapshot;
  const snapshot = original(CLIENTE, DEFAULT_HEALTH_CONFIG, undefined, { tasks: [], invoices: [], threads: [], columns: [] });
  return snapshot.factors.find((factor) => factor.key === "recencia")!.score;
}

describe("Saúde do cliente: fuso da empresa ligado ao cálculo (T-O19-03)", () => {
  beforeEach(() => {
    companyGet.mockReset();
    computeSnapshotSpy.mockClear();
    allowed = COM_SETTINGS;
    taskRows = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("empresa em Manaus, 23h30 de 21/12: passa timeZone e timeZonePending=false e a tarefa de 21/12 não conta atraso", async () => {
    relogio(MANAUS_23H30);
    companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(ultimoContexto().timeZone).toBe("America/Manaus"));
    expect(ultimoContexto().timeZonePending).toBe(false);
    expect(recencia()).toBe(recenciaSemTarefa());
  });

  it("empresa em Brasília no mesmo instante: a tarefa de 21/12 já atrasou (a conta muda só pelo fuso)", async () => {
    relogio(MANAUS_23H30);
    companyGet.mockResolvedValue({ businessTimezone: "America/Sao_Paulo" });
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(ultimoContexto().timeZone).toBe("America/Sao_Paulo"));
    expect(ultimoContexto().timeZonePending).toBe(false);
    expect(recencia()).toBe(recenciaSemTarefa() - 10);
  });

  it("fuso ainda carregando: passa timeZonePending=true e a tarefa de data pura não conta como atrasada", async () => {
    relogio(MANAUS_23H30);
    companyGet.mockImplementation(() => new Promise(() => undefined));
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(companyGet).toHaveBeenCalled());
    expect(ultimoContexto().timeZonePending).toBe(true);
    expect(ultimoContexto().timeZone ?? null).toBeNull();
    expect(recencia()).toBe(recenciaSemTarefa());
  });

  it("empresa sem fuso gravado: passa timeZone nulo, timeZonePending=false e vale o dia de Brasília", async () => {
    relogio(MANAUS_23H30);
    companyGet.mockResolvedValue({ businessTimezone: null });
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(ultimoContexto().timeZonePending).toBe(false));
    expect(ultimoContexto().timeZone ?? null).toBeNull();
    expect(recencia()).toBe(recenciaSemTarefa() - 10);
  });

  it("leitura com erro: vale o dia de Brasília e a tela segue de pé", async () => {
    relogio(MANAUS_23H30);
    companyGet.mockRejectedValue(new Error("falhou"));
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(ultimoContexto().timeZonePending).toBe(false));
    expect(ultimoContexto().timeZone ?? null).toBeNull();
    expect(recencia()).toBe(recenciaSemTarefa() - 10);
  });

  it("T-O19-02: quem não tem settings.view lê o fuso da empresa do mesmo jeito", async () => {
    relogio(MANAUS_23H30);
    allowed = SEM_SETTINGS;
    companyGet.mockResolvedValue({ businessTimezone: "America/Manaus" });
    taskRows = [tarefa("2026-12-21")];
    renderPage();

    await waitFor(() => expect(companyGet).toHaveBeenCalled());
    await waitFor(() => expect(ultimoContexto().timeZone).toBe("America/Manaus"));
    expect(recencia()).toBe(recenciaSemTarefa());
  });
});
