import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { ComplementaryDialog, type ComplementaryDialogProps } from "./ComplementaryDialog";
import { makeDetail, newDetailFake, type DetailFake } from "./detail-test-support";
import { complementaryHashFor, newReturnsFake, returnRoutes } from "./returns-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let detail: DetailFake;

function renderDialog(extra: Partial<ComplementaryDialogProps> = {}) {
  const props: ComplementaryDialogProps = { open: true, onOpenChange: vi.fn(), document: detail.detail, recipientName: "Padaria Sol", establishmentName: "Matriz", ...extra };
  return renderFiscal(<ComplementaryDialog {...props} />, `/dashboard/fiscal/${detail.detail.id}`);
}

const posts = (suffix: string) => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith(suffix));
const REASON = "Reajuste de preço previsto no contrato SINTETICO.";

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  detail = newDetailFake(makeDetail());
  routeApi(mockedApi, returnRoutes(detail, newReturnsFake()));
});

describe("ComplementaryDialog — nota complementar (F4-E4)", () => {
  it("só aumenta: valor zero não pede prévia; com valor, motivo e item manda o previewHash do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Nota complementar" });
    await user.selectOptions(await within(dialog).findByLabelText("Item que teve o valor a menor"), "linha-1");
    await user.type(within(dialog).getByLabelText(/Motivo do complemento/u), REASON);
    await user.type(within(dialog).getByLabelText("Valor que faltou (R$)"), "0");
    expect(await within(dialog).findByText(/A nota complementar só aumenta valor/u)).toBeInTheDocument();
    expect(posts("/complementary/preview")).toHaveLength(0);

    const amount = within(dialog).getByLabelText("Valor que faltou (R$)");
    await user.clear(amount);
    await user.type(amount, "50,00");
    const summary = await within(dialog).findByRole("group", { name: "Prévia da complementar" });
    expect(await within(summary).findByText(/R\$\s*123,45/u)).toBeInTheDocument();
    expect(within(summary).getByText("Complemento de preço SINTETICO")).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Confirmar complementar" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    await waitFor(() => expect(posts("/complementary")).toHaveLength(1));
    const body = posts("/complementary")[0]![1] as { kind: string; itemId: string; amountCents: number; reason: string; previewHash: string; idempotencyKey: string };
    expect(body).toMatchObject({ kind: "valor", itemId: "linha-1", amountCents: 5000, reason: REASON });
    expect(body.previewHash).toBe(complementaryHashFor({ kind: "valor", itemId: "linha-1", amountCents: 5000, reason: REASON }));
    expect(await within(dialog).findByRole("status", { name: "Resultado da complementar" })).toHaveTextContent(/Nota complementar autorizada/u);
  });

  it("R-27-25: o aviso do servidor de que a complementar não vai sair aparece antes de confirmar", async () => {
    const notice = "Este documento (NF-e) não vai sair pelo DZ23: a data da nota original é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    const post = mockedApi.post.getMockImplementation()!;
    mockedApi.post.mockImplementation(async (...args: Parameters<typeof post>) => {
      const answer = await post(...args) as { data: { preview: { blocked?: true; preview: { warnings: string[] } } } };
      if (String(args[0]).endsWith("/complementary/preview")) Object.assign(answer.data.preview, { blocked: true, preview: { ...answer.data.preview.preview, warnings: [notice] } });
      return answer;
    });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Nota complementar" });
    await user.selectOptions(await within(dialog).findByLabelText("Item que teve o valor a menor"), "linha-1");
    await user.type(within(dialog).getByLabelText(/Motivo do complemento/u), REASON);
    await user.type(within(dialog).getByLabelText("Valor que faltou (R$)"), "50,00");
    expect(within(await within(dialog).findByRole("list", { name: "Avisos" })).getByText(notice)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar complementar" })).not.toBeInTheDocument();
    detail.forced.set(`POST /api/fiscal/v2/documents/${detail.detail.id}/complementary`, () => { throw apiError(409, "FISCAL_RELEASE_BLOCKED", "O complemento ficou guardado em Tarefas.", { taskId: "tarefa-SINTETICA" }); });
    await user.click(within(dialog).getByRole("button", { name: "Guardar e avisar o contador" }));
    expect(await within(dialog).findByRole("status", { name: "Complemento guardado" })).toHaveTextContent("O complemento ficou guardado em Tarefas.");
    expect(within(dialog).getByRole("link", { name: "Abrir Tarefas" })).toHaveAttribute("href", "/tasks");
  });

  it("FIX-O9 (a): emissão recusada por remoção do certificado pendente (details.providerCode) leva a concluir a remoção", async () => {
    const user = userEvent.setup();
    detail.forced.set(`POST /api/fiscal/v2/documents/${detail.detail.id}/complementary`, () => {
      throw apiError(422, "FISCAL_PROVIDER_REJECTED", "A remoção do certificado A1 deste estabelecimento foi pedida e ainda não terminou no emissor fiscal.",
        { providerCode: "CERTIFICADO_REMOCAO_PENDENTE" });
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Nota complementar" });
    await user.selectOptions(await within(dialog).findByLabelText("Item que teve o valor a menor"), "linha-1");
    await user.type(within(dialog).getByLabelText(/Motivo do complemento/u), REASON);
    await user.type(within(dialog).getByLabelText("Valor que faltou (R$)"), "50,00");
    const confirm = within(dialog).getByRole("button", { name: "Confirmar complementar" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("A remoção do certificado está em andamento");
    expect(within(alert).getByRole("link", { name: "Concluir a remoção do certificado" })).toHaveAttribute("href", expect.stringContaining("/dashboard/configuracoes/fiscal"));
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderDialog();
    await screen.findByRole("dialog", { name: "Nota complementar" });
    await screen.findByLabelText("Item que teve o valor a menor");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
