import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { ACCOUNT_A } from "./reconciliation.fixtures";
import { StatementUpload } from "./StatementUpload";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const mockedApi = apiMock(api);
const STATEMENTS = `/api/finance/bank-accounts/${ACCOUNT_A}/statements`;
const PDF = `${STATEMENTS}/pdf`;

function setup() {
  const onImported = vi.fn();
  const onPdfDraft = vi.fn();
  const onOpenChange = vi.fn();
  const user = userEvent.setup({ applyAccept: false });
  const view = renderWithProviders(
    <StatementUpload open onOpenChange={onOpenChange} bankAccountId={ACCOUNT_A} bankAccountName="Conta principal" onImported={onImported} onPdfDraft={onPdfDraft} />,
  );
  const choose = (file: File) => user.upload(screen.getByLabelText("Arquivo do extrato (OFX, CSV ou PDF)"), file);
  return { user, view, onImported, onPdfDraft, onOpenChange, choose };
}

const file = (name: string, content = "conteudo", type = "application/octet-stream") => new File([content], name, { type });
function sentForm(index = 0): FormData {
  return mockedApi.post.mock.calls[index]![1] as FormData;
}

describe("StatementUpload (F3-I3)", () => {
  beforeEach(() => {
    setViewport(1280);
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === STATEMENTS) return ok({ items: [{ id: "imp-1", source: "ofx", fileName: "extrato.ofx", periodFrom: "2026-12-01", periodTo: "2026-12-05", totalLines: 3, newLines: 3, createdAt: "2026-12-05T14:00:00.000Z" }] });
        throw new Error(`GET inesperado ${path}`);
      },
      post: () => { throw new Error("POST inesperado"); },
    });
  });

  it("OFX entra direto e diz quantos lançamentos entraram", async () => {
    mockedApi.post.mockImplementation(async () => ok({ importId: "imp-2", totalLines: 3, newLines: 2, duplicateLines: 1, reused: false }));
    const { user, choose } = setup();
    await choose(file("extrato.ofx"));
    await user.click(screen.getByRole("button", { name: "Importar extrato" }));
    expect(await screen.findByText("2 lançamentos entraram no extrato (1 já existia e não foi repetido).")).toBeInTheDocument();
    expect(mockedApi.post).toHaveBeenCalledWith(STATEMENTS, expect.any(FormData), expect.objectContaining({ retry: false }));
    expect(sentForm().get("format")).toBe("ofx");
    expect((sentForm().get("file") as File).name).toBe("extrato.ofx");
    expect(screen.getByRole("button", { name: "Ver as linhas para conciliar" })).toBeInTheDocument();
  });

  it("reimportar o mesmo arquivo diz 'já foi importado em DD/MM — nada novo'", async () => {
    mockedApi.post.mockImplementation(async () => ok({ importId: "imp-1", totalLines: 3, newLines: 0, duplicateLines: 3, reused: true }));
    const { user, choose, onImported, onOpenChange } = setup();
    await choose(file("extrato.ofx"));
    await user.click(screen.getByRole("button", { name: "Importar extrato" }));
    expect(await screen.findByText("Este extrato já foi importado em 05/12 — nada novo.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ver as linhas para conciliar" }));
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("arquivo de outro tipo nem sai do navegador", async () => {
    const { choose } = setup();
    await choose(file("extrato.txt"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Tipo de arquivo não aceito");
    expect(mockedApi.post).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Importar extrato" })).toBeDisabled();
  });

  it("PDF vira rascunho e abre a conferência", async () => {
    mockedApi.post.mockImplementation(async () => ok({ batchId: "99999999-0000-4000-8000-000000000001", status: "extraido", reused: false }));
    const { user, choose, onPdfDraft, onOpenChange } = setup();
    await choose(file("extrato.pdf", "%PDF-1.4", "application/pdf"));
    expect(screen.getByText(/O PDF vira um rascunho/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    await waitFor(() => expect(onPdfDraft).toHaveBeenCalledWith("99999999-0000-4000-8000-000000000001"));
    expect(mockedApi.post).toHaveBeenCalledWith(PDF, expect.any(FormData), expect.anything());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("PDF escaneado, com senha ou de leiaute desconhecido: mostra a mensagem do servidor e sugere o OFX", async () => {
    mockedApi.post.mockImplementation(async () => {
      throw apiError(422, "STATEMENT_PDF_NO_TEXT", "Este PDF não tem texto para ler (parece escaneado ou foto). Exporte o extrato direto do internet banking (PDF com texto) ou envie o OFX.");
    });
    const { user, choose } = setup();
    await choose(file("foto.pdf", "%PDF-1.4", "application/pdf"));
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent("parece escaneado ou foto");
    expect(alerta).toHaveTextContent("envie o OFX");
    await user.click(within(alerta).getByRole("button", { name: "Prefiro enviar o OFX" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("foto.pdf")).not.toBeInTheDocument();
  });

  it("FIX-TELAS2 item 3: STATEMENT_PDF_TOO_HEAVY mostra a mensagem do servidor e sugere o OFX", async () => {
    mockedApi.post.mockImplementation(async () => {
      throw apiError(422, "STATEMENT_PDF_TOO_HEAVY", "Este PDF é pesado demais para ler com segurança. Exporte um extrato menor (por período) ou envie o OFX.");
    });
    const { user, choose } = setup();
    await choose(file("gigante.pdf", "%PDF-1.4", "application/pdf"));
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent("Este PDF é pesado demais para ler com segurança");
    expect(within(alerta).getByRole("button", { name: "Prefiro enviar o OFX" })).toBeInTheDocument();
  });

  it("FIX-TELAS3: 503 STATEMENT_PDF_BUSY mostra o aviso de fila cheia e deixa tentar de novo (sem trocar de arquivo)", async () => {
    let attempts = 0;
    mockedApi.post.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw apiError(503, "STATEMENT_PDF_BUSY", "mensagem técnica do servidor");
      return ok({ batchId: "99999999-0000-4000-8000-000000000002", status: "extraido", reused: false });
    });
    const { user, choose, onPdfDraft } = setup();
    await choose(file("extrato.pdf", "%PDF-1.4", "application/pdf"));
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent("Muitos extratos em PDF sendo lidos agora. Aguarde alguns segundos e tente de novo.");
    expect(alerta).not.toHaveTextContent("mensagem técnica");
    expect(within(alerta).queryByRole("button", { name: "Prefiro enviar o OFX" })).not.toBeInTheDocument();
    expect(screen.getByText("extrato.pdf")).toBeInTheDocument();
    await user.click(within(alerta).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(onPdfDraft).toHaveBeenCalledWith("99999999-0000-4000-8000-000000000002"));
    expect(mockedApi.post).toHaveBeenCalledTimes(2);
  });

  it("PDF já importado antes não abre a conferência de novo", async () => {
    mockedApi.post.mockImplementation(async () => ok({ batchId: "b1", status: "importado", reused: true, createdAt: "2026-12-05T14:00:00.000Z", concludedAt: "2026-12-06T14:00:00.000Z" }));
    const { user, choose, onPdfDraft } = setup();
    await choose(file("extrato.pdf", "%PDF-1.4", "application/pdf"));
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    expect(await screen.findByText("Este extrato já foi importado em 06/12 — nada novo.")).toBeInTheDocument();
    expect(onPdfDraft).not.toHaveBeenCalled();
  });

  it("CSV: mapeia as colunas com prévia e manda o mapeamento", async () => {
    mockedApi.post.mockImplementation(async () => ok({ importId: "imp-3", totalLines: 2, newLines: 2, duplicateLines: 0, reused: false }));
    const { user, choose } = setup();
    await choose(file("banco.csv", "Data;Histórico;Valor\r\n05/12/2026;PIX MARIA;350,00\r\n06/12/2026;TARIFA;-10,00\r\n", "text/csv"));
    const previa = await screen.findByRole("table");
    expect(within(previa).getByText("05/12/2026")).toBeInTheDocument();
    expect(within(previa).getByText("+R$ 350,00")).toBeInTheDocument();
    expect(within(previa).getByText("−R$ 10,00")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Importar extrato" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    expect(sentForm().get("format")).toBe("csv");
    expect(JSON.parse(String(sentForm().get("csvMapping")))).toEqual({
      dateColumn: "Data", dateFormat: "DD/MM/AAAA", descriptionColumn: "Histórico", decimal: ",", amountColumn: "Valor",
    });
  });

  it("CSV com coluna errada na prévia não deixa enviar", async () => {
    const { user, choose } = setup();
    await choose(file("banco.csv", "Data;Histórico;Valor\r\n05/12/2026;PIX MARIA;350,00\r\n", "text/csv"));
    await screen.findByRole("table");
    await user.selectOptions(screen.getByLabelText("Formato da data"), "AAAA-MM-DD");
    expect(await screen.findByText(/Na prévia, a linha 1 não saiu como data e valor/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importar extrato" })).toBeDisabled();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { choose } = setup();
    await choose(file("banco.csv", "Data;Histórico;Valor\r\n05/12/2026;PIX MARIA;350,00\r\n", "text/csv"));
    await screen.findByRole("table");
    await expectNoAxeViolations(document.body);
  });
});
