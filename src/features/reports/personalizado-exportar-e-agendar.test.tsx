import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { MembershipRole } from "@/types/tenant";

import {
  ACCESS_DONO, ACCESS_SOMENTE_LEITURA, DATASET_TITULOS, DATASET_VENDAS_ITENS, DEFINICAO_PADRAO, READ_PERMISSIONS, WRITE_PERMISSIONS,
  builderResult, definitionView, renderBuilder, serveApi, setServerPermissions, setServerProfile, type FakeCall, type FakeHandler,
} from "./test-utils-builder";
import { MEMBERS, makeExport, makeSchedule } from "./test-utils-envios";

/**
 * F6-FIX-EXPORTA (J2-D24): o relatório personalizado aberto na tela pode ser exportado e agendado. As chamadas passam pelas funções HTTP
 * de verdade (`api-exports`, `api-schedules`); só o `api` é simulado. A prova contra as rotas reais: `backend/tests/f6-fix-exporta.test.ts`.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));
let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { ReportBuilder } from "./ReportBuilder";

const ID = "d1d1d1d1-1111-4111-8111-111111111111";
const DEF = definitionView({ version: 2 });
const PERIOD = { from: "2025-11-01", to: "2026-12-21" };
const FILTERS = { preset: "personalizado", from: PERIOD.from, to: PERIOD.to, granularity: "mes" };
const EXPORT_PATH = `/api/reports/definitions/${ID}/export`;

let calls: FakeCall[] = [];
let current = DEF;
/** A resposta da exportação na hora: o arquivo não vem no envelope `{ success, data }`. */
let file: () => unknown = () => new Blob(["a;b"], { type: "text/csv" });

function serve(extra: Record<string, FakeHandler> = {}, permissions: readonly string[] = WRITE_PERMISSIONS) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/datasets": () => ({ items: [DATASET_VENDAS_ITENS, DATASET_TITULOS] }),
    "GET /api/reports/definitions": () => ({ items: [current] }),
    "GET /api/reports/definitions/:id": () => ({ definition: current }),
    "GET /api/reports/definitions/:id/run": () => ({ definition: current, report: builderResult({ period: PERIOD }) }),
    "POST /api/reports/exports": () => ({ export: makeExport({ status: "pendente", rowCount: null, sourceKind: "personalizado", reportKey: null, definitionId: ID, definitionVersion: 2 }), replayed: false }),
    ...extra,
  });
  setServerPermissions(permissions);
  const enveloped = http.get.getMockImplementation() as (path: string, options?: { query?: Record<string, string> }) => Promise<unknown>;
  http.get.mockImplementation(async (path: string, options?: { query?: Record<string, string> }) => {
    if (path !== EXPORT_PATH) return enveloped(path, options);
    calls.push({ method: "GET", path, body: undefined, query: options?.query ?? {} });
    return file();
  });
}
const callsTo = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

async function openReport(options: { role?: MembershipRole; access?: EffectiveAccess } = {}) {
  profile = options.access ?? ACCESS_DONO;
  setServerProfile(profile);
  const view = renderBuilder(<ReportBuilder />, { role: options.role ?? "owner" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: `Abrir ${DEF.name}` }));
  await screen.findByRole("group", { name: "Exportar" });
  return { ...view, user };
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  Object.values(toast).forEach((fn) => fn.mockReset());
  current = DEF;
  file = () => new Blob(["a;b"], { type: "text/csv" });
  teamList.mockResolvedValue(MEMBERS);
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:relatorio"), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  setViewport(1280);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const tooLarge = () => { throw apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "O relatório tem mais de 5.000 linhas para baixar na hora."); };

describe("J2-D24: exportar o relatório personalizado que está na tela", () => {
  it.each([["Exportar CSV", "csv"], ["Exportar Excel (XLSX)", "xlsx"], ["Exportar PDF", "pdf"]])("%s: pede a definição aberta, com as datas da tela, e salva o arquivo", async (label, format) => {
    serve();
    const { user } = await openReport();
    await user.click(within(screen.getByRole("group", { name: "Exportar" })).getByRole("button", { name: label }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Arquivo gerado pelo servidor e salvo no seu aparelho."));
    // `granularity: mes`: a tela aceita até 24 meses; sem ela o servidor recusaria o arquivo acima de 366 dias.
    expect(callsTo("GET", EXPORT_PATH).map((call) => call.query)).toEqual([{ format, ...FILTERS }]);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    expect((vi.mocked(HTMLAnchorElement.prototype.click).mock.contexts[0] as HTMLAnchorElement).download).toBe(`personalizado-2025-11-01-a-2026-12-21.${format}`);
    expect(callsTo("POST", "/api/reports/exports")).toEqual([]);
  });

  it("mais de 5.000 linhas: pede em segundo plano a MESMA versão da tela e mostra onde acompanhar", async () => {
    serve();
    file = tooLarge;
    const { user } = await openReport();
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    const notice = await screen.findByText("Vamos gerar em segundo plano");
    expect(notice.closest('[role="status"]')).toHaveTextContent("vale por 7 dias");
    expect(screen.getByRole("link", { name: "Ver exportações" })).toHaveAttribute("href", expect.stringContaining("?aba=exportacoes"));
    expect(callsTo("POST", "/api/reports/exports").map((call) => call.body)).toEqual([{
      source: { kind: "personalizado", definitionId: ID, definitionVersion: 2 }, format: "csv", filters: FILTERS, idempotencyKey: expect.stringMatching(/^[\x21-\x7e]{16,128}$/u),
    }]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("outra pessoa alterou o relatório com a tela aberta: não salva a versão nova; pede a que está na tela e oferece atualizar", async () => {
    serve();
    const { user } = await openReport();
    current = definitionView({ version: 3, name: "Vendas por produto ALTERADO" });
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    expect(await screen.findByText(/O relatório foi alterado depois que você o abriu/u)).toHaveTextContent("versão 2");
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(callsTo("POST", "/api/reports/exports")[0]?.body).toMatchObject({ source: { definitionId: ID, definitionVersion: 2 } });

    await user.click(screen.getByRole("button", { name: "Atualizar a tela" }));
    expect(await screen.findByRole("heading", { name: "Vendas por produto ALTERADO" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Atualizar a tela" })).toBeNull();
    // A tela já mostra a versão 3: o arquivo dela desce na hora.
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1));
  });

  it("arquivado ou voltou a ser privado de outra pessoa: mostra a mensagem do servidor e não salva nada", async () => {
    serve();
    file = () => { throw apiError(404, "REPORT_NOT_FOUND", "Relatório não encontrado."); };
    const { user } = await openReport();
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Relatório não encontrado."));
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(callsTo("POST", "/api/reports/exports")).toEqual([]);
  });

  it("sem conseguir conferir a versão, não salva um arquivo que pode ser outro", async () => {
    serve({ "GET /api/reports/definitions/:id": () => { throw apiError(503, "INDISPONIVEL", "Serviço indisponível. Tente de novo."); } });
    const { user } = await openReport();
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Serviço indisponível. Tente de novo."));
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });

  it("quem só lê também exporta (a regra do servidor é 'relatórios: ver'), mas não agenda", async () => {
    serve({}, READ_PERMISSIONS);
    await openReport({ role: "viewer", access: ACCESS_SOMENTE_LEITURA });
    expect(within(screen.getByRole("group", { name: "Exportar" })).getAllByRole("button")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Agendar envio" })).toBeNull();
  });

  it("390 px: botões de 44 px, um embaixo do outro, e acessível com o aviso aberto", async () => {
    setViewport(390);
    serve();
    const { user, container } = await openReport();
    current = definitionView({ version: 3 });
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    const refresh = await screen.findByRole("button", { name: "Atualizar a tela" });
    for (const button of [refresh, screen.getByRole("button", { name: "Agendar envio" }), ...within(screen.getByRole("group", { name: "Exportar" })).getAllByRole("button")]) {
      expect(button.className).toMatch(/\bh-11\b/u);
    }
    expect(screen.getByRole("group", { name: "Exportar" }).className).toMatch(/\bflex-col\b/u);
    await expectNoAxeViolations(container);
  });
});

describe("agendar o envio do relatório personalizado que está na tela", () => {
  const created = (version = 2) => ({ schedule: makeSchedule({ source: { kind: "personalizado", definitionId: ID, definitionVersion: version } }), replayed: false });

  async function fill(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Agendar envio" }));
    await user.type(await screen.findByLabelText("Nome do envio"), "Personalizado da semana SINTETICO");
    await user.click(await within(await screen.findByRole("group", { name: "Quem recebe" })).findByRole("checkbox", { name: /Ana/u }));
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
  }

  it("a fonte é a definição aberta, o período proposto é o dela, e o envio nasce aguardando autorização", async () => {
    serve({ "POST /api/reports/schedules": () => created() });
    const { user } = await openReport();
    await fill(user);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Aguardando autorização.*aba Envios agendados/u)));
    expect(callsTo("POST", "/api/reports/schedules").map((call) => call.body)).toEqual([{
      name: "Personalizado da semana SINTETICO", source: { kind: "personalizado", definitionId: ID }, format: "csv", filters: { preset: "mes_atual" },
      frequency: "semanal", weekday: 1, localTime: "08:00", recipients: ["u-ana"], idempotencyKey: expect.stringMatching(/^[\x21-\x7e]{16,128}$/u),
    }]);
    expect(toast.warning).not.toHaveBeenCalled();
    // A biblioteca não é a fonte: aqui ela nem responde ("chamada inesperada") e o envio é criado do mesmo jeito.
    expect(screen.queryByLabelText("Nome do envio")).toBeNull();
  });

  it("mostra qual relatório vai, avisa que é privado e não oferece datas fixas, mesmo que a definição as tenha", async () => {
    current = definitionView({ version: 2, definition: { ...DEFINICAO_PADRAO, period: { from: "2026-01-01", to: "2026-01-31" } } });
    serve();
    const { user } = await openReport();
    await user.click(screen.getByRole("button", { name: "Agendar envio" }));
    const panel = await screen.findByRole("dialog", { name: "Novo envio agendado" });
    expect(within(panel).getByText(DEF.name)).toBeInTheDocument();
    expect(within(panel).queryByLabelText("Relatório")).toBeNull();
    expect(within(panel).getByText(/compartilhe-o com a empresa antes de autorizar/u)).toBeInTheDocument();
    const period = within(panel).getByLabelText("Período de cada envio");
    expect(period).toHaveDisplayValue("Mês anterior");
    expect(within(period).getAllByRole("option").map((option) => option.textContent)).not.toContain("Personalizado");
    await expectNoAxeViolations(document.body);
  });

  it("relatório da empresa não mostra o aviso de privado", async () => {
    current = definitionView({ version: 2, visibility: "empresa" });
    serve();
    const { user } = await openReport();
    await user.click(screen.getByRole("button", { name: "Agendar envio" }));
    await screen.findByLabelText("Nome do envio");
    expect(screen.queryByText(/compartilhe-o com a empresa antes de autorizar/u)).toBeNull();
  });

  it("o relatório mudou com a tela aberta: o servidor prende a versão nova e a tela avisa para conferir", async () => {
    serve({ "POST /api/reports/schedules": () => created(3) });
    const { user } = await openReport();
    await fill(user);
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("o envio usa a versão nova")));
  });

  it("recusa do servidor aparece no formulário, que continua aberto", async () => {
    serve({ "POST /api/reports/schedules": () => { throw apiError(404, "REPORT_NOT_FOUND", "Relatório não encontrado."); } });
    const { user } = await openReport();
    await fill(user);
    expect(await screen.findByText("Relatório não encontrado.")).toBeInTheDocument();
    expect(screen.getByLabelText("Nome do envio")).toHaveValue("Personalizado da semana SINTETICO");
  });
});
