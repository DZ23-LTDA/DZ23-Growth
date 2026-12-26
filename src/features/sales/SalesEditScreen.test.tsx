import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { callsTo, newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { makeDoc } from "./g5-test-utils";
import { SalesEditScreen } from "./SalesEditScreen";
import { renderSales } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const PATH = "/api/sales/documents/doc-orc-1";
const CHANGED = "Este orçamento mudou depois que você abriu a tela. Quem mudou: outra pessoa da empresa. Nada foi gravado.";
let server: FakeSalesServer;
const onSaved = vi.fn();
const onCancel = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  server = newServer({ docs: [makeDoc()] });
  routeApi(apiMock(api), salesRoutes(server));
});

const patches = () => callsTo(server, "PATCH", /documents/u).map((call) => call.body as Record<string, unknown>);

async function open() {
  const view = renderSales(<SalesEditScreen documentId="doc-orc-1" onSaved={onSaved} onCancel={onCancel} />);
  return { ...view, form: await screen.findByRole("form") };
}

async function changePrice(user: UserEvent, form: HTMLElement, price = "12,00") {
  await preencher(user, within(form).getByLabelText("Preço unitário do item 1"), price);
}

/** Outra pessoa mudou o preço para R$ 20,00 enquanto a tela estava aberta. */
function changedByOther(over: Parameters<typeof makeDoc>[0] = {}) {
  const [line] = makeDoc().items;
  server.docs = [makeDoc({ version: "v2", items: [{ ...line!, unitPriceCents: 2000, lineTotalCents: 6000 }], totals: { ...makeDoc().totals, itemsCents: 6000, totalCents: 6000 }, ...over })];
  server.overrides.set(`PATCH ${PATH}`, () => { throw apiError(409, "SALES_DOCUMENT_CHANGED", CHANGED); });
}

describe("editar orçamento com tela velha (FIX-REV-E)", () => {
  it("mudou só a observação: nenhum valor vai, só o que mudou e a versão lida", async () => {
    const user = userEvent.setup();
    const { form } = await open();
    await preencher(user, within(form).getByLabelText("Observações"), "Entregar cedo");
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({ notes: "Entregar cedo", version: "v1" });
  });

  it("409: mostra Agora ao lado de Você digitou, guarda o digitado e só grava por decisão da pessoa, com a versão nova", async () => {
    const user = userEvent.setup();
    const { form } = await open();
    await changePrice(user, form);
    changedByOther();
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    const aviso = await within(form).findByRole("alert");
    expect(aviso).toHaveTextContent(CHANGED);
    expect(within(aviso).getByRole("list", { name: "O que está diferente" })).toHaveTextContent(/Total\. Agora: R\$\s60,00\. Você digitou: R\$\s36,00\./u);
    expect(within(form).getByLabelText("Preço unitário do item 1")).toHaveValue("12,00");
    expect(onSaved).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    await expectNoAxeViolations(form);
    server.overrides.clear();
    await user.click(within(aviso).getByRole("button", { name: "Salvar com o que eu digitei" }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toMatchObject({ version: "v2", items: [expect.objectContaining({ unitPriceCents: 1200 })] });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("doc-orc-1"));
  });

  it("R-R27-B6-04: preço novo do serviço sem conta exata: avisa antes de gravar, e confirmar manda o total conferido", async () => {
    server.overrides.set(`PATCH ${PATH}`, () => { throw apiError(409, "SALES_TOTAL_CHANGED", "Confira o total com o cliente antes de confirmar.", { agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 }); });
    const user = userEvent.setup();
    const { form } = await open();
    await changePrice(user, form);
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    const confirmar = await screen.findByRole("button", { name: /^Confirmar por R\$\s31,99$/u });
    expect(screen.getByText("Ajuste de centavo da nota").nextElementSibling).toHaveTextContent(/-R\$\s0,01/u);
    expect(onSaved).not.toHaveBeenCalled();
    server.overrides.clear();
    await user.click(confirmar);
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[0]).not.toHaveProperty("expectedTotalCents");
    expect(patches()[1]).toMatchObject({ version: "v1", expectedTotalCents: 3_199 });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("doc-orc-1"));
  });

  it("Ficar com o atual recomeça do documento de agora, sem gravar", async () => {
    const user = userEvent.setup();
    const { form } = await open();
    await changePrice(user, form);
    changedByOther();
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    await user.click(await screen.findByRole("button", { name: "Ficar com o atual" }));
    await waitFor(() => expect(screen.getByLabelText("Preço unitário do item 1")).toHaveValue("20,00"));
    expect(patches()).toHaveLength(1);
  });

  it("virou venda no meio: diz que não edita mais e o digitado não foi gravado; só resta voltar", async () => {
    const user = userEvent.setup();
    const { form } = await open();
    await changePrice(user, form);
    changedByOther({ status: "convertido" });
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    const aviso = await within(form).findByRole("alert");
    expect(aviso).toHaveTextContent("Este documento não pode mais ser editado. O que você digitou não foi gravado.");
    expect(within(aviso).queryByRole("button", { name: "Salvar com o que eu digitei" })).toBeNull();
    await user.click(within(aviso).getByRole("button", { name: "Voltar para o documento" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("a consulta se atualiza sozinha durante a edição: o digitado fica e vai a versão de quando a pessoa abriu", async () => {
    const user = userEvent.setup();
    const { client, form } = await open();
    await changePrice(user, form);
    changedByOther();
    await act(() => client.refetchQueries());
    expect(screen.getByLabelText("Preço unitário do item 1")).toHaveValue("12,00");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ version: "v1" });
  });

  it("orçamento aprovado avisa antes; ao mudar o valor, diz que voltou a aguardar a aprovação", async () => {
    server.docs = [makeDoc({ status: "aprovado" })];
    server.overrides.set(`PATCH ${PATH}`, () => ({ success: true, data: makeDoc({ status: "enviado", version: "v2" }) }));
    const user = userEvent.setup();
    const { form } = await open();
    expect(within(form).getByText(/O cliente já aprovou este orçamento\. Se você mudar itens, valores, parcelas ou o cliente, ele volta a aguardar a aprovação/u)).toBeInTheDocument();
    await changePrice(user, form);
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("voltou a aguardar a aprovação do cliente"), expect.anything()));
  });
});
