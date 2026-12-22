import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { ApiError } from "@/lib/http/ApiError";
import { useHealthScoreStore } from "@/stores/healthScoreStore";
import { expectNoAxeViolations } from "@/test/axe";
import type { Tenant } from "@/types/tenant";
import type { FakeAccessOptions } from "@/test/access";

/**
 * F6-I2 (REQ-F6-039, REQ-F6-041): a tela mostra o que o servidor calculou, com o selo "Estimativa" e as limitações, e não
 * calcula nada. Ajuste manual, pesos e filtros continuam. Só a rede é trocada; os hooks e o QueryClient são os reais.
 * Os números do servidor falso NÃO fecham entre si de propósito: se a tela recalculasse, apareceria outro número.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
let access: FakeAccessOptions = {};

vi.mock("@/lib/api", () => ({ api: http }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(access) };
});

import { HealthScorePage } from "./HealthScorePage";

const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };
const HEALTH_URL = "/api/reports/indicators/customer-health";
const SETTINGS_URL = "/api/health-score-settings";

const factor = (key: string, label: string, value: number, weight: number, extra: Record<string, unknown> = {}) =>
  ({ key, label, value, weight, neutral: false, restricted: false, detail: "Detalhe SINTETICO", ...extra });
const cliente = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  customerId: id, customerName: name, score: 37, faixa: "em_risco", calculatedScore: 37, manualOverride: null, estimate: true,
  limitations: ["Atendimento sem dado: vale 50 (neutro)."],
  factors: [factor("engajamento", "Engajamento", 91, 30), factor("financeiro", "Financeiro", 12, 30), factor("atendimento", "Atendimento", 50, 20, { neutral: true, detail: "Sem dado" }), factor("recencia", "Recência", 83, 20)],
  ...extra,
});
const saude = (extra: Record<string, unknown> = {}) => ({
  estimate: true, items: [cliente("c-1", "Padaria Sol SINTETICO"), cliente("c-2", "Oficina Lua SINTETICO", { score: 20, faixa: "critico", calculatedScore: 66, manualOverride: 20 })],
  total: 120, page: 1, pageSize: 50, pageCount: 3,
  summary: { customerCount: 140, averageScore: 71, faixas: { critico: 11, em_risco: 22, neutro: 33, saudavel: 44, promotor: 30 } },
  config: { weights: { engajamento: 30, financeiro: 30, atendimento: 20, recencia: 20 }, thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 } },
  limitations: ["Estimativa. Atendimento medido pelo prazo de resposta das conversas; o DZ23 não tem NPS.", "Fator sem dado vale 50 (neutro)."],
  restricted: [], partial: false, timeZone: "America/Sao_Paulo", today: "2026-12-21", generatedAt: "2026-12-21T15:00:00.000Z", dataAsOf: "2026-12-21T15:00:00.000Z",
  ...extra,
});
const REGISTRO = {
  id: "cfg-1", recordType: "health_score_settings", weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 }, overrides: { "c-2": 20 },
};

let health: () => Promise<unknown>;
let settings: () => Promise<unknown>;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={TENANT}>
          <HealthScorePage />
        </TenantContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const healthQueries = () => http.get.mock.calls.filter(([url]) => url === HEALTH_URL).map(([, options]) => (options as { query: Record<string, unknown> }).query);
const cartao = async (name: string) => (await screen.findByText(name)).closest("li")!;

describe("Saúde do cliente (F6-I2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useHealthScoreStore.setState({ legacySettings: null });
    access = {};
    health = async () => ({ data: { customerHealth: saude() } });
    settings = async () => ({ data: { items: [REGISTRO] } });
    http.get.mockImplementation((url: string) => (url === HEALTH_URL ? health() : settings()));
    http.patch.mockImplementation(async (_url: string, body: Record<string, unknown>) => ({ data: { ...REGISTRO, ...body } }));
    http.post.mockImplementation(async (_url: string, body: Record<string, unknown>) => ({ data: { id: "cfg-novo", ...body } }));
  });

  it("mostra o selo Estimativa, as limitações e os números do servidor como vieram", async () => {
    const { container } = renderPage();
    const card = await cartao("Padaria Sol SINTETICO");
    expect(within(card).getByText("37")).toBeInTheDocument();
    expect(within(card).getByText("Estimativa")).toBeInTheDocument();
    for (const value of ["91", "12", "50", "83"]) expect(within(card).getByText(value)).toBeInTheDocument();
    expect(within(card).getByText("Atendimento sem dado: vale 50 (neutro).")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Saúde do cliente" })).toBeInTheDocument();
    const painel = screen.getByRole("region", { name: "Limitações desta estimativa" });
    expect(within(painel).getByText(/o DZ23 não tem NPS/u)).toBeInTheDocument();
    expect(within(painel).getByText("Fator sem dado vale 50 (neutro).")).toBeInTheDocument();
    expect(screen.getByText("71")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Crítico: 11 clientes" })).toBeInTheDocument();
    expect(screen.getByText("Clientes (120)")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("filtro por faixa e busca vão ao servidor e voltam para a primeira página", async () => {
    renderPage();
    await cartao("Padaria Sol SINTETICO");
    fireEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(healthQueries().at(-1)).toMatchObject({ page: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "Crítico: 11 clientes" }));
    await waitFor(() => expect(healthQueries().at(-1)).toMatchObject({ page: 1, faixa: "critico" }));
    expect(screen.getByRole("button", { name: "Crítico: 11 clientes" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByRole("searchbox", { name: "Buscar cliente pelo nome" }), { target: { value: "sol" } });
    await waitFor(() => expect(healthQueries().at(-1)).toMatchObject({ page: 1, faixa: "critico", busca: "sol" }));
    fireEvent.click(screen.getByRole("button", { name: "Crítico: 11 clientes" }));
    await waitFor(() => expect(healthQueries().at(-1)).not.toHaveProperty("faixa"));
  });

  it("ajuste manual: grava na configuração da empresa sem perder os outros e pede a conta de novo", async () => {
    renderPage();
    await cartao("Padaria Sol SINTETICO");
    const before = healthQueries().length;
    const input = screen.getByRole("spinbutton", { name: "Ajustar pontuação de Padaria Sol SINTETICO" });
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "90" } });
    fireEvent.blur(input);
    await waitFor(() => expect(http.patch).toHaveBeenCalledWith(`${SETTINGS_URL}/cfg-1`, expect.objectContaining({ overrides: { "c-1": 90, "c-2": 20 } }), expect.anything()));
    await waitFor(() => expect(healthQueries().length).toBeGreaterThan(before));
    expect(toast.success).toHaveBeenCalled();
  });

  it("sair do campo sem mudar nada não grava; Limpar tira só aquele ajuste", async () => {
    renderPage();
    await cartao("Oficina Lua SINTETICO");
    const input = screen.getByRole("spinbutton", { name: "Ajustar pontuação de Oficina Lua SINTETICO" });
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue(20);
    fireEvent.blur(input);
    expect(http.patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Limpar ajuste de Oficina Lua SINTETICO" }));
    await waitFor(() => expect(http.patch).toHaveBeenCalledWith(`${SETTINGS_URL}/cfg-1`, expect.objectContaining({ overrides: {} }), expect.anything()));
  });

  it("pesos: a barra mostra o inteiro do servidor e grava a fração da empresa; restaurar volta ao padrão sem apagar ajustes", async () => {
    renderPage();
    await cartao("Padaria Sol SINTETICO");
    const slider = screen.getByRole("slider", { name: "Peso de Atendimento" });
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "20"));
    await waitFor(() => expect(slider).not.toHaveAttribute("data-disabled"));
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    await waitFor(() => expect(http.patch).toHaveBeenCalledWith(`${SETTINGS_URL}/cfg-1`, expect.objectContaining({ weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.25, recencia: 0.2 } }), expect.anything()));
    const restore = screen.getByRole("button", { name: "Restaurar pesos" });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    await waitFor(() => expect(http.patch).toHaveBeenLastCalledWith(`${SETTINGS_URL}/cfg-1`, expect.objectContaining({ weights: REGISTRO.weights, overrides: { "c-2": 20 } }), expect.anything()));
  });

  it("gravação recusada: avisa com a mensagem do servidor", async () => {
    http.patch.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Você só pode editar registros seus nos relatórios." }));
    renderPage();
    await cartao("Oficina Lua SINTETICO");
    const clear = screen.getByRole("button", { name: "Limpar ajuste de Oficina Lua SINTETICO" });
    await waitFor(() => expect(clear).toBeEnabled());
    fireEvent.click(clear);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Não foi possível atualizar a pontuação", { description: "Você só pode editar registros seus nos relatórios." }));
  });

  it("quem não edita relatórios vê tudo, mas não muda pesos nem ajustes", async () => {
    access = { denyActions: [["reports", "edit"], ["reports", "create"]] };
    renderPage();
    await cartao("Padaria Sol SINTETICO");
    expect(screen.getByRole("spinbutton", { name: "Ajustar pontuação de Padaria Sol SINTETICO" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restaurar pesos" })).toBeDisabled();
    expect(screen.getByText(/Só quem edita relatórios muda os pesos/u)).toBeInTheDocument();
  });

  it("pesos antigos do navegador são oferecidos uma vez; os ajustes já gravados na empresa prevalecem", async () => {
    useHealthScoreStore.setState({ legacySettings: { weights: { engajamento: 0.5, financeiro: 0.3, suporte: 0.1, recencia: 0.1 }, overrides: { "c-1": 80, "c-2": 99 } } });
    renderPage();
    const bring = await screen.findByRole("button", { name: "Trazer meus pesos" });
    await waitFor(() => expect(bring).toBeEnabled());
    fireEvent.click(bring);
    await waitFor(() => expect(http.patch).toHaveBeenCalledWith(`${SETTINGS_URL}/cfg-1`,
      expect.objectContaining({ weights: { engajamento: 0.5, financeiro: 0.3, suporte: 0.1, recencia: 0.1 }, overrides: { "c-1": 80, "c-2": 20 } }), expect.anything()));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Trazer meus pesos" })).not.toBeInTheDocument());
  });

  it("sem acesso a clientes: não pede nada e diz o que falta", async () => {
    access = { deny: ["customers"] };
    renderPage();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(healthQueries()).toHaveLength(0);
  });

  it("erro no servidor: mostra erro com Tentar de novo, nunca números", async () => {
    health = async () => { throw new ApiError({ code: "server", httpStatus: 500, message: "falhou" }); };
    renderPage();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    expect(screen.queryByText("71")).not.toBeInTheDocument();
    health = async () => ({ data: { customerHealth: saude() } });
    fireEvent.click(retry);
    expect(await screen.findByText("Padaria Sol SINTETICO")).toBeInTheDocument();
  });

  it("carteira vazia: diz o próximo passo", async () => {
    health = async () => ({ data: { customerHealth: saude({ items: [], total: 0, pageCount: 1, summary: { customerCount: 0, averageScore: null, faixas: { critico: 0, em_risco: 0, neutro: 0, saudavel: 0, promotor: 0 } } }) } });
    renderPage();
    expect(await screen.findByRole("link", { name: "Cadastrar cliente" })).toHaveAttribute("href", "/dashboard/contatos?novo=1");
  });

  it("varredura: nem a tela nem a store fazem conta", () => {
    for (const file of ["src/pages/HealthScorePage.tsx", "src/stores/healthScoreStore.ts"]) {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/Math\.|\.reduce\(|toFixed|computeSnapshot|bandOf|useFinance|useTasks|useWhatsapp|usePartyClients|useOpportunityOptions/u);
    }
  });
});
