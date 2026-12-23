import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { MEMBERS, makeDelivery, makeSchedule, renderReports } from "./test-utils-envios";

const listDeliveries = vi.hoisted(() => vi.fn());
vi.mock("./api-schedules", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-schedules")>()), listDeliveries }));
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));

import { DeliveriesList } from "./DeliveriesList";

const ID = "11111111-1111-4111-8111-111111111111";
const page = (items: ReturnType<typeof makeDelivery>[], total = items.length, pageNumber = 1) => ({ items, page: pageNumber, pageSize: 20, total });
const mount = (schedule = makeSchedule({ status: "ativo" })) => renderReports(<DeliveriesList schedule={schedule} />);

beforeEach(() => {
  vi.clearAllMocks();
  teamList.mockResolvedValue(MEMBERS);
  listDeliveries.mockResolvedValue(page([makeDelivery()]));
  setViewport(1280);
});

describe("DeliveriesList — o que aconteceu com cada envio (REQ-F6-020)", () => {
  it("lista cada ocorrência por pessoa, com a data e hora da empresa (DD/MM/AAAA HH:MM) e o fuso escrito", async () => {
    mount();
    const table = await screen.findByRole("table", { name: "Entregas" });
    expect(within(table).getByText("21/12/2026 08:00")).toBeInTheDocument();
    expect(await within(table).findByText("Ana Souza SINTETICO")).toBeInTheDocument();
    expect(within(table).getByText("Enviada")).toBeInTheDocument();
    expect(screen.getByText(/Horários no fuso America\/Sao_Paulo/u)).toBeInTheDocument();
    expect(listDeliveries).toHaveBeenCalledWith(ID, 1);
  });

  it("mostra os quatro destinos: Enviada, Pulada — sem acesso, Pulada — ocorrência perdida e Incerta", async () => {
    listDeliveries.mockResolvedValue(page([
      makeDelivery({ id: "d-1", status: "enviada" }),
      makeDelivery({ id: "d-2", recipientUserId: "u-bruno", status: "pulada", reason: "sem_acesso" }),
      makeDelivery({ id: "d-3", recipientUserId: "u-carla", status: "pulada", reason: "ocorrencia_perdida", occurrenceKey: "2026-12-14T08:00" }),
      makeDelivery({ id: "d-4", status: "incerta", reason: "reserva_sem_resultado", occurrenceKey: "2026-12-07T08:00" }),
      makeDelivery({ id: "d-5", status: "falhou", reason: "REPORT_TIMEOUT", occurrenceKey: "2026-11-30T08:00" }),
    ]));
    mount();
    const table = await screen.findByRole("table", { name: "Entregas" });
    for (const text of ["Enviada", "Pulada — sem acesso", "Pulada — ocorrência perdida", "Incerta", "Falhou"]) expect(within(table).getByText(text)).toBeInTheDocument();
  });

  it("'Incerta' tem explicação simples e visível: não sabemos se o e-mail saiu e o sistema não manda de novo sozinho", async () => {
    listDeliveries.mockResolvedValue(page([makeDelivery({ status: "incerta", reason: "reserva_sem_resultado" })]));
    mount();
    const table = await screen.findByRole("table", { name: "Entregas" });
    expect(within(table).getByText("Incerta")).toBeInTheDocument();
    expect(within(table).getByText(/Não sabemos se o e-mail saiu/u)).toBeInTheDocument();
    expect(within(table).getByText(/não vai mandar de novo sozinho/u)).toBeInTheDocument();
    expect(within(table).getByText(/Pergunte à pessoa/u)).toBeInTheDocument();
  });

  it("'sem_provedor': aviso 'E-mail ainda não configurado — pronto, aguardando credencial' no alto e na linha", async () => {
    listDeliveries.mockResolvedValue(page([makeDelivery({ status: "pulada", reason: "sem_provedor", provider: null })]));
    mount();
    const notice = await screen.findByRole("status", { name: "Aviso do e-mail" });
    expect(notice).toHaveTextContent("E-mail ainda não configurado — pronto, aguardando credencial.");
    expect(within(screen.getByRole("table", { name: "Entregas" })).getByText("Pulada — e-mail ainda não configurado")).toBeInTheDocument();
  });

  it("sem nenhuma entrega: o estado vazio diz quando a primeira acontece (envio ativo) ou que falta autorizar", async () => {
    listDeliveries.mockResolvedValue(page([]));
    const first = mount(makeSchedule({ status: "ativo", nextOccurrenceAt: "2026-12-28T11:00:00.000Z" }));
    expect(await screen.findByText("Nenhuma entrega ainda")).toBeInTheDocument();
    expect(screen.getByText(/A primeira acontece em 28\/12\/2026 08:00/u)).toBeInTheDocument();
    first.unmount();
    mount(makeSchedule({ status: "aguardando_autorizacao" }));
    expect(await screen.findByText(/Nada é enviado antes da autorização/u)).toBeInTheDocument();
  });

  it("paginado pelo servidor: 'Página 1 de 2' e a próxima página pede a página 2", async () => {
    listDeliveries.mockResolvedValue(page([makeDelivery()], 21));
    mount();
    expect(await screen.findByText("Página 1 de 2")).toBeInTheDocument();
    listDeliveries.mockResolvedValue(page([makeDelivery({ id: "d-9", occurrenceKey: "2026-11-02T08:00" })], 21, 2));
    await userEvent.setup().click(screen.getByRole("button", { name: "Próxima página" }));
    await waitFor(() => expect(listDeliveries).toHaveBeenLastCalledWith(ID, 2));
    expect(await screen.findByText("02/11/2026 08:00")).toBeInTheDocument();
  });

  it("FIX-F6-W5: perdeu o acesso no meio (403) → a tela mostra o motivo do servidor, não 'algo deu errado do nosso lado'", async () => {
    listDeliveries.mockRejectedValueOnce(new ApiError({ code: "forbidden", httpStatus: 403, message: "O seu perfil não vê relatórios. Peça acesso a quem administra a empresa." }));
    mount();
    expect(await screen.findByText("Não foi possível carregar as entregas")).toBeInTheDocument();
    expect(screen.getByText("O seu perfil não vê relatórios. Peça acesso a quem administra a empresa.")).toBeInTheDocument();
  });
  it("erro ao ler as entregas: mensagem com 'Tentar de novo', nunca lista vazia", async () => {
    listDeliveries.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    mount();
    expect(await screen.findByText("Não foi possível carregar as entregas")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma entrega ainda")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Entregas" })).toBeInTheDocument();
  });

  it("pessoa que não está mais na lista aparece como 'Pessoa da empresa', nunca com o identificador", async () => {
    listDeliveries.mockResolvedValue(page([makeDelivery({ recipientUserId: "u-desconhecido" })]));
    mount();
    expect(await screen.findByText("Pessoa da empresa")).toBeInTheDocument();
    expect(screen.queryByText("u-desconhecido")).toBeNull();
  });

  it("acessível em 1280 e, em 390 px, cada entrega vira um cartão (sem tabela e sem rolagem lateral)", async () => {
    listDeliveries.mockResolvedValue(page([makeDelivery(), makeDelivery({ id: "d-2", status: "incerta", reason: "reserva_sem_resultado" })]));
    const wide = mount();
    await screen.findByRole("table", { name: "Entregas" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = mount();
    await screen.findAllByText("Incerta");
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(narrow.container);
  });
});
