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
  CONTRACT_2_ID, CONTRACT_ID, PRODUCT_2_ID, PRODUCT_ID, bindUtilityOver, callsTo, makeContract, makeContractDetail, makeUnit, newUtilityFake, type UtilityFake,
} from "../../utility/utility-test-support";
import { GAS_SETTINGS_SECTIONS } from "../settings-sections";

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
const putCalls = () => callsTo(utility, "PUT", /\/gas\//u);

describe("Configurações › Fiscal — NFGás: unidades consumidoras e medidores (F4-M8b, DEC-63)", () => {
  it("o ramo de gás canalizado vê as unidades e os medidores; a junção está no registro", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    bind();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    const unit = await within(section).findByRole("listitem", { name: "Unidade UC-77" });
    expect(within(unit).getByText(/MED-0099/u)).toBeInTheDocument();
    expect(within(unit).getByText(/Medidor · diafragma/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mostrar o cadastro da NFGás" })).toBeNull();
    expect(GAS_SETTINGS_SECTIONS.map((item) => item.id)).toEqual(["unidades-gas"]);
  });

  it("comércio não vê o gás: só o aviso, e nada é consultado até a pessoa pedir", async () => {
    fake.models = makeModels("comercio");
    bind();
    const u = user();
    render();
    const button = await screen.findByRole("button", { name: "Mostrar o cadastro da NFGás" });
    expect(screen.queryByRole("region", { name: "NFGás — unidades consumidoras e medidores" })).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).startsWith("/api/fiscal/v2/gas/"))).toBe(false);
    await u.click(button);
    expect(await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" })).toBeInTheDocument();
  });

  it("FIX-O9 (15): contratos ou serviços que não carregam mostram o aviso com Tentar de novo, e o Salvar espera a lista", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    utility.forced.set("GET /api/sales/contracts", () => { throw apiError(500, "Falha ao ler os contratos.", "SALES_UNAVAILABLE"); });
    utility.forced.set("GET /api/catalog/items", () => { throw apiError(500, "Falha ao ler os serviços.", "CATALOG_UNAVAILABLE"); });
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Cadastrar unidade" }));
    expect(await within(section).findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(within(section).queryByRole("form", { name: "Unidade consumidora de gás" })).toBeNull();
    utility.forced.delete("GET /api/sales/contracts");
    await u.click(within(section).getByRole("button", { name: "Tentar de novo" }));
    const form = await within(section).findByRole("form", { name: "Unidade consumidora de gás" });
    expect(await within(form).findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Salvar unidade" })).toBeDisabled();
    utility.forced.delete("GET /api/catalog/items");
    await u.click(within(form).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(within(form).getByRole("button", { name: "Salvar unidade" })).toBeEnabled());
  });

  it("grava a unidade do contrato com o medidor e manda a versão ao alterar", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Editar a unidade UC-77" }));
    expect(within(section).getByLabelText("Código da unidade")).toHaveValue("UC-77");
    await u.clear(within(section).getByLabelText("Número de série do medidor"));
    await u.type(within(section).getByLabelText("Número de série do medidor"), "MED-0100");
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    const call = putCalls()[0]!;
    expect(call.path).toBe(`/api/fiscal/v2/gas/contracts/${CONTRACT_ID}/unit`);
    expect(call.body).toMatchObject({
      productId: PRODUCT_2_ID, unitCode: "UC-77", installationType: "1", consumptionClass: "01", classDescription: null, serviceAddressCityIbge: "5208707", cClass: "0200101",
      meter: { equipmentType: "1", meterType: "3", serial: "MED-0100" }, expectedRowVersion: 1,
    });
    expect(await within(section).findByRole("status")).toHaveTextContent(/Unidade salva/u);
  });

  // F4-M9 (achado no navegador): a NFGas exige a origem da mercadoria do item (det.imposto.orig, MOC NFGas 1.00g), que só o
  // PRODUTO tem no cadastro; a unidade listava só serviços e nenhuma NFGas podia ser montada.
  it("a unidade fatura um PRODUTO do catálogo (mercadoria, com a origem que a NFGas exige), não um serviço", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    utility.units = [];
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Cadastrar unidade" }));
    expect(await within(section).findByLabelText("Produto do gás (mercadoria)")).toBeInTheDocument();
    expect(within(section).queryByLabelText("Serviço do gás")).toBeNull();
    await waitFor(() => expect(callsTo(utility, "GET", /^\/api\/catalog\/items$/u).length).toBeGreaterThan(0));
    const catalog = callsTo(utility, "GET", /^\/api\/catalog\/items$/u).map((call) => JSON.stringify(call.options ?? {}));
    expect(catalog.some((options) => options.includes('"type":"produto"'))).toBe(true);
    expect(catalog.some((options) => options.includes('"type":"servico"'))).toBe(false);
  });

  // FIX-O15 (8b): sem produto cadastrado, o seletor vazio não diz o que fazer — a tela explica e leva a Produtos.
  it("sem produto no catálogo, a tela diz o que fazer (cadastrar o produto do gás em Produtos, com NCM e origem) em vez do seletor vazio", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    utility.units = [];
    utility.products = [];
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Cadastrar unidade" }));
    const form = await within(section).findByRole("form", { name: "Unidade consumidora de gás" });
    expect(await within(form).findByText("Nenhum produto cadastrado para o gás")).toBeInTheDocument();
    expect(within(form).getByText(/Cadastre o produto do gás em Produtos, com o NCM e a origem da mercadoria/u)).toBeInTheDocument();
    expect(within(form).getByRole("link", { name: "Ir para Produtos" })).toHaveAttribute("href", "/dashboard/produtos");
    expect(within(form).queryByLabelText("Produto do gás (mercadoria)")).toBeNull();
    expect(within(form).getByRole("button", { name: "Salvar unidade" })).toBeDisabled();
  });

  // FIX-O15 (8c): a lista traz só os 100 primeiros produtos; o produto da unidade em edição tem de aparecer mesmo fora dela.
  it("o produto atual da unidade aparece no seletor mesmo fora da primeira página (lido pelo id) e vai no PUT", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    utility.products = [{ id: PRODUCT_ID, name: "Internet 300 Mega", type: "produto" }];
    utility.forced.set(`GET /api/catalog/items/${PRODUCT_2_ID}`, () => ({ success: true, data: { item: { id: PRODUCT_2_ID, name: "Gás natural GN-SINTETICO", type: "produto", active: true }, warnings: [] } }));
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Editar a unidade UC-77" }));
    const select = within(section).getByLabelText("Produto do gás (mercadoria)");
    expect(await within(select).findByRole("option", { name: "Gás natural GN-SINTETICO" })).toBeInTheDocument();
    expect(select).toHaveValue(PRODUCT_2_ID);
    expect(callsTo(utility, "GET", new RegExp(`^/api/catalog/items/${PRODUCT_2_ID}$`, "u"))).toHaveLength(1);
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toMatchObject({ productId: PRODUCT_2_ID, expectedRowVersion: 1 });
  });

  it("medidor exige o tipo (regra 520), conversor não tem tipo (521) e a classe 99 pede a descrição (522)", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    utility.units = [];
    bind();
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Cadastrar unidade" }));
    await u.selectOptions(await within(section).findByLabelText("Contrato da unidade"), CONTRACT_2_ID);
    await u.selectOptions(within(section).getByLabelText("Produto do gás (mercadoria)"), PRODUCT_2_ID);
    await u.type(within(section).getByLabelText("Código da unidade"), "UC-80");
    await u.type(within(section).getByLabelText(/Município da instalação/u), "5208707");
    await u.type(within(section).getByLabelText(/Classificação do item \(cClass\)/u), "0200101");
    await u.type(within(section).getByLabelText("Número de série do medidor"), "MED-1");
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    expect(await within(section).findByText("Escolha o tipo do medidor.")).toBeInTheDocument();
    // Trocar para conversor esconde o tipo do medidor.
    await u.selectOptions(within(section).getByLabelText("Equipamento"), "2");
    expect(within(section).queryByLabelText("Tipo do medidor")).toBeNull();
    await u.selectOptions(within(section).getByLabelText("Classe de consumo"), "99");
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    expect(await within(section).findByText("Descreva a classe de consumo.")).toBeInTheDocument();
    expect(putCalls()).toHaveLength(0);
    await u.type(within(section).getByLabelText("Descrição da classe"), "Hotel");
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toMatchObject({ consumptionClass: "99", classDescription: "Hotel", meter: { equipmentType: "2", meterType: null, serial: "MED-1" } });
    expect(putCalls()[0]!.body).not.toHaveProperty("expectedRowVersion");
  });

  it("versão desatualizada (409) recarrega a unidade e avisa", async () => {
    fake.models = makeModels("industria", "gas_canalizado");
    bind();
    let conflict = true;
    utility.forced.set(`PUT /api/fiscal/v2/gas/contracts/${CONTRACT_ID}/unit`, () => {
      if (conflict) {
        conflict = false;
        utility.units = [makeUnit({ unitCode: "UC-78", rowVersion: 2 })];
        throw apiError(409, "GAS_VERSION_CONFLICT", "A unidade consumidora mudou desde que você abriu (ou o código já está em uso). Abra de novo e repita a alteração.", { currentRowVersion: 2 });
      }
      return { success: true, data: { unit: makeUnit({ rowVersion: 3 }), created: false } };
    });
    const u = user();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await u.click(await within(section).findByRole("button", { name: "Editar a unidade UC-77" }));
    await u.click(within(section).getByRole("button", { name: "Salvar unidade" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent(/A unidade consumidora mudou desde que você abriu/u);
    expect(await within(section).findByRole("listitem", { name: "Unidade UC-78" })).toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    fake.models = makeModels("industria", "gas_canalizado");
    bind();
    render();
    const section = await screen.findByRole("region", { name: "NFGás — unidades consumidoras e medidores" });
    await within(section).findByRole("listitem", { name: "Unidade UC-77" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
