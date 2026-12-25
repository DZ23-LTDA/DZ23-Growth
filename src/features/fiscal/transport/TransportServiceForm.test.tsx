import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { PESSOA_MARIA, PESSOA_PADARIA, makeDoc, renderFiscal } from "../test-utils";
import { TransportServiceForm, type TransportServiceFormProps } from "./TransportServiceForm";
import { NFE_KEY_1, NFE_KEY_2, SERVICE_ID, callsTo, makeService, newTransportFake, settle, transportRoutes, type TransportFake } from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});

const mockedApi = apiMock(api);
let fake: TransportFake;

const NOW = "2026-12-10T15:00:00.000Z";

function renderForm(extra: Partial<TransportServiceFormProps> = {}) {
  const props: TransportServiceFormProps = { open: true, onOpenChange: vi.fn(), defaultKind: "carga", ...extra };
  return { ...renderFiscal(<TransportServiceForm {...props} />), props };
}

const user = () => userEvent.setup({ advanceTimers: () => undefined });
const createCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/transport-services");
const patchCalls = () => mockedApi.patch.mock.calls;

async function fillRequired(dialog: HTMLElement, u: ReturnType<typeof userEvent.setup>) {
  // O servidor ainda está respondendo o estabelecimento e as pessoas: espera as opções chegarem.
  await within(dialog).findByRole("option", { name: "Matriz" });
  await within(dialog).findAllByRole("option", { name: "Maria Souza" });
  await u.type(within(dialog).getByLabelText(/^CFOP/u), "6353");
  await u.type(within(dialog).getByLabelText(/Município de início/u), "5208707");
  await u.type(within(dialog).getByLabelText(/Município de fim/u), "3550308");
  await u.selectOptions(within(dialog).getByLabelText("UF de início"), "GO");
  await u.selectOptions(within(dialog).getByLabelText("UF de fim"), "SP");
  await u.selectOptions(within(dialog).getByLabelText("Remetente"), PESSOA_MARIA);
  await u.selectOptions(within(dialog).getByLabelText("Destinatário"), PESSOA_PADARIA);
  await u.type(within(dialog).getByLabelText("Valor do serviço (R$)"), "1200,00");
  await u.type(within(dialog).getByLabelText("Valor a receber (R$)"), "1200,00");
  await u.type(within(dialog).getByLabelText("Produto predominante"), "ARROZ EM SACOS");
  await u.type(within(dialog).getByLabelText("Valor da carga (R$)"), "8000,00");
  await u.type(within(dialog).getByLabelText("Peso bruto (kg)"), "1500");
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newTransportFake({ services: [] });
  routeApi(mockedApi, transportRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TransportServiceForm — prestação de transporte (F4-M8a)", () => {
  it("cria a prestação com as chaves coladas e uma nota do DZ23, sem nenhum imposto no corpo", async () => {
    fake.fiscal.documents = [makeDoc({ type: "nfe", accessKey: NFE_KEY_2, number: "124", status: "autorizada" })];
    const u = user();
    const { props } = renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    await fillRequired(dialog, u);
    await u.type(within(dialog).getByLabelText(/Chaves das NF-e transportadas/u), NFE_KEY_1);
    // Nota do DZ23: escolhe na lista das NF-e autorizadas e a chave entra no conjunto.
    await u.click(await within(dialog).findByRole("button", { name: /Adicionar NF-e nº 124/u }));
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));

    await waitFor(() => expect(createCalls()).toHaveLength(1));
    const [, body, options] = createCalls()[0]!;
    expect(body).toMatchObject({
      kind: "carga", cfop: "6353", modal: "rodoviario", serviceType: "normal", startUf: "GO", startCityIbge: "5208707", endUf: "SP", endCityIbge: "3550308",
      taker: "remetente", serviceValueCents: 120000, receivableCents: 120000, factDate: "2026-12-10",
      parties: [{ partyId: PESSOA_MARIA, role: "remetente" }, { partyId: PESSOA_PADARIA, role: "destinatario" }],
      cargo: { valueCents: 800000, predominantProduct: "ARROZ EM SACOS", quantities: [{ unit: "01", type: "PESO BRUTO", quantityDec: "1500" }] },
      transportedKeys: [NFE_KEY_1, NFE_KEY_2],
    });
    // O navegador nunca manda imposto: nenhum campo de tributo no corpo.
    expect(Object.keys(body as object).join(",")).not.toMatch(/icms|ibs|cbs|tax|imposto/iu);
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("chave com dígito verificador errado é recusada na tela, antes do servidor", async () => {
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    await fillRequired(dialog, u);
    await u.type(within(dialog).getByLabelText(/Chaves das NF-e transportadas/u), `${NFE_KEY_1.slice(0, 43)}${(Number(NFE_KEY_1[43]) + 1) % 10}`);
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    expect(await within(dialog).findByText(/não é uma chave de NF-e válida/u)).toBeInTheDocument();
    expect(createCalls()).toHaveLength(0);
  });

  it("o servidor recusa a regra do CT-e e a tela mostra o motivo e a fonte", async () => {
    fake.forced.set("POST /api/fiscal/v2/transport-services", () => {
      throw apiError(422, "FISCAL_TRANSPORT_INVALID", "A prestação de transporte tem dado fora da regra do CT-e.", {
        problems: [{ field: "cfop", problem: "CFOP fora da lista do CT-e", source: "MOC CT-e 4.00 Anexo I" }],
      });
    });
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    await fillRequired(dialog, u);
    await u.type(within(dialog).getByLabelText(/Chaves das NF-e transportadas/u), NFE_KEY_1);
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(/CFOP fora da lista do CT-e/u);
    expect(alert).toHaveTextContent(/MOC CT-e 4.00 Anexo I/u);
  });

  it("clique duplo salva uma vez e repetir depois de falha de rede usa a mesma chave", async () => {
    let first = true;
    fake.forced.set("POST /api/fiscal/v2/transport-services", () => {
      if (first) {
        first = false;
        // O servidor demora a responder: o segundo clique do clique duplo chega com o primeiro pedido ainda em andamento.
        return new Promise((_, reject) => setTimeout(() => reject(apiError(503, "AUDIT_WRITE_FAILED", "A trilha não respondeu. Nada foi gravado.")), 60));
      }
      return { success: true, data: { transportService: makeService() } };
    });
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    await fillRequired(dialog, u);
    await u.type(within(dialog).getByLabelText(/Chaves das NF-e transportadas/u), NFE_KEY_1);
    await u.dblClick(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Nada foi gravado/u);
    expect(createCalls()).toHaveLength(1);
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    const keys = createCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it("editar manda só o que mudou, com a versão lida e a chave", async () => {
    fake.services = [makeService()];
    const u = user();
    renderForm({ service: makeService() });
    const dialog = await screen.findByRole("dialog", { name: "Editar prestação de transporte" });
    expect(within(dialog).getByLabelText("Valor do serviço (R$)")).toHaveValue("1.200,00");
    await u.clear(within(dialog).getByLabelText("Valor do serviço (R$)"));
    await u.type(within(dialog).getByLabelText("Valor do serviço (R$)"), "1300,00");
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    const [path, body] = patchCalls()[0]!;
    expect(path).toBe(`/api/fiscal/v2/transport-services/${SERVICE_ID}`);
    expect(body).toMatchObject({ expectedRowVersion: 1, serviceValueCents: 130000 });
    expect((body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(callsTo(fake, "PATCH", /transport-services/u)).toHaveLength(1);
  });

  it("conflito de versão pede para atualizar a tela", async () => {
    fake.forced.set(`PATCH /api/fiscal/v2/transport-services/${SERVICE_ID}`, () => {
      throw apiError(409, "FISCAL_TRANSPORT_CONCURRENT_UPDATE", "A prestação mudou enquanto você editava. Atualize a tela e faça a alteração de novo.");
    });
    const u = user();
    renderForm({ service: makeService() });
    const dialog = await screen.findByRole("dialog", { name: "Editar prestação de transporte" });
    await u.click(within(dialog).getByRole("button", { name: "Salvar prestação" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/mudou enquanto você editava/u);
  });

  it("CT-e OS não tem carga: pede o tipo de serviço e a descrição", async () => {
    renderForm({ defaultKind: "pessoas_valores" });
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    expect(within(dialog).getByLabelText("Serviço do CT-e OS")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Produto predominante")).toBeNull();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Nova prestação de transporte" });
    await within(dialog).findByRole("option", { name: "Matriz" });
    await within(dialog).findAllByRole("option", { name: "Maria Souza" });
    await settle();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
