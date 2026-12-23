import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";

import { makePreview, makeSchedule, renderReports } from "./test-utils-envios";

const previewAuthorization = vi.hoisted(() => vi.fn());
const authorizeSchedule = vi.hoisted(() => vi.fn());
vi.mock("./api-schedules", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-schedules")>()), previewAuthorization, authorizeSchedule }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { AuthorizeScheduleDialog } from "./AuthorizeScheduleDialog";

const ID = "11111111-1111-4111-8111-111111111111";
const onClose = vi.fn();
const onAuthorized = vi.fn();
const mount = (schedule = makeSchedule()) => renderReports(<AuthorizeScheduleDialog schedule={schedule} onClose={onClose} onAuthorized={onAuthorized} />);

beforeEach(() => {
  vi.clearAllMocks();
  previewAuthorization.mockResolvedValue(makePreview());
  authorizeSchedule.mockResolvedValue(makeSchedule({ status: "ativo" }));
  setViewport(1280);
});

describe("AuthorizeScheduleDialog — autorização com a prévia (REQ-F6-019)", () => {
  it("mostra o que vai, para quem, com que filtros e quando: as 3 próximas datas em DD/MM/AAAA HH:MM com o fuso da empresa", async () => {
    mount();
    const panel = await screen.findByRole("dialog", { name: "Autorizar envio agendado" });
    expect(await within(panel).findByText("Vendas da semana SINTETICO")).toBeInTheDocument();
    expect(within(panel).getByText("Vendas por canal")).toBeInTheDocument();
    expect(within(panel).getByText("Excel")).toBeInTheDocument();
    expect(within(panel).getByText("Toda segunda-feira às 08:00")).toBeInTheDocument();
    expect(within(panel).getByText("Período: Mês anterior · Canal: Todos os canais · Agrupar por: Canal")).toBeInTheDocument();
    const dates = within(within(panel).getByRole("list", { name: "Próximos envios" })).getAllByRole("listitem").map((item) => item.textContent);
    expect(dates).toEqual(["28/12/2026 08:00", "04/01/2027 08:00", "11/01/2027 08:00"]);
    expect(within(panel).getByText(/Horários no fuso America\/Sao_Paulo/u)).toBeInTheDocument();
    expect(within(panel).getByText("Ana Souza SINTETICO")).toBeInTheDocument();
    expect(within(panel).getByText("Bruno Lima SINTETICO")).toBeInTheDocument();
    expect(within(panel).getByText(/Cada pessoa recebe por e-mail só o nome, o período e o link/u)).toBeInTheDocument();
    expect(previewAuthorization).toHaveBeenCalledWith(ID);
  });

  it("as datas seguem o fuso que o servidor mandou: 11:00 UTC é 07:00 em Manaus", async () => {
    previewAuthorization.mockResolvedValue(makePreview({ frequencia: { tipo: "semanal", diaSemana: 1, diaMes: null, hora: "07:00", fuso: "America/Manaus" } }));
    mount();
    const dates = await screen.findByRole("list", { name: "Próximos envios" });
    expect(within(dates).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["28/12/2026 07:00", "04/01/2027 07:00", "11/01/2027 07:00"]);
    expect(screen.getByText(/Horários no fuso America\/Manaus/u)).toBeInTheDocument();
  });

  it("'Autorizar envio' manda o hash da prévia que a pessoa viu, avisa e fecha", async () => {
    mount();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Autorizar envio" }));
    await waitFor(() => expect(authorizeSchedule).toHaveBeenCalledWith(ID, "a".repeat(64)));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("autorizado")));
    expect(onAuthorized).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("o envio mudou depois da prévia (409): diz 'Confira de novo', refaz a prévia e só autoriza com o hash novo", async () => {
    authorizeSchedule.mockRejectedValueOnce(apiError(409, "REPORT_PREVIEW_STALE", "O envio mudou depois da prévia. Abra a prévia de novo, confira e autorize."));
    previewAuthorization.mockResolvedValueOnce(makePreview()).mockResolvedValueOnce({ ...makePreview({ nome: "Vendas da semana (editado) SINTETICO", versao: 2 }), previewHash: "b".repeat(64) });
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Autorizar envio" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O envio mudou. Confira de novo.");
    expect(await screen.findByText("Vendas da semana (editado) SINTETICO")).toBeInTheDocument();
    expect(previewAuthorization).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Autorizar envio" }));
    await waitFor(() => expect(authorizeSchedule).toHaveBeenLastCalledWith(ID, "b".repeat(64)));
  });

  it("destinatário sem e-mail cadastrado é avisado ('não vai receber') antes de autorizar", async () => {
    previewAuthorization.mockResolvedValue(makePreview({ destinatarios: [{ userId: "u-ana", name: "Ana Souza SINTETICO", temEmail: false }, { userId: "u-bruno", name: null, temEmail: true }] }));
    mount();
    expect(await screen.findByText(/Ana Souza SINTETICO — sem e-mail cadastrado, não vai receber/u)).toBeInTheDocument();
    expect(screen.getByText("Pessoa da empresa")).toBeInTheDocument();
  });

  it("destinatários sem acesso ao relatório: diz quantos não vão receber e o que fazer, marca cada um e deixa autorizar (FIX-REV-B, B7)", async () => {
    const mensagem = "2 de 3 destinatários não vão receber este envio, porque o acesso de hoje não abre este relatório. Se o relatório é privado, compartilhe-o com a empresa antes de autorizar.";
    previewAuthorization.mockResolvedValue(makePreview({
      destinatarios: [
        { userId: "u-ana", name: "Ana Souza SINTETICO", temEmail: true, semAcesso: true },
        { userId: "u-bruno", name: "Bruno Lima SINTETICO", temEmail: false, semAcesso: true },
        { userId: "u-dono", name: "Dona SINTETICO", temEmail: true, semAcesso: false },
      ],
      semAcesso: { quantidade: 2, mensagem },
    }));
    const { container } = mount();
    expect(await screen.findByRole("alert")).toHaveTextContent(mensagem);
    const people = within(screen.getByRole("list", { name: "Quem recebe" })).getAllByRole("listitem").map((item) => item.textContent);
    expect(people).toEqual(["Ana Souza SINTETICO — sem acesso a este relatório, não vai receber", "Bruno Lima SINTETICO — sem acesso a este relatório, não vai receber", "Dona SINTETICO"]);
    expect(screen.getByRole("button", { name: "Autorizar envio" })).toBeEnabled();
    await expectNoAxeViolations(container);
  });

  it("todos têm acesso: nenhum aviso", async () => {
    previewAuthorization.mockResolvedValue(makePreview({ semAcesso: null }));
    mount();
    await screen.findByRole("button", { name: "Autorizar envio" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sem acesso para autorizar (403): mostra a mensagem do servidor e não oferece o botão", async () => {
    previewAuthorization.mockRejectedValue(apiError(403, "ACCESS_OWN_ONLY", "Só o dono e o administrador autorizam envios agendados."));
    mount();
    expect(await screen.findByText("Só o dono e o administrador autorizam envios agendados.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Autorizar envio" })).toBeNull();
  });

  it("falha de rede ao montar a prévia: erro com 'Tentar de novo'", async () => {
    previewAuthorization.mockRejectedValueOnce(new ApiError({ code: "network", message: "x" }));
    mount();
    expect(await screen.findByText("Não foi possível montar o resumo")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("button", { name: "Autorizar envio" })).toBeInTheDocument();
  });

  it("acessível em 1280 e em 390 px", async () => {
    const wide = mount();
    await screen.findByRole("button", { name: "Autorizar envio" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = mount();
    expect((await screen.findByRole("button", { name: "Autorizar envio" })).className).toMatch(/\bh-11\b/u);
    await expectNoAxeViolations(narrow.container);
  });
});
