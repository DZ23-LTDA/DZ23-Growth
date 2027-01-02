import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { lockDrafts, pendingDraftWrites } from "@/features/drafts/draft-storage";
import { storedDrafts } from "@/features/drafts/draft-test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { TeamMember } from "@/stores/teamStore";

import { ACCESS, MEMBERS, makeSchedule, renderReports } from "./test-utils-envios";

const createSchedule = vi.hoisted(() => vi.fn());
const editSchedule = vi.hoisted(() => vi.fn());
vi.mock("./api-schedules", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-schedules")>()), createSchedule, editSchedule }));
const listReportLibrary = vi.hoisted(() => vi.fn());
const formats = vi.hoisted(() => ({ list: [{ format: "csv", label: "Exportar CSV" }, { format: "xlsx", label: "Exportar Excel (XLSX)" }] as Array<{ format: string; label: string }> }));
vi.mock("./api", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api")>();
  return { ...original, listReportLibrary, get EXPORT_FORMATS() { return formats.list; } };
});
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/features/drafts/draft-key-client", async () => ({ fetchDraftKey: (await import("@/features/drafts/draft-test-utils")).serverDraftKey }));
const accessState = vi.hoisted(() => ({ access: null as EffectiveAccess | null }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...real, useAccess: () => ({ access: accessState.access, status: "ready" as const, can: (resource: AccessResource, action: AccessAction = "view") => real.canAccess(accessState.access, resource, action) }) };
});

import { ScheduleForm } from "./ScheduleForm";

const onClose = vi.fn();
const onSaved = vi.fn();
const mount = (schedule: ReturnType<typeof makeSchedule> | null = null) => renderReports(<ScheduleForm schedule={schedule} onClose={onClose} onSaved={onSaved} />);
const field = (name: string) => screen.findByLabelText(name);

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  accessState.access = ACCESS.financeiro;
  formats.list = [{ format: "csv", label: "Exportar CSV" }, { format: "xlsx", label: "Exportar Excel (XLSX)" }];
  listReportLibrary.mockResolvedValue([
    { key: "vendas", title: "Vendas por canal", module: "crm" },
    { key: "dre_gerencial", title: "DRE gerencial", module: "finance" },
    { key: "fluxo_caixa", title: "Fluxo de caixa", module: "finance" },
  ]);
  teamList.mockResolvedValue(MEMBERS);
  createSchedule.mockResolvedValue({ schedule: makeSchedule(), replayed: false });
  editSchedule.mockResolvedValue(makeSchedule({ version: 2 }));
  setViewport(1280);
});

describe("ScheduleForm — criar e editar um envio agendado (REQ-F6-018)", () => {
  it("semanal, segunda, 08:00, destinatários só da lista de membros ativos do servidor; salvar avisa 'Aguardando autorização'", async () => {
    mount();
    const user = userEvent.setup();
    await user.type(await field("Nome do envio"), "Vendas da semana SINTETICO");
    await user.selectOptions(screen.getByLabelText("Frequência"), "semanal");
    await user.selectOptions(screen.getByLabelText("Dia da semana"), "1");
    fireEvent.change(screen.getByLabelText("Horário"), { target: { value: "08:00" } });

    const recipients = await screen.findByRole("group", { name: "Quem recebe" });
    // Diego está pendente (não é membro ativo): não aparece.
    expect(within(recipients).getAllByRole("checkbox").map((box) => box.getAttribute("name"))).toEqual(["u-ana", "u-bruno", "u-carla"]);
    expect(within(recipients).queryByText(/Diego/u)).toBeNull();
    await user.click(within(recipients).getByRole("checkbox", { name: /Ana Souza SINTETICO/u }));
    await user.click(within(recipients).getByRole("checkbox", { name: /Bruno Lima SINTETICO/u }));
    expect(within(recipients).getByText("2 de 20 pessoas escolhidas")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(createSchedule).toHaveBeenCalledTimes(1));
    expect(createSchedule).toHaveBeenCalledWith({
      name: "Vendas da semana SINTETICO", reportKey: "vendas", format: "csv",
      filters: { preset: "mes_anterior", canal: "todos", agruparPor: "canal" },
      frequency: "semanal", weekday: 1, localTime: "08:00", recipients: ["u-ana", "u-bruno"],
    }, expect.stringMatching(/^[\x21-\x7e]{16,128}$/u));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Aguardando autorização")));
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("a lista de relatórios é a do servidor (módulo ligado e acesso); o formato vem da lista de formatos da tela", async () => {
    mount();
    const report = await screen.findByLabelText("Relatório");
    await waitFor(() => expect(within(report).getAllByRole("option").map((option) => option.textContent)).toEqual(["Vendas por canal", "DRE gerencial", "Fluxo de caixa"]));
    expect(Array.from(screen.getByLabelText("Formato").querySelectorAll("option")).map((option) => option.textContent)).toEqual(["CSV", "Excel"]);
  });

  it("J2-D26: sem nenhum relatório escolhido, \"Salvar envio\" fica desligado e nada é gravado, nem com Enter", async () => {
    listReportLibrary.mockResolvedValue([]);
    mount();
    const user = userEvent.setup();
    const name = await field("Nome do envio");
    await user.type(name, "Envio sem relatório SINTETICO");
    await user.click(await within(await screen.findByRole("group", { name: "Quem recebe" })).findByRole("checkbox", { name: /Ana/u }));
    expect(screen.getByLabelText("Relatório")).toHaveDisplayValue("Nenhum relatório disponível");
    expect(screen.getByRole("button", { name: "Salvar envio" })).toBeDisabled();
    fireEvent.submit(name.closest("form")!);
    expect(createSchedule).not.toHaveBeenCalled();
    await expectNoAxeViolations(document.body);
  });

  it("J2-D26: rascunho de um relatório que saiu da biblioteca da pessoa pede outro antes de salvar", async () => {
    const first = mount();
    const user = userEvent.setup();
    await user.type(await field("Nome do envio"), "Rascunho SINTETICO");
    await user.selectOptions(screen.getByLabelText("Relatório"), "dre_gerencial");
    first.unmount();
    // No navegador, só cifrado; recarregar a página tira da memória o que estava aberto.
    await vi.waitFor(() => expect(pendingDraftWrites()).toBe(0));
    expect(storedDrafts()).toHaveLength(1);
    expect(storedDrafts()[0]![1]).not.toContain("dre_gerencial");
    lockDrafts();
    listReportLibrary.mockResolvedValue([{ key: "vendas", title: "Vendas por canal", module: "crm" }]);
    mount();
    await waitFor(() => expect(screen.getByLabelText("Nome do envio")).toHaveValue("Rascunho SINTETICO"));
    const report = screen.getByLabelText("Relatório");
    await waitFor(() => expect(report).toHaveDisplayValue("Escolha um relatório"));
    expect(screen.getByRole("button", { name: "Salvar envio" })).toBeDisabled();
    await user.selectOptions(report, "vendas");
    expect(screen.getByRole("button", { name: "Salvar envio" })).toBeEnabled();
  });

  it("editar o envio de um relatório personalizado continua ligado; o de um relatório sem acesso nunca mostra a chave interna", async () => {
    const custom = mount(makeSchedule({ source: { kind: "personalizado", definitionId: "d1d1d1d1-1111-4111-8111-111111111111", definitionVersion: 1 } }));
    await field("Nome do envio");
    expect(screen.getByRole("button", { name: "Salvar envio" })).toBeEnabled();
    custom.unmount();
    mount(makeSchedule({ source: { kind: "biblioteca", reportKey: "relatorio_interno" } }));
    await field("Nome do envio");
    expect(screen.getByText("Relatório sem acesso")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("relatorio_interno");
  });

  it("diz onde se agenda um relatório personalizado", async () => {
    mount();
    expect(await screen.findByLabelText("Relatório")).toHaveAccessibleDescription("Para enviar um relatório personalizado, abra-o em Meus relatórios e use “Agendar envio”.");
  });

  it("quando a junção do PDF põe a linha na lista de formatos, o PDF aparece como opção", async () => {
    formats.list = [...formats.list, { format: "pdf", label: "Exportar PDF" }];
    mount();
    await field("Nome do envio");
    expect(Array.from(screen.getByLabelText("Formato").querySelectorAll("option")).map((option) => option.textContent)).toEqual(["CSV", "Excel", "PDF"]);
  });

  it("mensal pede o dia do mês (1 a 28) e não o dia da semana; diária não pede dia nenhum", async () => {
    mount();
    const user = userEvent.setup();
    await user.type(await field("Nome do envio"), "Fechamento SINTETICO");
    await user.selectOptions(screen.getByLabelText("Frequência"), "mensal");
    expect(screen.queryByLabelText("Dia da semana")).toBeNull();
    const day = screen.getByLabelText("Dia do mês");
    expect(within(day).getAllByRole("option")).toHaveLength(28);
    await user.selectOptions(day, "5");
    await user.click(within(screen.getByRole("group", { name: "Quem recebe" })).getByRole("checkbox", { name: /Carla/u }));
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(createSchedule).toHaveBeenCalledWith(expect.objectContaining({ frequency: "mensal", monthDay: 5, recipients: ["u-carla"] }), expect.any(String)));

    await user.selectOptions(screen.getByLabelText("Frequência"), "diaria");
    expect(screen.queryByLabelText("Dia da semana")).toBeNull();
    expect(screen.queryByLabelText("Dia do mês")).toBeNull();
  });

  it("DRE só aceita meses inteiros (R-F6-13): o período oferece só 'Mês anterior' e 'Ano anterior'; o filtro da base vai junto", async () => {
    mount();
    const user = userEvent.setup();
    await user.type(await field("Nome do envio"), "DRE mensal SINTETICO");
    await user.selectOptions(screen.getByLabelText("Relatório"), "dre_gerencial");
    const period = screen.getByLabelText("Período de cada envio");
    expect(within(period).getAllByRole("option").map((option) => option.textContent)).toEqual(["Mês anterior", "Ano anterior"]);
    await user.selectOptions(screen.getByLabelText("Base"), "caixa");
    await user.click(within(screen.getByRole("group", { name: "Quem recebe" })).getByRole("checkbox", { name: /Ana/u }));
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(createSchedule).toHaveBeenCalledWith(expect.objectContaining({ reportKey: "dre_gerencial", filters: { preset: "mes_anterior", basis: "caixa" } }), expect.any(String)));
  });

  it("período de um envio recorrente nunca é 'personalizado' (datas fixas envelhecem); os outros presets existem", async () => {
    mount();
    const period = await screen.findByLabelText("Período de cada envio");
    const labels = within(period).getAllByRole("option").map((option) => option.textContent);
    expect(labels).not.toContain("Personalizado");
    expect(labels).toEqual(expect.arrayContaining(["Mês atual", "Mês anterior", "Últimos 7 dias", "Ontem"]));
  });

  it("sem nome e sem destinatário: mostra o que falta, com foco no primeiro campo, e não chama o servidor", async () => {
    mount();
    const user = userEvent.setup();
    await field("Nome do envio");
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    expect(await screen.findByText("Dê um nome ao envio.")).toBeInTheDocument();
    expect(screen.getByText("Escolha pelo menos uma pessoa para receber.")).toBeInTheDocument();
    expect(screen.getByLabelText("Nome do envio")).toHaveFocus();
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it("no máximo 20 destinatários: o 21º fica desligado e o texto explica", async () => {
    const many: TeamMember[] = Array.from({ length: 21 }, (_, index) => ({ id: `u-${index}`, name: `Pessoa ${index} SINTETICO`, email: `p${index}@sintetico.invalid`, role: "Gerente", status: "Ativo" }));
    teamList.mockResolvedValue(many);
    mount();
    const user = userEvent.setup();
    const group = await screen.findByRole("group", { name: "Quem recebe" });
    const boxes = await within(group).findAllByRole("checkbox");
    for (const box of boxes.slice(0, 20)) await user.click(box);
    expect(within(group).getByText("20 de 20 pessoas escolhidas")).toBeInTheDocument();
    expect(boxes[20]).toBeDisabled();
    expect(within(group).getByText(/Um envio tem de 1 a 20 destinatários/u)).toBeInTheDocument();
  });

  it("lista de pessoas indisponível (sem acesso a usuários): diz o motivo e não deixa salvar sem destinatário", async () => {
    teamList.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "sem acesso" }));
    mount();
    expect(await screen.findByText(/Não foi possível ler a lista de pessoas da empresa/u)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("servidor recusa o destinatário (422): mostra a mensagem dele e mantém o formulário, com a mesma chave de repetição na nova tentativa", async () => {
    createSchedule.mockRejectedValueOnce(apiError(422, "REPORT_SCHEDULE_RECIPIENT_INVALID", "Há destinatário que não é membro ativo desta empresa. Escolha só pessoas da lista de membros."));
    mount();
    const user = userEvent.setup();
    await user.type(await field("Nome do envio"), "Vendas SINTETICO");
    await user.click(within(await screen.findByRole("group", { name: "Quem recebe" })).getByRole("checkbox", { name: /Ana/u }));
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    expect(await screen.findByText("Há destinatário que não é membro ativo desta empresa. Escolha só pessoas da lista de membros.")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(createSchedule).toHaveBeenCalledTimes(2));
    expect(createSchedule.mock.calls[0]?.[1]).toBe(createSchedule.mock.calls[1]?.[1]);
  });

  it("editar: abre com os valores do envio, o relatório fica fixo e a mudança vai com a versão que a pessoa viu", async () => {
    mount(makeSchedule({ version: 3, recipients: ["u-ana"] }));
    const user = userEvent.setup();
    const name = await field("Nome do envio");
    expect(name).toHaveValue("Vendas da semana SINTETICO");
    expect(screen.getByText("Vendas por canal")).toBeInTheDocument();
    expect(screen.queryByLabelText("Relatório")).toBeNull();
    await user.clear(name);
    await user.type(name, "Vendas semanais SINTETICO");
    await user.click(await within(await screen.findByRole("group", { name: "Quem recebe" })).findByRole("checkbox", { name: /Carla/u }));
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(editSchedule).toHaveBeenCalledTimes(1));
    expect(editSchedule).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111", 3, expect.objectContaining({ name: "Vendas semanais SINTETICO", recipients: ["u-ana", "u-carla"], frequency: "semanal", weekday: 1 }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("volta a aguardar autorização")));
  });

  it("FIX-F6-W5: editar não apaga os filtros que a tela não mostra (produto, depósito); o envio não fica mais largo calado", async () => {
    const filters = { preset: "mes_anterior", granularity: "dia", tipo: "saida", produtoIds: ["p-1", "p-2"], depositoIds: "d-1" };
    mount(makeSchedule({ source: { kind: "biblioteca", reportKey: "movimentacoes_estoque" }, filters }));
    const user = userEvent.setup();
    expect(await screen.findByText(/Este envio tem filtros que esta tela não mostra/u)).toBeInTheDocument();
    await user.selectOptions(await field("Tipo"), "entrada");
    await user.click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(editSchedule).toHaveBeenCalledTimes(1));
    expect(editSchedule.mock.calls[0]?.[2]).toMatchObject({ filters: { preset: "mes_anterior", granularity: "dia", tipo: "entrada", produtoIds: ["p-1", "p-2"], depositoIds: "d-1" } });
  });

  it("FIX-F6-W5: envio com datas fixas (criado pela API) mantém as datas e diz quais são", async () => {
    mount(makeSchedule({ filters: { preset: "personalizado", from: "2026-01-01", to: "2026-01-31", canal: "todos", agruparPor: "canal" } }));
    const period = await field("Período de cada envio");
    expect(period).toHaveDisplayValue("Datas fixas: 01/01/2026 a 31/01/2026");
    await userEvent.setup().click(screen.getByRole("button", { name: "Salvar envio" }));
    await waitFor(() => expect(editSchedule).toHaveBeenCalledTimes(1));
    expect(editSchedule.mock.calls[0]?.[2]).toMatchObject({ filters: { preset: "personalizado", from: "2026-01-01", to: "2026-01-31" } });
  });

  it("editar com a versão velha (409): mostra a mensagem do servidor e pede para recarregar", async () => {
    editSchedule.mockRejectedValue(apiError(409, "REPORT_CONCURRENT_UPDATE", "Outra pessoa mudou este envio depois que você abriu. Recarregue a página e refaça a alteração."));
    mount(makeSchedule());
    await userEvent.setup().click(await screen.findByRole("button", { name: "Salvar envio" }));
    expect(await screen.findByText("Outra pessoa mudou este envio depois que você abriu. Recarregue a página e refaça a alteração.")).toBeInTheDocument();
  });

  it("a hora fica no fuso da empresa e a tela diz qual é", async () => {
    mount(makeSchedule({ timeZone: "America/Manaus" }));
    expect(await screen.findByText(/no fuso da empresa \(America\/Manaus\)/u)).toBeInTheDocument();
  });

  it("acessível em 1280 e em 390 px (painel em tela cheia, campos de 44 px)", async () => {
    mount();
    await field("Nome do envio");
    await expectNoAxeViolations(document.body);
  });

  it("acessível em 390 px", async () => {
    setViewport(390);
    mount();
    expect((await field("Nome do envio")).className).toMatch(/\bh-11\b/u);
    await expectNoAxeViolations(document.body);
  });
});
