import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import { FiscalPage } from "@/pages/FiscalPage";

import { makeModels, renderFiscal } from "../test-utils";
import { buildFiscalTabs } from "../tabs";
import { makeVehicle, newTransportFake, transportRoutes, type TransportFake } from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => ({ ...fakeAccess(accessState.options), access: null }) };
});

const mockedApi = apiMock(api);
let fake: TransportFake;

/** Rótulos das abas de nota (Recebidas e Reforma Tributária têm teste próprio). */
const noteTabs = () => screen.getAllByRole("tab").map((tab) => tab.textContent).filter((label) => label !== "Reforma Tributária" && label !== "Recebidas");
const vehicleCalls = () => mockedApi.get.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/fleet/vehicles");

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newTransportFake({ vehicles: [] });
  fake.fiscal.documents = [];
  routeApi(mockedApi, transportRoutes(fake));
});

describe("Notas fiscais — abas de transporte (F4-M8a, DEC-63)", () => {
  it("transportadora abre Notas fiscais na aba Transporte (CT-e), com Manifestos (MDF-e) ao lado", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_carga");
    renderFiscal(<FiscalPage />);
    const first = await screen.findByRole("tab", { name: "Transporte (CT-e)" });
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(noteTabs()).toEqual(["Transporte (CT-e)", "Manifestos (MDF-e)", "Todas"]);
    expect(await screen.findByRole("heading", { name: "Prestações de transporte" })).toBeInTheDocument();
    // A lista de CT-e emitidos continua logo abaixo da prestação (nada some).
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/documents" && String((call[1] as { query?: { types?: string } }).query?.types ?? (call[1] as { query?: { type?: string } }).query?.type).includes("cte"))).toBe(true);
    // Transportadora: o ramo já usa MDF-e, então a frota não é consultada só para decidir a aba.
    expect(vehicleCalls()).toHaveLength(0);
  });

  it("a aba Manifestos (MDF-e) abre a lista de manifestos", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_carga");
    const user = userEvent.setup();
    renderFiscal(<FiscalPage />);
    await user.click(await screen.findByRole("tab", { name: "Manifestos (MDF-e)" }));
    expect(await screen.findByRole("heading", { name: "Manifestos de transporte" })).toBeInTheDocument();
    expect(await screen.findByRole("listitem", { name: /Manifesto GO → SP/u })).toBeInTheDocument();
  });

  it("passageiros abre em Transporte (CT-e OS)", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_passageiros");
    renderFiscal(<FiscalPage />);
    const first = await screen.findByRole("tab", { name: "Transporte (CT-e OS)" });
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(noteTabs()).not.toContain("Manifestos (MDF-e)");
  });

  it("comércio sem veículo não vê Manifestos em destaque; o MDF-e fica em Mais tipos", async () => {
    fake.fiscal.models = makeModels("comercio");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Produto (NF-e)" });
    await waitFor(() => expect(vehicleCalls()).toHaveLength(1));
    expect(noteTabs()).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Todas"]);
    const more = screen.getByLabelText("Mais tipos");
    expect(within(more).getByRole("option", { name: "MDF-e" })).toBeInTheDocument();
  });

  it("comércio com veículo cadastrado vê Manifestos (MDF-e) em destaque, antes de Todas", async () => {
    fake.fiscal.models = makeModels("comercio");
    fake.vehicles = [makeVehicle()];
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Manifestos (MDF-e)" });
    expect(noteTabs()).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Manifestos (MDF-e)", "Todas"]);
    const more = screen.getByLabelText("Mais tipos");
    expect(within(more).queryByRole("option", { name: "MDF-e" })).toBeNull();
  });

  it("sem acesso às notas fiscais a frota nem é consultada", async () => {
    accessState.options = { denyActions: [["fiscal", "view"]] };
    // F4-J2: sem ver as emitidas, a página fica só com as recebidas (nem "Todas").
    fake.fiscal.models = makeModels("comercio");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Recebidas" });
    expect(vehicleCalls()).toHaveLength(0);
  });

  it("escolher CT-e Simplificado em Mais tipos abre as prestações desse modelo", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_carga");
    fake.services = [];
    const user = userEvent.setup();
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Transporte (CT-e)" });
    await user.selectOptions(screen.getByLabelText("Mais tipos"), "cte_simplificado");
    expect(await screen.findByRole("heading", { name: "Prestações de transporte" })).toBeInTheDocument();
    await waitFor(() => expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/transport-services" && (call[1] as { query?: { kind?: string } }).query?.kind === "carga_simplificado")).toBe(true));
  });
});

describe("buildFiscalTabs — MDF-e de carga própria (F4-M8a)", () => {
  const everything = () => true;

  it("com veículo, o MDF-e vira aba logo antes de Todas; sem, continua em Mais tipos", () => {
    const models = makeModels("comercio");
    const withFleet = buildFiscalTabs(models, everything, [], { hasVehicles: true });
    expect(withFleet.tabs.map((tab) => tab.id)).toEqual(["nfe", "nfce", "mdfe", "todas"]);
    expect(withFleet.more.map((item) => item.model)).not.toContain("mdfe");
    const without = buildFiscalTabs(models, everything, [], { hasVehicles: false });
    expect(without.tabs.map((tab) => tab.id)).toEqual(["nfe", "nfce", "todas"]);
    expect(without.more.map((item) => item.model)).toContain("mdfe");
  });

  it("os rótulos novos são os do plano", () => {
    const carga = buildFiscalTabs(makeModels("servicos", "transporte_carga"), everything, []);
    expect(carga.tabs.map((tab) => tab.label)).toEqual(["Transporte (CT-e)", "Manifestos (MDF-e)", "Todas"]);
  });
});
