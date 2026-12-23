import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { apiMock, ok, routeApi } from "@/test/parties";

import {
  authorizeSchedule, closeSchedule, createSchedule, deliveryHelp, deliveryStatusText, editSchedule, frequencyText, listDeliveries, listSchedules,
  occurrenceText, pauseSchedule, previewAuthorization, reportsPermissionsOf, resumeSchedule, scheduleStatusText, type ScheduleInput, type ScheduleStatus,
} from "./api-schedules";
import { ACCESS, makeDelivery, makePreview, makeSchedule } from "./test-utils-envios";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = apiMock(api);
const ID = "11111111-1111-4111-8111-111111111111";

const WEEKLY: ScheduleInput = {
  name: "Vendas da semana SINTETICO", reportKey: "vendas", format: "xlsx", filters: { preset: "mes_anterior", canal: "todos", vazio: "" },
  frequency: "semanal", weekday: 1, localTime: "08:00", recipients: ["u-ana", "u-bruno"],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("api-schedules — rotas da E1 como o servidor responde", () => {
  it("lista: GET /api/reports/schedules devolve os envios com a situação e o motivo da suspensão", async () => {
    const suspended = makeSchedule({ status: "suspenso", suspendedReason: "dono_sem_permissao", suspendedMessage: "Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo." });
    routeApi(mocked, { get: () => ok({ items: [makeSchedule(), suspended] }) });
    const items = await listSchedules();
    expect(mocked.get).toHaveBeenCalledWith("/api/reports/schedules", expect.anything());
    expect(items.map((item) => item.status)).toEqual(["aguardando_autorizacao", "suspenso"]);
    expect(items[1]?.suspendedMessage).toMatch(/Ajuste o perfil/u);
  });

  it("lista fora do contrato vira erro, nunca lista vazia", async () => {
    routeApi(mocked, { get: () => ok({ items: [{ id: "x" }] }) });
    await expect(listSchedules()).rejects.toMatchObject({ code: "parse" });
  });

  it("criar semanal: POST com a fonte da biblioteca, só o dia da semana, filtro vazio fora e a chave de repetição", async () => {
    routeApi(mocked, { post: () => ok({ schedule: makeSchedule(), replayed: false }) });
    const result = await createSchedule(WEEKLY, "relatorio-envio_chave-000001");
    expect(mocked.post).toHaveBeenCalledWith("/api/reports/schedules", {
      name: "Vendas da semana SINTETICO",
      source: { kind: "biblioteca", reportKey: "vendas" },
      format: "xlsx",
      filters: { preset: "mes_anterior", canal: "todos" },
      frequency: "semanal",
      weekday: 1,
      localTime: "08:00",
      recipients: ["u-ana", "u-bruno"],
      idempotencyKey: "relatorio-envio_chave-000001",
    }, expect.anything());
    expect(result.schedule.status).toBe("aguardando_autorizacao");
    expect(result.replayed).toBe(false);
  });

  it("criar mensal leva só o dia do mês; diário não leva dia nenhum", async () => {
    routeApi(mocked, { post: () => ok({ schedule: makeSchedule(), replayed: false }) });
    await createSchedule({ ...WEEKLY, frequency: "mensal", weekday: undefined, monthDay: 5 }, "relatorio-envio_chave-000002");
    const monthly = mocked.post.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(monthly).toMatchObject({ frequency: "mensal", monthDay: 5 });
    expect(monthly).not.toHaveProperty("weekday");
    await createSchedule({ ...WEEKLY, frequency: "diaria", weekday: undefined }, "relatorio-envio_chave-000003");
    const daily = mocked.post.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(daily).not.toHaveProperty("weekday");
    expect(daily).not.toHaveProperty("monthDay");
  });

  it("editar: PATCH com a versão que a pessoa viu; só os campos mudados vão", async () => {
    routeApi(mocked, { patch: () => ok({ schedule: makeSchedule({ version: 2 }) }) });
    const edited = await editSchedule(ID, 1, { name: "Novo nome", recipients: ["u-ana"] });
    expect(mocked.patch).toHaveBeenCalledWith(`/api/reports/schedules/${ID}`, { expectedVersion: 1, name: "Novo nome", recipients: ["u-ana"] }, expect.anything());
    expect(edited.version).toBe(2);
  });

  it("prévia: POST /authorization/preview devolve o hash e o resumo; autorizar manda o hash", async () => {
    routeApi(mocked, {
      post: (path) => (path.endsWith("/preview") ? ok(makePreview()) : ok({ schedule: makeSchedule({ status: "ativo" }), replayed: false })),
    });
    const preview = await previewAuthorization(ID);
    expect(mocked.post).toHaveBeenCalledWith(`/api/reports/schedules/${ID}/authorization/preview`, {}, expect.anything());
    expect(preview.previewHash).toBe("a".repeat(64));
    expect(preview.resumo.proximasOcorrencias).toHaveLength(3);
    const authorized = await authorizeSchedule(ID, preview.previewHash);
    expect(mocked.post).toHaveBeenLastCalledWith(`/api/reports/schedules/${ID}/authorize`, { previewHash: "a".repeat(64) }, expect.anything());
    expect(authorized.status).toBe("ativo");
  });

  it("pausar, retomar e encerrar usam as rotas certas", async () => {
    routeApi(mocked, { post: () => ok({ schedule: makeSchedule({ status: "pausado" }), replayed: false }), delete: () => ok({ schedule: makeSchedule({ status: "encerrado" }), replayed: false }) });
    expect((await pauseSchedule(ID)).status).toBe("pausado");
    expect(mocked.post).toHaveBeenLastCalledWith(`/api/reports/schedules/${ID}/pause`, {}, expect.anything());
    await resumeSchedule(ID);
    expect(mocked.post).toHaveBeenLastCalledWith(`/api/reports/schedules/${ID}/resume`, {}, expect.anything());
    expect((await closeSchedule(ID)).status).toBe("encerrado");
    expect(mocked.delete).toHaveBeenCalledWith(`/api/reports/schedules/${ID}`, expect.anything());
  });

  it("entregas: GET paginado pelo servidor", async () => {
    routeApi(mocked, { get: () => ok({ items: [makeDelivery(), makeDelivery({ id: "d-2", status: "incerta", reason: "reserva_sem_resultado" })], page: 1, pageSize: 20, total: 2 }) });
    const deliveries = await listDeliveries(ID, 1);
    expect(mocked.get).toHaveBeenCalledWith(`/api/reports/schedules/${ID}/deliveries`, expect.objectContaining({ query: { page: "1", pageSize: "20" } }));
    expect(deliveries.total).toBe(2);
    expect(deliveries.items.map((item) => item.status)).toEqual(["enviada", "incerta"]);
  });

  it("erro do servidor chega como ApiError com a mensagem pronta (a tela só mostra)", async () => {
    mocked.post.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "O envio mudou depois da prévia. Abra a prévia de novo, confira e autorize.", details: { serverCode: "REPORT_PREVIEW_STALE" } }));
    await expect(authorizeSchedule(ID, "a".repeat(64))).rejects.toMatchObject({ httpStatus: 409, details: { serverCode: "REPORT_PREVIEW_STALE" } });
  });
});

describe("api-schedules — quem pode o quê (o servidor decide de novo; a tela só esconde)", () => {
  it("dono e administrador autorizam; financeiro não; 'autoriza só os seus' não; sem relatórios nada", () => {
    expect(reportsPermissionsOf(ACCESS.dono).authorize).toBe(true);
    expect(reportsPermissionsOf(ACCESS.administrador).authorize).toBe(true);
    expect(reportsPermissionsOf(ACCESS.financeiro).authorize).toBe(false);
    expect(reportsPermissionsOf(ACCESS.autorizaSoOsSeus).authorize).toBe(false);
    expect(reportsPermissionsOf(ACCESS.leitura).authorize).toBe(false);
    expect(reportsPermissionsOf(ACCESS.semRelatorios)).toMatchObject({ view: false, create: false, authorize: false });
    expect(reportsPermissionsOf(null)).toMatchObject({ view: false, create: false, authorize: false });
  });

  it("financeiro cria e mexe nos seus; só quem age em qualquer dono mexe no envio dos outros", () => {
    const mine = makeSchedule({ isMine: true });
    const theirs = makeSchedule({ isMine: false, ownerId: "u-outro" });
    const financeiro = reportsPermissionsOf(ACCESS.financeiro);
    expect(financeiro.create).toBe(true);
    expect(financeiro.canEdit(mine)).toBe(true);
    expect(financeiro.canEdit(theirs)).toBe(false);
    expect(financeiro.canClose(theirs)).toBe(false);
    expect(financeiro.canOperate(theirs)).toBe(false);
    const editaTodos = reportsPermissionsOf(ACCESS.editaTodos);
    expect([editaTodos.canEdit(theirs), editaTodos.canClose(theirs), editaTodos.canOperate(theirs), editaTodos.authorize]).toEqual([true, true, false, false]);
    const soOsSeus = reportsPermissionsOf(ACCESS.autorizaSoOsSeus);
    expect(soOsSeus.canEdit(mine)).toBe(true);
    expect(soOsSeus.canEdit(theirs)).toBe(false);
    expect(soOsSeus.canOperate(mine)).toBe(true);
    expect(soOsSeus.canOperate(theirs)).toBe(false);
    expect(soOsSeus.canClose(theirs)).toBe(false);
    expect(reportsPermissionsOf(ACCESS.leitura).canEdit(mine)).toBe(false);
    expect(reportsPermissionsOf(ACCESS.dono).canClose(theirs)).toBe(true);
  });
});

describe("api-schedules — textos", () => {
  it("quando o envio acontece: dia da semana, dia do mês ou todos os dias, sempre com a hora", () => {
    expect(frequencyText(makeSchedule())).toBe("Toda segunda-feira às 08:00");
    expect(frequencyText(makeSchedule({ weekday: 7, localTime: "18:30" }))).toBe("Todo domingo às 18:30");
    expect(frequencyText(makeSchedule({ frequency: "mensal", weekday: null, monthDay: 5, localTime: "09:30" }))).toBe("Todo dia 5 às 09:30");
    expect(frequencyText(makeSchedule({ frequency: "diaria", weekday: null, localTime: "07:00" }))).toBe("Todos os dias às 07:00");
  });

  it("situação do envio em português", () => {
    const statuses: ScheduleStatus[] = ["aguardando_autorizacao", "ativo", "pausado", "suspenso", "encerrado"];
    expect(statuses.map((status) => scheduleStatusText(status))).toEqual(
      ["Aguardando autorização", "Ativo", "Pausado", "Suspenso", "Encerrado"],
    );
  });

  it("entrega: Enviada, Pulada (cada motivo), Falhou e Incerta", () => {
    expect(deliveryStatusText(makeDelivery())).toBe("Enviada");
    expect(deliveryStatusText(makeDelivery({ status: "pulada", reason: "sem_acesso" }))).toBe("Pulada — sem acesso");
    expect(deliveryStatusText(makeDelivery({ status: "pulada", reason: "ocorrencia_perdida" }))).toBe("Pulada — ocorrência perdida");
    expect(deliveryStatusText(makeDelivery({ status: "pulada", reason: "sem_provedor" }))).toBe("Pulada — e-mail ainda não configurado");
    expect(deliveryStatusText(makeDelivery({ status: "pulada", reason: "sem_contato" }))).toBe("Pulada — sem e-mail cadastrado");
    expect(deliveryStatusText(makeDelivery({ status: "falhou", reason: "REPORT_TIMEOUT" }))).toBe("Falhou");
    expect(deliveryStatusText(makeDelivery({ status: "incerta", reason: "reserva_sem_resultado" }))).toBe("Incerta");
  });

  it("'Incerta' explica em linguagem simples: não sabemos se saiu e o sistema não manda de novo sozinho", () => {
    const help = deliveryHelp(makeDelivery({ status: "incerta", reason: "reserva_sem_resultado" }));
    expect(help).toMatch(/Não sabemos se o e-mail saiu/u);
    expect(help).toMatch(/não vai mandar de novo sozinho/u);
    expect(help).toMatch(/Pergunte à pessoa/u);
  });

  it("'sem provedor' diz que o e-mail ainda não está configurado e que está pronto, aguardando a credencial", () => {
    expect(deliveryHelp(makeDelivery({ status: "pulada", reason: "sem_provedor" }))).toBe("E-mail ainda não configurado — pronto, aguardando credencial.");
    expect(deliveryHelp(makeDelivery({ status: "pulada", reason: "ocorrencia_perdida" }))).toMatch(/não é enviada depois/u);
    expect(deliveryHelp(makeDelivery({ status: "pulada", reason: "sem_acesso" }))).toMatch(/não tem acesso/u);
    expect(deliveryHelp(makeDelivery())).toBeNull();
  });

  it("FIX-F6-W5: falhou por causa do e-mail não diz que o arquivo não foi gerado; falhou na geração continua dizendo o motivo", () => {
    for (const reason of ["EMAIL_PROVIDER_REJECTED", "SMTP_REQUEST_REJECTED", "RESEND_CREDENTIAL_REJECTED", "INTEGRATION_CONNECTION_REQUIRED", "CHANNEL_FAILED"]) {
      const help = deliveryHelp(makeDelivery({ status: "falhou", reason }));
      expect(help, reason).toMatch(/O e-mail não saiu/u);
      expect(help, reason).toMatch(/aba Exportações/u);
      expect(help, reason).not.toMatch(/gerar este arquivo/u);
    }
    expect(deliveryHelp(makeDelivery({ status: "falhou", reason: "REPORT_TIMEOUT" }))).toMatch(/demorou demais/u);
  });

  it("a ocorrência é a data e a hora da empresa, escritas DD/MM/AAAA HH:MM", () => {
    expect(occurrenceText("2026-12-21T08:00")).toBe("21/12/2026 08:00");
    expect(occurrenceText("texto-estranho")).toBe("texto-estranho");
  });
});
