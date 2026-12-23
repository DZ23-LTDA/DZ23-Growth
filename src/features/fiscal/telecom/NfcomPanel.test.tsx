import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import {
  CONTRACT_ID, CYCLE_ID, FUST_GAP, NFCOM_DOC_ID, bindUtilityApi, callsTo, makeContract, makeDoc, makeUtilityPreview, newUtilityFake, previewHashOf, settle,
  type UtilityFake,
} from "../utility/utility-test-support";
import { NfcomPanel } from "./NfcomPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let fake: UtilityFake;

/** Corpo e opções de cada emissão (`POST /api/fiscal/v2/documents`), na ordem das chamadas. */
const issueCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/documents");
const ORIGIN_ID = `${CONTRACT_ID}:${CYCLE_ID}`;

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newUtilityFake();
  fake.fiscal.models = makeModels("servicos", "telecom");
  bindUtilityApi(api, fake);
});

const user = () => userEvent.setup();

async function openPreview() {
  await user().click(await screen.findByRole("button", { name: "Ver prévia e emitir NFCom" }));
  return screen.findByRole("dialog", { name: /Emitir NFCom/u });
}

describe("NfcomPanel — NFCom do ciclo do contrato (F4-M8b)", () => {
  it("lista os ciclos do contrato e avisa que só a tabela oficial publicada é aceita", async () => {
    renderFiscal(<NfcomPanel />);
    expect(await screen.findByRole("heading", { name: "Fatura de comunicação (NFCom)" })).toBeInTheDocument();
    const cycle = await screen.findByRole("listitem", { name: "Ciclo dezembro de 2026" });
    expect(within(cycle).getByText(/R\$\s*100,00/u)).toBeInTheDocument();
    // Ciclo cancelado não gera nota.
    const cancelled = screen.getByRole("listitem", { name: "Ciclo novembro de 2026" });
    expect(within(cancelled).queryByRole("button", { name: /NFCom/u })).toBeNull();
    expect(screen.getByRole("note", { name: "Tabela de classificação da NFCom" })).toHaveTextContent(/só os códigos da tabela oficial publicada/u);
  });

  it("FIX-O9 (f): a nota de cada ciclo vem do filtro por origem (contrato_ciclo + modelo), não das mais recentes", async () => {
    renderFiscal(<NfcomPanel />);
    await screen.findByRole("listitem", { name: "Ciclo dezembro de 2026" });
    await waitFor(() => expect(callsTo(fake, "GET", /^\/api\/fiscal\/v2\/documents$/u).length).toBeGreaterThan(0));
    const queries = callsTo(fake, "GET", /^\/api\/fiscal\/v2\/documents$/u).map((call) => (call.options as { query?: Record<string, unknown> } | undefined)?.query);
    expect(queries).toContainEqual(expect.objectContaining({ originKind: "contrato_ciclo", originId: ORIGIN_ID, type: "nfcom" }));
    expect(queries.some((query) => query?.limit === 100)).toBe(false);
  });

  it("estados: carregando, vazio com o próximo passo, erro com Tentar de novo e sem permissão", async () => {
    fake.contracts = [];
    const first = renderFiscal(<NfcomPanel />);
    expect(screen.getByText("Carregando os contratos…")).toBeInTheDocument();
    expect(await screen.findByText("Nenhum contrato ativo ainda")).toBeInTheDocument();
    first.unmount();

    let failing = true;
    fake.forced.set("GET /api/sales/contracts", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeContract()], total: 1 } };
    });
    const second = renderFiscal(<NfcomPanel />);
    expect(await screen.findByText("Não foi possível carregar os contratos")).toBeInTheDocument();
    failing = false;
    await user().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("listitem", { name: "Ciclo dezembro de 2026" })).toBeInTheDocument();
    second.unmount();

    fake.forced.set("GET /api/sales/contracts", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite.");
    });
    renderFiscal(<NfcomPanel />);
    expect(await screen.findByText(/perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("prévia da NFCom mostra os impostos do servidor e manda o previewHash ao confirmar", async () => {
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/ICMS00/u)).toBeInTheDocument();
    // Exatamente o que o servidor mandou: 17 % sobre R$ 100,00 = R$ 17,00.
    expect(within(dialog).getByText(/vICMS R\$\s*17,00/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/pICMS 17 %/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Regra da empresa ainda não validada pelo contador/u)).toBeInTheDocument();

    await user().click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    const [, body, options] = issueCalls()[0]!;
    expect(body).toMatchObject({ type: "nfcom", previewHash: previewHashOf(ORIGIN_ID), origin: { kind: "contrato_ciclo", id: ORIGIN_ID } });
    const key = (body as { idempotencyKey: string }).idempotencyKey;
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe(key);
    // O servidor devolveu a nota em processamento: a tela NÃO diz "autorizada".
    expect(await within(dialog).findByRole("status", { name: "Situação da nota" })).toHaveTextContent("Processando…");
    expect(within(dialog).queryByText("Autorizada")).toBeNull();
  });

  it("R-27-25: NFCom que a trava vai recusar mostra o aviso e não oferece a confirmação", async () => {
    const notice = "Este documento (NFCom) não vai sair pelo DZ23: a data da operação é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    fake.preview = { ...fake.preview, blocked: true, warnings: [notice] };
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(notice)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar e emitir" })).toBeDisabled();
  });

  it("só afirma autorizada quando a resposta traz a nota autorizada", async () => {
    fake.afterIssue = (type, originId) => makeDoc({ id: NFCOM_DOC_ID, type: type as "nfcom", status: "autorizada", number: "31", origin: { kind: "contrato_ciclo", id: originId } });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    expect(await within(dialog).findByText("Autorizada")).toBeInTheDocument();
  });

  it("prévia da NFCom mostra a lacuna do FUST quando exigido e não deixa emitir", async () => {
    fake.forced.set("POST /api/fiscal/v2/telecom/nfcom/preview", () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "O cálculo recusou.", { gaps: [FUST_GAP], items: [{ itemId: "item-1", missing: [FUST_GAP.message] }] });
    });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/FUST e FUNTTEL aguardando ato oficial/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/nada a corrigir aqui/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
    expect(issueCalls()).toHaveLength(0);
  });

  it("cClass fora da tabela oficial mostra o motivo e leva ao perfil do serviço", async () => {
    const gap = { code: "TAX_CODE_NOT_IN_TABLE", itemId: "item-1", taxKind: null, message: "O cClass 9999999 do serviço Internet 300 Mega não está na tabela oficial da NFCom. Escolha um código da tabela." };
    fake.forced.set("POST /api/fiscal/v2/telecom/nfcom/preview", () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "O cálculo recusou.", { gaps: [gap] });
    });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/cClass 9999999/u)).toBeInTheDocument();
    const link = within(dialog).getByRole("link", { name: "Abrir o perfil dos serviços (cClass)" });
    expect(link).toHaveAttribute("href", expect.stringContaining("#perfis-nfcom"));
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
  });

  it("assinante ou perfil sem cadastro: mostra a mensagem do servidor e o caminho do cadastro", async () => {
    fake.forced.set("POST /api/fiscal/v2/telecom/nfcom/preview", () => {
      throw apiError(422, "NFCOM_SUBSCRIBER_MISSING", "O contrato não tem o assinante da NFCom cadastrado. Cadastre em Configurações fiscais › Comunicação; nada foi enviado.");
    });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/não tem o assinante da NFCom cadastrado/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Abrir os assinantes da NFCom" })).toHaveAttribute("href", expect.stringContaining("#assinantes-nfcom"));
  });

  it("prévia vencida refaz a prévia e pede a confirmação de novo, com chave nova", async () => {
    // FIX-O9 (28): o servidor falso confere o previewHash — o ciclo muda depois da prévia (hash novo) e a 1ª emissão volta 409.
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    await within(dialog).findByRole("button", { name: "Confirmar e emitir" });
    fake.preview = { ...fake.preview, previewHash: "b".repeat(64) };
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    await user().click(await within(dialog).findByRole("button", { name: "Abrir a prévia de novo" }));
    await waitFor(() => expect(callsTo(fake, "POST", /nfcom\/preview$/u)).toHaveLength(2));
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(2));
    const keys = issueCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(issueCalls().map((call) => (call[1] as { previewHash: string }).previewHash)).toEqual([previewHashOf(ORIGIN_ID), previewHashOf(ORIGIN_ID, "b".repeat(64))]);
  });

  it("clique duplo em Confirmar e emitir manda uma emissão só", async () => {
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    const confirm = await within(dialog).findByRole("button", { name: "Confirmar e emitir" });
    await user().dblClick(confirm);
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    await settle();
    expect(issueCalls()).toHaveLength(1);
  });

  it("sem permissão de criar notas a prévia não é oferecida; a nota ligada ao ciclo aparece", async () => {
    accessState.options = { denyActions: [["fiscal", "create"]] };
    fake.fiscal.documents = [makeDoc({ id: NFCOM_DOC_ID, type: "nfcom", number: "31", origin: { kind: "contrato_ciclo", id: ORIGIN_ID } })];
    renderFiscal(<NfcomPanel />);
    const cycle = await screen.findByRole("listitem", { name: "Ciclo dezembro de 2026" });
    expect(await within(cycle).findByText("Autorizada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ver prévia e emitir NFCom" })).toBeNull();
  });

  it("mostra o selo de simulação quando o emissor está em simulação", async () => {
    fake.fiscal.models = makeModels("servicos", "telecom", { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(within(dialog).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    fake.preview = makeUtilityPreview("nfcom");
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    await within(dialog).findByText(/ICMS00/u);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
