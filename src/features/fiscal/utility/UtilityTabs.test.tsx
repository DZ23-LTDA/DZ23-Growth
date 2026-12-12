import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, setViewport } from "@/test/parties";
import { FiscalPage } from "@/pages/FiscalPage";

import { makeModels, renderFiscal } from "../test-utils";
import { buildFiscalTabs } from "../tabs";
import { bindUtilityApi, newUtilityFake, utilityRoutes, type UtilityFake } from "./utility-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => ({ ...fakeAccess(accessState.options), access: null }) };
});

const mockedApi = apiMock(api);
let fake: UtilityFake;

/** Rótulos das abas de nota (Recebidas e Reforma Tributária têm teste próprio). */
const noteTabs = () => screen.getAllByRole("tab").map((tab) => tab.textContent).filter((label) => label !== "Reforma Tributária" && label !== "Recebidas");
const SEM_MOTOR = ["NF3e", "NFAg", "BP-e", "GTV-e"];

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newUtilityFake();
  fake.fiscal.documents = [];
  bindUtilityApi(api, fake);
});

describe("servidor falso da NFCom/NFGás — previewHash por origem (FIX-O10 g)", () => {
  it("o previewHash de um ciclo não vale para emitir outro ciclo", () => {
    const routes = utilityRoutes(fake);
    const previewPath = "/api/fiscal/v2/telecom/nfcom/preview";
    const base = { contractId: "contrato-1", establishmentId: "estab-1" };
    const hashOf = (cycleId: string) => (routes.post(previewPath, { ...base, cycleId }) as { data: { previewHash: string } }).data.previewHash;
    const issue = (cycleId: string, previewHash: string) => routes.post("/api/fiscal/v2/documents", {
      type: "nfcom", previewHash, idempotencyKey: `chave-${cycleId}-0000000000`, origin: { kind: "contrato_ciclo", id: `${base.contractId}:${cycleId}` },
    });
    const hashA = hashOf("ciclo-a");
    const hashB = hashOf("ciclo-b");
    expect(hashA).not.toBe(hashB);
    expect(() => issue("ciclo-b", hashA)).toThrowError(/não é mais o que está na prévia/u);
    expect(() => issue("ciclo-b", hashB)).not.toThrow();
    expect(() => issue("ciclo-a", hashA)).not.toThrow();
  });
});

describe("Notas fiscais — abas de NFCom, NFGas e DC-e (F4-M8b, DEC-63)", () => {
  it("telecom vê a aba NFCom e serviços gerais não vê", async () => {
    fake.fiscal.models = makeModels("servicos", "telecom");
    const first = renderFiscal(<FiscalPage />);
    const tab = await screen.findByRole("tab", { name: "Comunicação (NFCom)" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(noteTabs()).toEqual(["Comunicação (NFCom)", "Todas"]);
    expect(await screen.findByRole("heading", { name: "Fatura de comunicação (NFCom)" })).toBeInTheDocument();
    first.unmount();

    fake.fiscal.models = makeModels("servicos");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Serviço (NFS-e)" });
    expect(screen.queryByRole("tab", { name: "Comunicação (NFCom)" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Gás (NFGas)" })).toBeNull();
  });

  it("gás canalizado vê a aba Gás (NFGas) com as unidades e as leituras", async () => {
    fake.fiscal.models = makeModels("industria", "gas_canalizado");
    renderFiscal(<FiscalPage />);
    const tab = await screen.findByRole("tab", { name: "Gás (NFGas)" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(noteTabs()).toEqual(["Gás (NFGas)", "Todas"]);
    expect(await screen.findByRole("heading", { name: "Gás canalizado (NFGas)" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Comunicação (NFCom)" })).toBeNull();
  });

  it("loja virtual encontra a DC-e em Mais tipos e abre as declarações de conteúdo", async () => {
    fake.fiscal.models = makeModels("comercio", "loja_virtual");
    const user = userEvent.setup();
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Produto (NF-e)" });
    expect(noteTabs()).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Todas"]);
    const more = screen.getByLabelText("Mais tipos");
    // A DC-e é o primeiro tipo de "Mais tipos" da loja virtual (a ordem é a do servidor).
    expect(within(more).getAllByRole("option")[1]).toHaveTextContent("DC-e");
    await user.selectOptions(more, "dce");
    expect(await screen.findByRole("heading", { name: "Declarações de conteúdo (DC-e)" })).toBeInTheDocument();
  });

  it("transportadora de carga tem a DC-e em Mais tipos, ao lado do CT-e Simplificado", async () => {
    fake.fiscal.models = makeModels("servicos", "transporte_carga");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Transporte (CT-e)" });
    const more = screen.getByLabelText("Mais tipos");
    expect(within(more).getByRole("option", { name: "DC-e" })).toBeInTheDocument();
    expect(within(more).getByRole("option", { name: "CT-e Simplificado" })).toBeInTheDocument();
  });

  it("nenhum modelo sem motor aparece em Mais tipos nem nas abas", async () => {
    fake.fiscal.models = makeModels("servicos", "telecom");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Comunicação (NFCom)" });
    const more = screen.getByLabelText("Mais tipos");
    for (const label of SEM_MOTOR) {
      expect(within(more).queryByRole("option", { name: label })).toBeNull();
      expect(screen.queryByRole("tab", { name: label })).toBeNull();
    }
  });

  it("sem acesso às notas fiscais nada de NFCom, gás ou DC-e é consultado", async () => {
    accessState.options = { denyActions: [["fiscal", "view"]] };
    // F4-J2: sem ver as emitidas, a página fica só com as recebidas (nem "Todas").
    fake.fiscal.models = makeModels("servicos", "telecom");
    renderFiscal(<FiscalPage />);
    await screen.findByRole("tab", { name: "Recebidas" });
    const touched = mockedApi.get.mock.calls.some((call) => /\/(telecom|gas|dce)\//u.test(String(call[0])));
    expect(touched).toBe(false);
  });
});

describe("buildFiscalTabs — rótulos de NFCom, NFGas e DC-e (F4-M8b)", () => {
  const everything = () => true;

  it("os rótulos novos são os do plano e a DC-e não vira aba", () => {
    const telecom = buildFiscalTabs(makeModels("servicos", "telecom"), everything, []);
    expect(telecom.tabs.map((tab) => tab.label)).toEqual(["Comunicação (NFCom)", "Todas"]);
    const gas = buildFiscalTabs(makeModels("industria", "gas_canalizado"), everything, []);
    expect(gas.tabs.map((tab) => tab.label)).toEqual(["Gás (NFGas)", "Todas"]);
    const store = buildFiscalTabs(makeModels("comercio", "loja_virtual"), everything, []);
    expect(store.tabs.map((tab) => tab.id)).not.toContain("dce");
    expect(store.more.map((item) => item.model)).toContain("dce");
  });
});
