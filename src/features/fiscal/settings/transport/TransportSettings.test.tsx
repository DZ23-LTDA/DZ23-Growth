import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, setViewport } from "@/test/parties";
import { FiscalSettingsPage } from "@/pages/settings/FiscalSettingsPage";

import { bindSettingsApi, newSettingsFake, type FakeSettings } from "../settings-test-support";
import { makeModels, renderFiscal } from "../../test-utils";
import { newTransportFake, transportRoutes, type TransportFake } from "../../transport/transport-test-support";
import { TRANSPORT_SETTINGS_SECTIONS } from "../settings-sections";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: build } = await import("@/test/access");
  return { useAccess: () => build(mocks.access.options) };
});

const settingsApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
const mockedApi = apiMock(api);
let fake: FakeSettings;
let transport: TransportFake;

/** Servidor das Configurações fiscais com a frota do transporte ligada por cima (só os caminhos da frota). */
function bind() {
  bindSettingsApi(settingsApi, fake);
  const settingsGet = mockedApi.get.getMockImplementation()!;
  const fleet = transportRoutes(transport).get!;
  mockedApi.get.mockImplementation(async (path, arg, options) => (path.startsWith("/api/fiscal/v2/fleet/") ? fleet(path, arg) : settingsGet(path, arg, options)));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  transport = newTransportFake();
});

describe("Configurações › Fiscal — frota e transportador (F4-M8a, DEC-63)", () => {
  it("o ramo de transporte vê Transportador, Veículos e Condutores", async () => {
    fake.models = makeModels("servicos", "transporte_carga");
    bind();
    renderFiscal(<FiscalSettingsPage />, "/dashboard/configuracoes/fiscal");
    expect(await screen.findByRole("region", { name: "Transportador (RNTRC)" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Veículos" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Condutores" })).toBeInTheDocument();
    expect(await screen.findByText("ABC1D23")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mostrar a frota e o RNTRC" })).toBeNull();
  });

  it("comércio não vê a frota: só o aviso com o botão, e nada é consultado até a pessoa pedir", async () => {
    fake.models = makeModels("comercio");
    bind();
    const user = userEvent.setup();
    renderFiscal(<FiscalSettingsPage />, "/dashboard/configuracoes/fiscal");
    const button = await screen.findByRole("button", { name: "Mostrar a frota e o RNTRC" });
    expect(screen.queryByRole("region", { name: "Veículos" })).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).startsWith("/api/fiscal/v2/fleet/"))).toBe(false);
    await user.click(button);
    expect(await screen.findByRole("region", { name: "Veículos" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Condutores" })).toBeInTheDocument();
    // FIX-O9 (28): só depois do clique a frota é lida do servidor (veículos e condutores).
    await waitFor(() => {
      const fleetGets = mockedApi.get.mock.calls.map((call) => String(call[0])).filter((path) => path.startsWith("/api/fiscal/v2/fleet/"));
      expect(fleetGets).toEqual(expect.arrayContaining(["/api/fiscal/v2/fleet/vehicles", "/api/fiscal/v2/fleet/drivers"]));
    });
  });

  it("a junção de seções do transporte está no registro, com a âncora de cada seção", () => {
    expect(TRANSPORT_SETTINGS_SECTIONS.map((section) => section.id)).toEqual(["transportador", "veiculos", "condutores"]);
  });
});
