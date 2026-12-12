import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import {
  CONTRACT_ID, CYCLE_ID, NFGAS_DOC_ID, UNIT_ID, previewHashOf, bindUtilityApi, callsTo, makeDoc, makeReading, makeUtilityPreview, newUtilityFake, settle,
  type UtilityFake,
} from "../utility/utility-test-support";
import { GasPanel } from "./GasPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let fake: UtilityFake;

const READINGS_PATH = `/api/fiscal/v2/gas/units/${UNIT_ID}/readings`;
const readingPosts = () => callsTo(fake, "POST", /\/readings$/u);
const issueCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/documents");
const ORIGIN_ID = `${CONTRACT_ID}:${CYCLE_ID}`;

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newUtilityFake({ preview: makeUtilityPreview("nfgas") });
  fake.fiscal.models = makeModels("industria", "gas_canalizado");
  bindUtilityApi(api, fake);
});

const user = () => userEvent.setup();

async function openReading() {
  await user().click(await screen.findByRole("button", { name: "Lançar leitura" }));
  return screen.findByRole("dialog", { name: "Lançar leitura do medidor" });
}

/** Preenche a leitura do mês (a anterior já vem da última leitura registrada). */
async function fillReading(dialog: HTMLElement, current: string, readOn = "2026-12-10", next = "2027-01-10") {
  const u = user();
  await u.clear(within(dialog).getByLabelText("Leitura atual"));
  await u.type(within(dialog).getByLabelText("Leitura atual"), current);
  fireEvent.change(within(dialog).getByLabelText("Data da leitura"), { target: { value: readOn } });
  fireEvent.change(within(dialog).getByLabelText("Próxima leitura prevista"), { target: { value: next } });
}

describe("GasPanel — unidades, leituras e NFGas do ciclo (F4-M8b)", () => {
  it("lista a unidade consumidora com o medidor e as leituras com o consumo do servidor", async () => {
    renderFiscal(<GasPanel />);
    expect(await screen.findByRole("heading", { name: "Gás canalizado (NFGas)" })).toBeInTheDocument();
    const unit = await screen.findByRole("region", { name: "Unidade UC-77" });
    expect(within(unit).getByText(/MED-0099/u)).toBeInTheDocument();
    const readings = await within(unit).findByRole("list", { name: "Leituras do medidor" });
    // Consumo como o servidor calculou (atual − anterior, 4 casas): a tela só mostra.
    expect(within(readings).getByText(/234,5000/u)).toBeInTheDocument();
    expect(within(readings).getByText(/1\.234,5000/u)).toBeInTheDocument();
  });

  it("estados: carregando, vazio com o caminho do cadastro, erro com Tentar de novo e sem permissão", async () => {
    fake.units = [];
    const first = renderFiscal(<GasPanel />);
    expect(screen.getByText("Carregando as unidades consumidoras…")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma unidade consumidora cadastrada")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir o cadastro das unidades" })).toHaveAttribute("href", expect.stringContaining("#unidades-gas"));
    first.unmount();

    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/gas/units", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [], total: 0 } };
    });
    const second = renderFiscal(<GasPanel />);
    expect(await screen.findByText("Não foi possível carregar as unidades")).toBeInTheDocument();
    failing = false;
    await user().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Nenhuma unidade consumidora cadastrada")).toBeInTheDocument();
    second.unmount();

    fake.forced.set("GET /api/fiscal/v2/gas/units", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite.");
    });
    renderFiscal(<GasPanel />);
    expect(await screen.findByText(/perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("lança a leitura mandando os valores como texto decimal, sem conta no navegador", async () => {
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    // A anterior vem da última leitura registrada, como o servidor a guardou.
    expect(within(dialog).getByLabelText("Leitura anterior")).toHaveValue("1234.5000");
    expect(within(dialog).getByLabelText("Data da leitura anterior")).toHaveValue("2026-11-10");
    await fillReading(dialog, "1300,25");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    await waitFor(() => expect(readingPosts()).toHaveLength(1));
    const call = readingPosts()[0]!;
    expect(call.path).toBe(READINGS_PATH);
    expect(call.body).toMatchObject({
      previousDec: "1234.5000", previousReadOn: "2026-11-10", currentDec: "1300.25", readOn: "2026-12-10", nextReadOn: "2027-01-10", correctionFactorDec: null,
    });
    for (const field of ["previousDec", "currentDec"] as const) expect(typeof (call.body as Record<string, unknown>)[field]).toBe("string");
    const key = (call.body as { idempotencyKey: string }).idempotencyKey;
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect((call.options as { idempotencyKey?: string }).idempotencyKey).toBe(key);
  });

  it("leitura menor que a anterior é recusada na tela com a mensagem do servidor", async () => {
    const message = "A leitura atual é menor que a anterior. Confira o medidor: leitura atual maior ou igual à anterior.";
    fake.forced.set(`POST ${READINGS_PATH}`, () => {
      throw apiError(422, "GAS_READING_BACKWARDS", message);
    });
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await fillReading(dialog, "1200");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
    // O erro aponta o campo da leitura atual (e o foco vai para o aviso).
    expect(within(dialog).getByLabelText("Leitura atual")).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).queryByText(/Leitura registrada/u)).toBeNull();
  });

  it("leitura anterior que não confere mostra a última leitura e oferece usá-la", async () => {
    let first = true;
    fake.forced.set(`POST ${READINGS_PATH}`, () => {
      if (first) {
        first = false;
        throw apiError(422, "GAS_READING_PREVIOUS_MISMATCH", "A leitura anterior informada não é a leitura atual da última leitura registrada desta unidade. Use a última leitura como anterior.", { lastReadOn: "2026-11-10", lastCurrentDec: "1234.5000" });
      }
      return { success: true, data: { reading: makeReading({ id: "rd-2", previousReadOn: "2026-11-10", previousDec: "1234.5000", readOn: "2026-12-10", currentDec: "1300.2500", consumptionDec: "65.7500" }), replayed: false } };
    });
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await user().clear(within(dialog).getByLabelText("Leitura anterior"));
    await user().type(within(dialog).getByLabelText("Leitura anterior"), "999");
    await fillReading(dialog, "1300.25");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByText(/Última leitura registrada: 10\/11\/2026, 1\.234,5000/u)).toBeInTheDocument();
    await user().click(within(dialog).getByRole("button", { name: "Usar a última leitura como anterior" }));
    expect(within(dialog).getByLabelText("Leitura anterior")).toHaveValue("1234.5000");
    expect(within(dialog).getByLabelText("Data da leitura anterior")).toHaveValue("2026-11-10");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    // Só o servidor diz o consumo: a tela mostra o que ele devolveu.
    expect(await within(dialog).findByText(/Leitura registrada/u)).toHaveTextContent("65,7500");
  });

  it("mesma data de leitura (409) aponta o campo Data da leitura", async () => {
    fake.forced.set(`POST ${READINGS_PATH}`, () => {
      throw apiError(409, "GAS_READING_DUPLICATE_DATE", "Já há leitura desta unidade nesta data.");
    });
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await fillReading(dialog, "1300");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Já há leitura desta unidade nesta data.");
    expect(within(dialog).getByLabelText("Data da leitura")).toHaveAttribute("aria-invalid", "true");
  });

  it("chave de envio reusada (409) gera chave nova na próxima tentativa", async () => {
    let first = true;
    fake.forced.set(`POST ${READINGS_PATH}`, () => {
      if (first) {
        first = false;
        throw apiError(409, "GAS_READING_KEY_REUSED", "Esta chave de envio já foi usada para outra leitura. Gere uma chave nova.");
      }
      return { success: true, data: { reading: makeReading({ id: "rd-3", consumptionDec: "10.0000" }), replayed: false } };
    });
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await fillReading(dialog, "1300");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/chave de envio já foi usada/u);
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    await waitFor(() => expect(readingPosts()).toHaveLength(2));
    const keys = readingPosts().map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("campo fora do leiaute (422 GAS_INVALID com o campo) aponta o campo", async () => {
    fake.forced.set(`POST ${READINGS_PATH}`, () => {
      throw apiError(422, "GAS_INVALID", "NFGas: readOn deve ficar depois da leitura anterior e antes da próxima leitura prevista (MOC NFGas 1.00g Anexo I). Nada foi gravado.", { field: "readOn" });
    });
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await fillReading(dialog, "1300");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/readOn deve ficar depois/u);
    expect(within(dialog).getByLabelText("Data da leitura")).toHaveAttribute("aria-invalid", "true");
  });

  it("valor que não é decimal de até 4 casas nem chega ao servidor", async () => {
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    await fillReading(dialog, "12,34567");
    await user().click(within(dialog).getByRole("button", { name: "Registrar leitura" }));
    expect(await within(dialog).findByText(/até 4 casas decimais/u)).toBeInTheDocument();
    expect(readingPosts()).toHaveLength(0);
  });

  it("sem permissão de criar notas o botão de lançar leitura não aparece", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    renderFiscal(<GasPanel />);
    await screen.findByRole("region", { name: "Unidade UC-77" });
    expect(screen.queryByRole("button", { name: "Lançar leitura" })).toBeNull();
  });

  it("prévia da NFGas do ciclo mostra os impostos do servidor e manda o previewHash", async () => {
    renderFiscal(<GasPanel />);
    await user().click(await screen.findByRole("button", { name: "Ver prévia e emitir NFGas" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir NFGas/u });
    expect(await within(dialog).findByText(/ICMS00/u)).toBeInTheDocument();
    await user().click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    expect(issueCalls()[0]![1]).toMatchObject({ type: "nfgas", previewHash: previewHashOf(ORIGIN_ID), origin: { kind: "contrato_ciclo", id: ORIGIN_ID } });
    expect(await within(dialog).findByRole("status", { name: "Situação da nota" })).toHaveTextContent("Processando…");
  });

  it("ciclo sem leitura na competência: mostra a mensagem do servidor e leva ao lançamento", async () => {
    fake.forced.set("POST /api/fiscal/v2/gas/nfgas/preview", () => {
      throw apiError(422, "NFGAS_READING_MISSING", "Não há leitura do medidor na competência do ciclo. Registre a leitura do mês e emita de novo; nada foi enviado.");
    });
    renderFiscal(<GasPanel />);
    await user().click(await screen.findByRole("button", { name: "Ver prévia e emitir NFGas" }));
    const dialog = await screen.findByRole("dialog", { name: /Emitir NFGas/u });
    expect(await within(dialog).findByText(/Não há leitura do medidor na competência/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
  });

  it("a nota ligada ao ciclo aparece com o estado do servidor", async () => {
    fake.fiscal.documents = [makeDoc({ id: NFGAS_DOC_ID, type: "nfgas", number: "5", origin: { kind: "contrato_ciclo", id: ORIGIN_ID } })];
    renderFiscal(<GasPanel />);
    const cycle = await screen.findByRole("listitem", { name: "Ciclo dezembro de 2026" });
    expect(await within(cycle).findByText("Autorizada")).toBeInTheDocument();
    expect(within(cycle).queryByRole("button", { name: "Ver prévia e emitir NFGas" })).toBeNull();
    await settle();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderFiscal(<GasPanel />);
    const dialog = await openReading();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    expect(within(dialog).getByRole("button", { name: "Registrar leitura" })).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });
});
