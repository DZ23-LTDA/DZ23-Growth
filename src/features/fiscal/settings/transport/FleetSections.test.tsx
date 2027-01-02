import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { ESTAB_MATRIZ, renderFiscal } from "../../test-utils";
import {
  DRIVER_ID, VEHICLE_ID, callsTo, makeDriver, makeVehicle, newTransportFake, transportRoutes, type TransportFake,
} from "../../transport/transport-test-support";
import { CarrierSection } from "./CarrierSection";
import { DriversSection } from "./DriversSection";
import { VehiclesSection } from "./VehiclesSection";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let fake: TransportFake;

const ESTABLISHMENT = { id: ESTAB_MATRIZ, name: "Matriz" };
const FULL_CPF = "52998224725";

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newTransportFake();
  routeApi(mockedApi, transportRoutes(fake));
});

describe("DriversSection — condutores (F4-M8a)", () => {
  it("CPF do condutor aparece mascarado na lista e nunca inteiro", async () => {
    renderFiscal(<DriversSection />);
    const list = await screen.findByRole("list", { name: "Condutores" });
    expect(within(list).getByText("José da Silva")).toBeInTheDocument();
    expect(within(list).getByText("***.456.789-**")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/u);
    // FIX-O9 (28): nem o CPF cru (11 dígitos seguidos), nem em atributo (value, title, aria-label).
    expect(document.body.textContent).not.toMatch(/\d{11}/u);
    expect(document.body.innerHTML).not.toMatch(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/u);
  });

  it("cadastra o condutor: o CPF vai uma vez ao servidor, o campo esvazia e só a máscara volta", async () => {
    const user = userEvent.setup();
    renderFiscal(<DriversSection />);
    await screen.findByRole("list", { name: "Condutores" });
    await user.type(screen.getByLabelText("Nome do condutor"), "Carlos Lima");
    await user.type(screen.getByLabelText("CPF do condutor"), FULL_CPF);
    await user.click(screen.getByRole("button", { name: "Cadastrar condutor" }));
    await waitFor(() => expect(callsTo(fake, "POST", /fleet\/drivers$/u)).toHaveLength(1));
    const [call] = callsTo(fake, "POST", /fleet\/drivers$/u);
    expect(call!.body).toMatchObject({ name: "Carlos Lima", cpf: FULL_CPF });
    expect((call!.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText("Carlos Lima")).toBeInTheDocument();
    expect(screen.getByLabelText("CPF do condutor")).toHaveValue("");
    expect(document.body.textContent).not.toContain(FULL_CPF);
    expect(document.body.textContent).toContain("***.982.247-**");
  });

  it("CPF inválido é recusado pelo servidor e a tela mostra o motivo", async () => {
    fake.forced.set("POST /api/fiscal/v2/fleet/drivers", () => {
      throw apiError(422, "FLEET_INVALID", "O cadastro tem dado fora da regra do MDF-e.", { problems: [{ field: "cpf", problem: "CPF com 11 dígitos e dígito verificador válido", source: "MOC MDF-e 3.00b Anexo I, regra F100" }] });
    });
    const user = userEvent.setup();
    renderFiscal(<DriversSection />);
    await screen.findByRole("list", { name: "Condutores" });
    await user.type(screen.getByLabelText("Nome do condutor"), "Carlos Lima");
    await user.type(screen.getByLabelText("CPF do condutor"), "11111111111");
    await user.click(screen.getByRole("button", { name: "Cadastrar condutor" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/dígito verificador válido/u);
  });

  it("desativa o condutor mandando a versão lida", async () => {
    const user = userEvent.setup();
    renderFiscal(<DriversSection />);
    const list = await screen.findByRole("list", { name: "Condutores" });
    await user.click(within(list).getByRole("button", { name: "Desativar José da Silva" }));
    await waitFor(() => expect(callsTo(fake, "PATCH", /fleet\/drivers\//u)).toHaveLength(1));
    const [call] = callsTo(fake, "PATCH", /fleet\/drivers\//u);
    expect(call!.path).toBe(`/api/fiscal/v2/fleet/drivers/${DRIVER_ID}`);
    expect(call!.body).toMatchObject({ expectedRowVersion: 1, active: false });
  });

  it("quem só vê as notas lê a lista, mas não cadastra nem desativa", async () => {
    accessState.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderFiscal(<DriversSection />);
    const list = await screen.findByRole("list", { name: "Condutores" });
    expect(screen.queryByRole("button", { name: "Cadastrar condutor" })).toBeNull();
    expect(within(list).queryByRole("button", { name: /Desativar/u })).toBeNull();
  });

  it("estados: vazio, erro com Tentar de novo", async () => {
    fake.drivers = [];
    const first = renderFiscal(<DriversSection />);
    expect(await screen.findByText("Nenhum condutor cadastrado")).toBeInTheDocument();
    first.unmount();
    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/fleet/drivers", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeDriver()], total: 1 } };
    });
    renderFiscal(<DriversSection />);
    expect(await screen.findByText("Não foi possível carregar")).toBeInTheDocument();
    failing = false;
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("José da Silva")).toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    const view = renderFiscal(<DriversSection />);
    await screen.findByRole("list", { name: "Condutores" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(view.container);
  });
});

describe("VehiclesSection — veículos (F4-M8a)", () => {
  it("lista tração e reboque com placa, tipo e propriedade", async () => {
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    const list = await screen.findByRole("list", { name: "Veículos" });
    expect(within(list).getByText("ABC1D23")).toBeInTheDocument();
    expect(within(list).getByText("XYZ9A88")).toBeInTheDocument();
    expect(within(list).getAllByText(/Próprio/u).length).toBeGreaterThan(0);
  });

  it("cadastra veículo de tração próprio com os campos do MDF-e", async () => {
    const user = userEvent.setup();
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    await screen.findByRole("list", { name: "Veículos" });
    await user.type(screen.getByLabelText("Placa"), "qwe1r23");
    await user.type(screen.getByLabelText("Tara (kg)"), "8500");
    await user.selectOptions(screen.getByLabelText("Carroceria"), "02");
    await user.selectOptions(screen.getByLabelText("Tipo de rodado"), "03");
    await user.selectOptions(screen.getByLabelText("UF de licenciamento"), "GO");
    await user.click(screen.getByRole("button", { name: "Cadastrar veículo" }));
    await waitFor(() => expect(callsTo(fake, "POST", /fleet\/vehicles$/u)).toHaveLength(1));
    const [call] = callsTo(fake, "POST", /fleet\/vehicles$/u);
    expect(call!.body).toMatchObject({ establishmentId: ESTAB_MATRIZ, kind: "tracao", plate: "QWE1R23", tareKg: 8500, bodyType: "02", wheelType: "03", ownership: "proprio", uf: "GO" });
    expect(await screen.findByText("QWE1R23")).toBeInTheDocument();
  });

  it("veículo de terceiro pede o RNTRC do proprietário e o reboque pede a capacidade", async () => {
    const user = userEvent.setup();
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    await screen.findByRole("list", { name: "Veículos" });
    await user.selectOptions(screen.getByLabelText("Propriedade"), "terceiro");
    expect(screen.getByLabelText("RNTRC do proprietário")).toBeInTheDocument();
    expect(screen.getByLabelText("Tipo do proprietário")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Tipo de veículo"), "reboque");
    expect(screen.getByLabelText("Capacidade (kg)")).toBeInTheDocument();
    expect(screen.queryByLabelText("Tipo de rodado")).toBeNull();
  });

  it("placa repetida volta do servidor com a próxima ação", async () => {
    fake.forced.set("POST /api/fiscal/v2/fleet/vehicles", () => {
      throw apiError(409, "FLEET_VEHICLE_DUPLICATED", "Já existe um veículo com esta placa nesta empresa. Abra o cadastro existente.");
    });
    const user = userEvent.setup();
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    await screen.findByRole("list", { name: "Veículos" });
    await user.type(screen.getByLabelText("Placa"), "ABC1D23");
    await user.type(screen.getByLabelText("Tara (kg)"), "9000");
    await user.selectOptions(screen.getByLabelText("Tipo de rodado"), "03");
    await user.click(screen.getByRole("button", { name: "Cadastrar veículo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Já existe um veículo com esta placa/u);
  });

  it("desativa o veículo com a versão lida", async () => {
    const user = userEvent.setup();
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    const list = await screen.findByRole("list", { name: "Veículos" });
    await user.click(within(list).getByRole("button", { name: "Desativar ABC1D23" }));
    await waitFor(() => expect(callsTo(fake, "PATCH", /fleet\/vehicles\//u)).toHaveLength(1));
    const [call] = callsTo(fake, "PATCH", /fleet\/vehicles\//u);
    expect(call!.path).toBe(`/api/fiscal/v2/fleet/vehicles/${VEHICLE_ID}`);
    expect(call!.body).toMatchObject({ expectedRowVersion: 1, active: false });
  });

  it("estado vazio explica o próximo passo", async () => {
    fake.vehicles = [];
    renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    expect(await screen.findByText("Nenhum veículo cadastrado")).toBeInTheDocument();
    expect(fake.vehicles).toHaveLength(0);
    expect(makeVehicle().plate).toBe("ABC1D23");
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    const view = renderFiscal(<VehiclesSection establishment={ESTABLISHMENT} />);
    await screen.findByRole("list", { name: "Veículos" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(view.container);
  });
});

describe("CarrierSection — RNTRC do transportador por estabelecimento (FIX-O9 e)", () => {
  const putMock = () => (api as unknown as { put: Mock<(path: string, body?: unknown, options?: unknown) => Promise<unknown>> }).put;
  const carrierPath = `/api/fiscal/v2/carrier-settings/${ESTAB_MATRIZ}`;
  const settings = (rntrc: string | null, extra: Record<string, unknown> = {}) => ({
    establishmentId: ESTAB_MATRIZ, rntrc, rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: false, updatedAt: rntrc ? "2026-12-10T15:00:00.000Z" : null, updatedByName: rntrc ? "Dona SINTETICA" : null, ...extra,
  });

  beforeEach(() => {
    let current = settings(null);
    fake.forced.set(`GET ${carrierPath}`, () => ok({ settings: current }));
    putMock().mockImplementation(async (path: string, body?: unknown) => {
      fake.calls.push({ method: "PUT", path, body });
      const rntrc = (body as { rntrc: string | null }).rntrc;
      if (rntrc !== null && !/^\d{8}$/u.test(rntrc)) throw apiError(422, "FISCAL_CARRIER_RNTRC_INVALID", "RNTRC inválido: são 8 dígitos (registro do transportador na ANTT), sem pontos nem espaços.");
      current = settings(rntrc);
      return ok({ settings: current, changed: true });
    });
  });

  it("lê o RNTRC do servidor, grava 8 dígitos e mostra quem mudou; o servidor recusa formato errado com a mensagem dele", async () => {
    const user = userEvent.setup();
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(section).findByText(/Nenhum RNTRC cadastrado para Matriz/u)).toBeInTheDocument();
    const field = within(section).getByLabelText("RNTRC do transportador (8 dígitos)");
    await user.type(field, "1234567A");
    await user.click(within(section).getByRole("button", { name: "Salvar RNTRC" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent("RNTRC inválido: são 8 dígitos");
    await user.clear(field);
    await user.type(field, "12345678");
    await user.click(within(section).getByRole("button", { name: "Salvar RNTRC" }));
    await waitFor(() => expect(callsTo(fake, "PUT", /carrier-settings/u).at(-1)?.body).toEqual({ rntrc: "12345678" }));
    expect(await within(section).findByText(/RNTRC salvo/u)).toBeInTheDocument();
    expect(await within(section).findByText("12345678", { selector: "span" })).toBeInTheDocument();
    expect(within(section).getByText(/Dona SINTETICA/u)).toBeInTheDocument();
  });

  it("FIX-O16: emissor fora do ar mostra 'não foi possível confirmar agora' (nunca 'não') e deixa conferir de novo; o texto diz que é o emissor do CT-e", async () => {
    const user = userEvent.setup();
    let reads = 0;
    fake.forced.set(`GET ${carrierPath}`, () => {
      reads += 1;
      return ok({ settings: reads === 1 ? settings(null, { rntrcEmitterUnavailable: true }) : settings(null, { rntrcConfiguredAtEmitter: true }) });
    });
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(section).findByText(/Não foi possível confirmar agora com o emissor do CT-e deste estabelecimento/u)).toBeInTheDocument();
    expect(within(section).queryByText(/ainda não informou/u)).toBeNull();
    await user.click(within(section).getByRole("button", { name: "Conferir de novo" }));
    expect(await within(section).findByText("O emissor do CT-e deste estabelecimento informou que tem o RNTRC no cofre dele.")).toBeInTheDocument();
  });

  it("FIX-O16: emissor que ainda não declarou diz isso, pelo emissor do CT-e", async () => {
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(section).findByText("O emissor do CT-e deste estabelecimento ainda não informou ter o RNTRC no cofre dele.")).toBeInTheDocument();
  });

  it("FIX-O18 (R7): a situação lida é só a do emissor do CT-e — a tela não afirma nada do MDF-e (que pode sair por outro emissor)", async () => {
    fake.forced.set(`GET ${carrierPath}`, () => ok({ settings: settings(null, { rntrcEmitterUnavailable: true }) }));
    const view = renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    const unavailable = await within(section).findByText(/Não foi possível confirmar agora com o emissor do CT-e/u);
    expect(unavailable).toHaveTextContent("enquanto isso, o CT-e deste estabelecimento não é enviado");
    expect(unavailable).toHaveTextContent("O MDF-e é conferido com o emissor dele na hora de emitir.");
    expect(within(section).queryByText(/o CT-e e o MDF-e/u)).toBeNull();
    view.unmount();
    fake.forced.set(`GET ${carrierPath}`, () => ok({ settings: settings(null) }));
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const missing = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(missing).findByText("Sem o RNTRC, o CT-e volta com o aviso e nada é enviado. O MDF-e é conferido com o emissor dele na hora de emitir.")).toBeInTheDocument();
    expect(within(missing).queryByText(/o CT-e e o MDF-e voltam/u)).toBeNull();
  });

  it("JUNCAO-R27-W1: com o RNTRC cadastrado, diz que ele vai no pedido e não assusta com o cofre do emissor (que não o guarda)", async () => {
    fake.forced.set(`GET ${carrierPath}`, () => ok({ settings: settings("87654321", { rntrcEmitterUnavailable: true }) }));
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(section).findByText(/^Este número vai no CT-e e no MDF-e de Matriz/u)).toBeInTheDocument();
    expect(within(section).queryByText(/cofre dele/u)).toBeNull();
  });

  it("limpar o RNTRC manda nulo; sem permissão de editar, só lê", async () => {
    const user = userEvent.setup();
    fake.forced.set(`GET ${carrierPath}`, () => ok({ settings: settings("87654321") }));
    const view = renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const section = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(section).findByText("87654321", { selector: "span" })).toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: "Remover o RNTRC" }));
    await waitFor(() => expect(callsTo(fake, "PUT", /carrier-settings/u).at(-1)?.body).toEqual({ rntrc: null }));
    view.unmount();
    accessState.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderFiscal(<CarrierSection establishment={ESTABLISHMENT} />);
    const readOnly = await screen.findByRole("region", { name: "Transportador (RNTRC)" });
    expect(await within(readOnly).findByText("87654321", { selector: "span" })).toBeInTheDocument();
    expect(within(readOnly).queryByRole("textbox")).toBeNull();
    expect(within(readOnly).getByText(/Só quem pode editar as configurações fiscais/u)).toBeInTheDocument();
  });
});
