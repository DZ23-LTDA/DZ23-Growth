import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { ReportSchedule } from "./api-schedules";
import { ACCESS, MEMBERS, makeDelivery, makePreview, makeSchedule, renderReports, schedulesFor } from "./test-utils-envios";

const fns = vi.hoisted(() => ({
  listSchedules: vi.fn(), pauseSchedule: vi.fn(), resumeSchedule: vi.fn(), closeSchedule: vi.fn(), createSchedule: vi.fn(), editSchedule: vi.fn(),
  previewAuthorization: vi.fn(), authorizeSchedule: vi.fn(), listDeliveries: vi.fn(),
}));
vi.mock("./api-schedules", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-schedules")>()), ...fns }));
const listReportLibrary = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), listReportLibrary }));
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const accessState = vi.hoisted(() => ({ access: null as EffectiveAccess | null }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...real, useAccess: () => ({ access: accessState.access, status: "ready" as const, can: (resource: AccessResource, action: AccessAction = "view") => real.canAccess(accessState.access, resource, action) }) };
});

import { SchedulesList } from "./SchedulesList";

const ID = "11111111-1111-4111-8111-111111111111";
const NAME = "Vendas da semana SINTETICO";
/** O servidor responde com o perfil da hora do pedido, como a rota real. */
const serve = (items: ReportSchedule[], options: { writes?: boolean } = {}) => fns.listSchedules.mockImplementation(async () => schedulesFor(accessState.access, items, options));

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  accessState.access = ACCESS.dono;
  serve([makeSchedule()]);
  fns.listDeliveries.mockResolvedValue({ items: [makeDelivery()], page: 1, pageSize: 20, total: 1 });
  fns.previewAuthorization.mockResolvedValue(makePreview());
  listReportLibrary.mockResolvedValue([{ key: "vendas", title: "Vendas por canal", module: "crm" }, { key: "dre_gerencial", title: "DRE gerencial", module: "finance" }]);
  teamList.mockResolvedValue(MEMBERS);
  setViewport(1280);
});

describe("SchedulesList — envios agendados (REQ-F6-018, REQ-F6-019, REQ-F6-022)", () => {
  it("quem não tem 'relatórios: ver' vê a tela de sem permissão e nada é pedido ao servidor", async () => {
    accessState.access = ACCESS.semRelatorios;
    renderReports(<SchedulesList />);
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(fns.listSchedules).not.toHaveBeenCalled();
  });

  it("mostra o envio: nome, relatório, quando acontece, situação 'Aguardando autorização', quem recebe e o fuso", async () => {
    renderReports(<SchedulesList />);
    const table = await screen.findByRole("table", { name: "Envios agendados" });
    expect(within(table).getByText(NAME)).toBeInTheDocument();
    expect(within(table).getByText("Vendas por canal")).toBeInTheDocument();
    expect(within(table).getByText("Toda segunda-feira às 08:00")).toBeInTheDocument();
    expect(within(table).getByText("Aguardando autorização")).toBeInTheDocument();
    expect(await within(table).findByText("Ana Souza SINTETICO, Bruno Lima SINTETICO")).toBeInTheDocument();
    expect(screen.getByText(/Horários no fuso America\/Sao_Paulo/u)).toBeInTheDocument();
    expect(screen.getByText(/Ninguém recebe nada antes de o dono ou um administrador autorizar/u)).toBeInTheDocument();
  });

  it("o dono vê 'Autorizar' no envio que aguarda; o financeiro (sem 'autorizar') vê o envio, mas não o botão", async () => {
    const first = renderReports(<SchedulesList />);
    expect(await screen.findByRole("button", { name: `Autorizar ${NAME}` })).toBeInTheDocument();
    first.unmount();

    accessState.access = ACCESS.financeiro;
    renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    expect(screen.queryByRole("button", { name: /Autorizar/u })).toBeNull();
    expect(screen.getByRole("button", { name: `Editar ${NAME}` })).toBeInTheDocument();
  });

  it("perfil que tem 'autorizar' só nos próprios registros também não vê 'Autorizar' (o servidor recusaria)", async () => {
    accessState.access = ACCESS.autorizaSoOsSeus;
    renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    expect(screen.queryByRole("button", { name: /Autorizar/u })).toBeNull();
  });

  it("'Autorizar' abre o resumo da prévia (próximas 3 datas) e autoriza com o hash da prévia", async () => {
    fns.authorizeSchedule.mockResolvedValue(makeSchedule({ status: "ativo" }));
    renderReports(<SchedulesList />);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Autorizar ${NAME}` }));
    const panel = await screen.findByRole("dialog");
    expect(await within(panel).findByText("28/12/2026 08:00")).toBeInTheDocument();
    await userEvent.setup().click(within(panel).getByRole("button", { name: "Autorizar envio" }));
    await waitFor(() => expect(fns.authorizeSchedule).toHaveBeenCalledWith(ID, "a".repeat(64)));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fns.listSchedules.mock.calls.length).toBeGreaterThanOrEqual(2);
    // FUSO-3 (item 2 do console da JUNCAO-W6): o envio já está ativo; pedir a prévia de novo só rende um 409.
    expect(fns.previewAuthorization).toHaveBeenCalledTimes(1);
  });

  it("leitura não vê 'Novo envio' nem 'Editar'; quem cria vê 'Novo envio'", async () => {
    accessState.access = ACCESS.leitura;
    const first = renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    expect(screen.queryByRole("button", { name: "Novo envio" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar/u })).toBeNull();
    first.unmount();

    accessState.access = ACCESS.financeiro;
    renderReports(<SchedulesList />);
    expect(await screen.findByRole("button", { name: "Novo envio" })).toBeInTheDocument();
  });

  it("envio suspenso: mostra o motivo e o que fazer (texto do servidor) e o aviso no alto para o dono do envio", async () => {
    const message = "Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.";
    serve([makeSchedule({ status: "suspenso", suspendedReason: "dono_sem_permissao", suspendedMessage: message })]);
    renderReports(<SchedulesList />);
    const table = await screen.findByRole("table", { name: "Envios agendados" });
    expect(within(table).getByText("Suspenso")).toBeInTheDocument();
    expect(within(table).getByText(message)).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(`O envio “${NAME}” foi suspenso`);
    expect(alert).toHaveTextContent(message);
    // suspenso ainda pode ser autorizado de novo por quem autoriza
    expect(screen.getByRole("button", { name: `Autorizar ${NAME}` })).toBeInTheDocument();
  });

  it("o aviso de suspensão no alto é só do dono do envio: o envio suspenso de outra pessoa não acende o alerta", async () => {
    serve([makeSchedule({ isMine: false, ownerId: "u-outro", status: "suspenso", suspendedReason: "fonte_indisponivel", suspendedMessage: "O relatório foi arquivado." })]);
    renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("próximo envio no fuso da empresa: 11:00 UTC é 07:00 em Manaus", async () => {
    serve([makeSchedule({ status: "ativo", timeZone: "America/Manaus", nextOccurrenceAt: "2026-12-28T11:00:00.000Z" })]);
    renderReports(<SchedulesList />);
    const table = await screen.findByRole("table", { name: "Envios agendados" });
    expect(within(table).getByText("28/12/2026 07:00")).toBeInTheDocument();
    expect(screen.getByText(/Horários no fuso America\/Manaus/u)).toBeInTheDocument();
  });

  it("ativo: 'Pausar' chama a rota e atualiza; pausado: 'Retomar'", async () => {
    serve([makeSchedule({ status: "ativo" })]);
    fns.pauseSchedule.mockImplementation(async () => {
      // O servidor pausou: a próxima leitura da lista já traz o envio pausado.
      serve([makeSchedule({ status: "pausado" })]);
      return makeSchedule({ status: "pausado" });
    });
    fns.resumeSchedule.mockResolvedValue(makeSchedule({ status: "ativo" }));
    renderReports(<SchedulesList />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Pausar ${NAME}` }));
    await waitFor(() => expect(fns.pauseSchedule).toHaveBeenCalledWith(ID));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Envio pausado")));

    await user.click(await screen.findByRole("button", { name: `Retomar ${NAME}` }));
    await waitFor(() => expect(fns.resumeSchedule).toHaveBeenCalledWith(ID));
  });

  it("retomar editado durante a pausa: mostra a mensagem do servidor (peça nova autorização)", async () => {
    serve([makeSchedule({ status: "pausado" })]);
    fns.resumeSchedule.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "O envio agendado não está numa situação que permita isto. Recarregue a página; se ele foi editado, peça uma nova autorização." }));
    renderReports(<SchedulesList />);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Retomar ${NAME}` }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("peça uma nova autorização")));
  });

  it("encerrar pede confirmação e diz que é definitivo; só então chama o servidor", async () => {
    fns.closeSchedule.mockResolvedValue(makeSchedule({ status: "encerrado" }));
    renderReports(<SchedulesList />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Encerrar ${NAME}` }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("definitivo");
    expect(fns.closeSchedule).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Encerrar envio" }));
    await waitFor(() => expect(fns.closeSchedule).toHaveBeenCalledWith(ID));
  });

  it("envio encerrado não tem nenhuma ação, só as entregas", async () => {
    serve([makeSchedule({ status: "encerrado" })]);
    renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    for (const label of ["Autorizar", "Editar", "Pausar", "Retomar", "Encerrar"]) expect(screen.queryByRole("button", { name: new RegExp(`^${label}`, "u") })).toBeNull();
    expect(screen.getByRole("button", { name: `Entregas de ${NAME}` })).toBeInTheDocument();
  });

  it("'Entregas' abre a lista de entregas do envio", async () => {
    renderReports(<SchedulesList />);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Entregas de ${NAME}` }));
    const panel = await screen.findByRole("dialog");
    expect(await within(panel).findByText("Enviada")).toBeInTheDocument();
    expect(fns.listDeliveries).toHaveBeenCalledWith(ID, 1);
  });

  it("'Novo envio' abre o formulário; 'Editar' abre com os valores do envio", async () => {
    renderReports(<SchedulesList />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo envio" }));
    expect(await screen.findByRole("dialog", { name: "Novo envio agendado" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: `Editar ${NAME}` }));
    const panel = await screen.findByRole("dialog", { name: "Editar envio agendado" });
    expect(within(panel).getByLabelText("Nome do envio")).toHaveValue(NAME);
  });

  it("sem nenhum envio: estado vazio com o próximo passo para quem cria; e sem o botão para quem só lê", async () => {
    serve([]);
    const first = renderReports(<SchedulesList />);
    expect(await screen.findByText("Nenhum envio agendado")).toBeInTheDocument();
    expect(screen.getByText(/Escolha um relatório, o dia e a hora/u)).toBeInTheDocument();
    first.unmount();

    accessState.access = ACCESS.leitura;
    renderReports(<SchedulesList />);
    expect(await screen.findByText("Nenhum envio agendado")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo envio" })).toBeNull();
  });

  it("FIX-F6-W5: perdeu o acesso no meio (403) → a tela mostra o motivo do servidor, não 'algo deu errado do nosso lado'", async () => {
    fns.listSchedules.mockRejectedValueOnce(new ApiError({ code: "forbidden", httpStatus: 403, message: "O seu perfil não vê relatórios. Peça acesso a quem administra a empresa." }));
    renderReports(<SchedulesList />);
    expect(await screen.findByText("Não foi possível carregar os envios agendados")).toBeInTheDocument();
    expect(screen.getByText("O seu perfil não vê relatórios. Peça acesso a quem administra a empresa.")).toBeInTheDocument();
  });
  it("erro ao ler os envios: mensagem com 'Tentar de novo', nunca lista vazia", async () => {
    fns.listSchedules.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderReports(<SchedulesList />);
    expect(await screen.findByText("Não foi possível carregar os envios agendados")).toBeInTheDocument();
    expect(screen.queryByText("Nenhum envio agendado")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Envios agendados" })).toBeInTheDocument();
  });

  it("FIX-F6-RISCO c: a tela só mostra o que o servidor disse em `capabilities`, mesmo que o perfil do navegador diga outra coisa", async () => {
    const nada = { edit: false, authorize: false, pause: false, resume: false, close: false };
    fns.listSchedules.mockResolvedValue({ capabilities: { create: false }, items: [makeSchedule({ status: "pausado", capabilities: nada })] });
    const first = renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    for (const label of ["Novo envio", "Autorizar", "Editar", "Pausar", "Retomar", "Encerrar"]) expect(screen.queryByRole("button", { name: new RegExp(`^${label}`, "u") }), label).toBeNull();
    first.unmount();

    accessState.access = ACCESS.leitura;
    fns.listSchedules.mockResolvedValue({ capabilities: { create: true }, items: [makeSchedule({ status: "pausado", capabilities: { ...nada, resume: true } })] });
    renderReports(<SchedulesList />);
    expect(await screen.findByRole("button", { name: `Retomar ${NAME}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo envio" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Editar ${NAME}` })).toBeNull();
  });

  it("FIX-F6-RISCO c: perfil que pode tudo, mas com papel da empresa que só lê: nenhum botão que o servidor recusaria", async () => {
    accessState.access = ACCESS.administrador;
    serve([makeSchedule({ status: "suspenso" })], { writes: false });
    renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    for (const label of ["Novo envio", "Autorizar", "Editar", "Encerrar"]) expect(screen.queryByRole("button", { name: new RegExp(`^${label}`, "u") }), label).toBeNull();
    expect(screen.getByRole("button", { name: `Entregas de ${NAME}` })).toBeInTheDocument();
  });

  it("acessível em 1280 px e, em 390 px, cada envio vira um cartão (sem tabela e sem rolagem lateral)", async () => {
    const wide = renderReports(<SchedulesList />);
    await screen.findByRole("table", { name: "Envios agendados" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();

    setViewport(390);
    serve([makeSchedule({ status: "suspenso", suspendedReason: "autorizacao_invalida", suspendedMessage: "A configuração não é mais a que foi autorizada. Confira a prévia e autorize de novo." })]);
    const narrow = renderReports(<SchedulesList />);
    await screen.findByText("Suspenso");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: `Autorizar ${NAME}` }).className).toMatch(/\bh-11\b/u);
    await expectNoAxeViolations(narrow.container);
  });
});
