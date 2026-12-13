import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, setViewport } from "@/test/parties";
import { FiscalSettingsPage } from "@/pages/settings/FiscalSettingsPage";

import { bindSettingsApi, newSettingsFake, type FakeSettings } from "../settings-test-support";
import { makeModels, renderFiscal } from "../../test-utils";
import {
  CONTRACT_2_ID, CONTRACT_ID, PRODUCT_2_ID, PRODUCT_ID, bindUtilityOver, callsTo, makeContract, makeContractDetail, makeProfile, makeSubscriber, newUtilityFake, settle,
  type UtilityFake,
} from "../../utility/utility-test-support";
import { TELECOM_SETTINGS_SECTIONS } from "../settings-sections";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: build } = await import("@/test/access");
  return { useAccess: () => build(mocks.access.options) };
});

const settingsApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
const mockedApi = apiMock(api);
let fake: FakeSettings;
let utility: UtilityFake;

function bind() {
  bindSettingsApi(settingsApi, fake);
  bindUtilityOver(api, utility);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  utility = newUtilityFake({
    contracts: [makeContract(), makeContract({ id: CONTRACT_2_ID, number: 13 })],
    details: new Map([[CONTRACT_ID, makeContractDetail()]]),
  });
});

const user = () => userEvent.setup();
const render = () => renderFiscal(<FiscalSettingsPage />, "/dashboard/configuracoes/fiscal");
const putCalls = () => callsTo(utility, "PUT", /\/telecom\//u);

describe("Configurações › Fiscal — NFCom: perfil dos serviços e assinantes (F4-M8b, DEC-63)", () => {
  it("o ramo de telecom vê o perfil dos serviços e os assinantes; a junção está no registro", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    expect(await within(profiles).findByText("Internet 300 Mega")).toBeInTheDocument();
    expect(within(profiles).getByText(/cClass 0100101/u)).toBeInTheDocument();
    const subscribers = await screen.findByRole("region", { name: "NFCom — assinantes dos contratos" });
    expect(await within(subscribers).findByText(/A-1001/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mostrar o cadastro da NFCom" })).toBeNull();
    expect(TELECOM_SETTINGS_SECTIONS.map((section) => section.id)).toEqual(["perfis-nfcom", "assinantes-nfcom"]);
  });

  it("comércio não vê a NFCom: só o aviso, e nada é consultado até a pessoa pedir", async () => {
    fake.models = makeModels("comercio");
    bind();
    const u = user();
    render();
    const button = await screen.findByRole("button", { name: "Mostrar o cadastro da NFCom" });
    expect(screen.queryByRole("region", { name: "NFCom — perfil dos serviços" })).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).startsWith("/api/fiscal/v2/telecom/"))).toBe(false);
    await u.click(button);
    expect(await screen.findByRole("region", { name: "NFCom — perfil dos serviços" })).toBeInTheDocument();
  });

  it("avisa que hoje só os códigos da tabela oficial publicada são aceitos no cClass", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    expect(await within(profiles).findByRole("note", { name: "Tabela de classificação da NFCom" })).toHaveTextContent(/Hoje só os códigos da tabela oficial publicada são aceitos/u);
  });

  it("grava o perfil do serviço com o cClass da tabela, a unidade e as marcas, mandando a versão lida", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    const u = user();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    await u.click(await within(profiles).findByRole("button", { name: "Editar o perfil de Internet 300 Mega" }));
    const cClass = within(profiles).getByLabelText(/Classificação do item da NFCom/u);
    expect(cClass).toHaveValue("0100101");
    await u.click(within(profiles).getByLabelText("Serviço exclusivamente pré-pago"));
    await u.selectOptions(within(profiles).getByLabelText("Unidade de medida"), "3");
    await u.click(within(profiles).getByLabelText("O item tem FUST/FUNTTEL destacado"));
    await u.click(within(profiles).getByRole("button", { name: "Salvar perfil" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    const call = putCalls()[0]!;
    expect(call.path).toBe(`/api/fiscal/v2/telecom/product-profiles/${PRODUCT_ID}`);
    expect(call.body).toMatchObject({ cClass: "0100101", prepaid: true, unit: "3", fustFunttel: true, expectedRowVersion: 1 });
    expect(await within(profiles).findByRole("status")).toHaveTextContent(/Perfil salvo/u);
  });

  it("serviço novo grava sem versão; cClass fora do formato nem chega ao servidor", async () => {
    fake.models = makeModels("servicos", "telecom");
    utility.profiles = [];
    bind();
    const u = user();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    await u.click(await within(profiles).findByRole("button", { name: "Cadastrar o perfil de Gás canalizado" }));
    await u.type(within(profiles).getByLabelText(/Classificação do item da NFCom/u), "12");
    await u.click(within(profiles).getByRole("button", { name: "Salvar perfil" }));
    expect(await within(profiles).findByText(/cClass tem 7 dígitos/u)).toBeInTheDocument();
    expect(putCalls()).toHaveLength(0);
    await u.clear(within(profiles).getByLabelText(/Classificação do item da NFCom/u));
    await u.type(within(profiles).getByLabelText(/Classificação do item da NFCom/u), "0100101");
    await u.click(within(profiles).getByRole("button", { name: "Salvar perfil" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.path).toBe(`/api/fiscal/v2/telecom/product-profiles/${PRODUCT_2_ID}`);
    expect(putCalls()[0]!.body).not.toHaveProperty("expectedRowVersion");
  });

  it("versão desatualizada (409) recarrega o cadastro e avisa", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    let conflict = true;
    utility.forced.set(`PUT /api/fiscal/v2/telecom/product-profiles/${PRODUCT_ID}`, () => {
      if (conflict) {
        conflict = false;
        utility.profiles = [makeProfile({ cClass: "0100102", rowVersion: 2 })];
        throw apiError(409, "NFCOM_VERSION_CONFLICT", "O cadastro mudou desde que você abriu. Abra de novo e repita a alteração.", { currentRowVersion: 2 });
      }
      return { success: true, data: { profile: makeProfile({ rowVersion: 3 }), created: false } };
    });
    const u = user();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    await u.click(await within(profiles).findByRole("button", { name: "Editar o perfil de Internet 300 Mega" }));
    await u.click(within(profiles).getByRole("button", { name: "Salvar perfil" }));
    expect(await within(profiles).findByRole("alert")).toHaveTextContent(/O cadastro mudou desde que você abriu/u);
    // O cadastro foi lido de novo: o cClass novo aparece na lista e o formulário fechou para ser aberto com a versão nova.
    expect(await within(profiles).findByText(/cClass 0100102/u)).toBeInTheDocument();
    expect(callsTo(utility, "GET", /product-profiles$/u).length).toBeGreaterThanOrEqual(2);
    await u.click(within(profiles).getByRole("button", { name: "Editar o perfil de Internet 300 Mega" }));
    expect(within(profiles).getByLabelText(/Classificação do item da NFCom/u)).toHaveValue("0100102");
  });

  it("grava o assinante do contrato (sem versão, por ser novo)", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    const u = user();
    render();
    const subscribers = await screen.findByRole("region", { name: "NFCom — assinantes dos contratos" });
    await u.click(await within(subscribers).findByRole("button", { name: "Cadastrar assinante" }));
    await u.selectOptions(await within(subscribers).findByLabelText("Contrato do assinante"), CONTRACT_2_ID);
    await u.type(within(subscribers).getByLabelText("Código do assinante"), "B-2002");
    await u.selectOptions(within(subscribers).getByLabelText("Tipo de assinante"), "2");
    await u.selectOptions(within(subscribers).getByLabelText("Tipo de serviço"), "4");
    await u.type(within(subscribers).getByLabelText(/Município da instalação/u), "5208707");
    await u.click(within(subscribers).getByRole("button", { name: "Salvar assinante" }));
    await waitFor(() => expect(putCalls().filter((call) => /subscribers/u.test(call.path))).toHaveLength(1));
    const call = putCalls().find((item) => /subscribers/u.test(item.path))!;
    expect(call.path).toBe(`/api/fiscal/v2/telecom/subscribers/${CONTRACT_2_ID}`);
    expect(call.body).toMatchObject({ subscriberCode: "B-2002", subscriberType: "2", serviceType: "4", serviceAddressCityIbge: "5208707" });
    expect(call.body).not.toHaveProperty("expectedRowVersion");
    expect(await within(subscribers).findByRole("status")).toHaveTextContent(/Assinante salvo/u);
  });

  it("FIX-O9 (15): contratos que não carregam mostram o aviso com Tentar de novo no lugar do formulário", async () => {
    fake.models = makeModels("servicos", "telecom");
    utility.forced.set("GET /api/sales/contracts", () => { throw apiError(500, "Falha ao ler os contratos.", "SALES_UNAVAILABLE"); });
    bind();
    const u = user();
    render();
    const subscribers = await screen.findByRole("region", { name: "NFCom — assinantes dos contratos" });
    await u.click(await within(subscribers).findByRole("button", { name: "Cadastrar assinante" }));
    expect(await within(subscribers).findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(within(subscribers).queryByRole("form", { name: "Assinante da NFCom" })).toBeNull();
    utility.forced.delete("GET /api/sales/contracts");
    await u.click(within(subscribers).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(subscribers).findByRole("form", { name: "Assinante da NFCom" })).toBeInTheDocument();
  });

  it("assinante com versão desatualizada (409) recarrega o cadastro e avisa", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    utility.forced.set(`PUT /api/fiscal/v2/telecom/subscribers/${CONTRACT_ID}`, () => {
      utility.subscribers = [makeSubscriber({ subscriberCode: "A-2002", rowVersion: 2 })];
      throw apiError(409, "NFCOM_VERSION_CONFLICT", "O cadastro mudou desde que você abriu. Abra de novo e repita a alteração.", { currentRowVersion: 2 });
    });
    const u = user();
    render();
    const subscribers = await screen.findByRole("region", { name: "NFCom — assinantes dos contratos" });
    await u.click(await within(subscribers).findByRole("button", { name: /Editar o assinante de Contrato nº 12/u }));
    await u.click(within(subscribers).getByRole("button", { name: "Salvar assinante" }));
    expect(await within(subscribers).findByRole("alert")).toHaveTextContent(/O cadastro mudou desde que você abriu/u);
    expect(await within(subscribers).findByText(/A-2002/u)).toBeInTheDocument();
    expect(putCalls().filter((call) => /subscribers/u.test(call.path))[0]!.body).toMatchObject({ expectedRowVersion: 1 });
  });

  it("estados: erro com Tentar de novo e sem permissão para editar", async () => {
    fake.models = makeModels("servicos", "telecom");
    bind();
    let failing = true;
    utility.forced.set("GET /api/fiscal/v2/telecom/product-profiles", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeProfile()], total: 1 } };
    });
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    expect(await within(profiles).findByText("Não foi possível carregar")).toBeInTheDocument();
    failing = false;
    await user().click(within(profiles).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(profiles).findByText("Internet 300 Mega")).toBeInTheDocument();
  });

  it("quem só vê não edita: sem botões de gravar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    fake.models = makeModels("servicos", "telecom");
    bind();
    render();
    const profiles = await screen.findByRole("region", { name: "NFCom — perfil dos serviços" });
    await within(profiles).findByText("Internet 300 Mega");
    expect(within(profiles).queryByRole("button", { name: /Editar o perfil/u })).toBeNull();
    expect(within(profiles).getByText(/Só quem pode editar as configurações fiscais/u)).toBeInTheDocument();
    await settle();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    fake.models = makeModels("servicos", "telecom");
    utility.subscribers = [makeSubscriber()];
    bind();
    render();
    await screen.findByRole("region", { name: "NFCom — assinantes dos contratos" });
    await screen.findByText(/A-1001/u);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
