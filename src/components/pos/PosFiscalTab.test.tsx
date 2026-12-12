import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fiscalRoutes, makeDoc, makeModels, newFake, renderFiscal, type FakeFiscal } from "@/features/fiscal/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { PosFiscalTab } from "./PosFiscalTab";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeFiscal;

/**
 * F4-L1 — aba "Fiscal" do Caixa. Antes lia a prontidão da Focus (`/api/fiscal/readiness`) e a lista crua do caminho
 * antigo (`/api/fiscal/documents`, `useFiscal`, apagado). Agora mostra o emissor e as últimas notas do domínio novo
 * (`/api/fiscal/v2/models` e `/api/fiscal/v2/documents`), com o estado canônico e o valor que o servidor devolveu.
 */
describe("PosFiscalTab (F4-L1)", () => {
  beforeEach(() => {
    mocks.access.options = {};
    server = newFake({
      documents: [
        makeDoc({ type: "nfce", number: "321", series: "2", status: "autorizada", totals: { documentCents: 4590, withheldCents: 0, expectedNetCents: 4590 } }),
        makeDoc({ type: "nfce", number: null, series: null, status: "processando", authorizedAt: null, protocol: null }),
      ],
    });
    routeApi(mockedApi, fiscalRoutes(server));
  });

  it("mostra o emissor ligado e as últimas notas do caminho novo, sem tocar nas rotas antigas", async () => {
    renderFiscal(<PosFiscalTab />, "/dashboard/pdv");
    expect(await screen.findByText("Emissor de notas ligado.")).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Últimas notas fiscais" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText(/NFC-e 321/u)).toBeInTheDocument();
    expect(within(items[0]!).getByText("Autorizada")).toBeInTheDocument();
    expect(within(items[0]!).getByText(/R\$\s?45,90/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir notas fiscais" })).toHaveAttribute("href", "/dashboard/fiscal");
    const list10 = server.calls.find((call) => call.path === "/api/fiscal/v2/documents");
    expect(list10?.query).toMatchObject({ limit: 10, offset: 0 });
    expect(server.calls.some((call) => /^\/api\/fiscal\/(?:documents|readiness)/u.test(call.path))).toBe(false);
    await expectNoAxeViolations(document.body);
  });

  it("emissor desligado: diz que nada é emitido pelo Caixa e leva à configuração fiscal", async () => {
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    server.documents = [];
    renderFiscal(<PosFiscalTab />, "/dashboard/pdv");
    expect(await screen.findByText(/Emissor de notas desligado/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Configurar a emissão" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    expect(await screen.findByText("Nenhuma nota fiscal emitida.")).toBeInTheDocument();
  });

  it("emissor em simulação: avisa que a nota não tem valor fiscal", async () => {
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    renderFiscal(<PosFiscalTab />, "/dashboard/pdv");
    expect(await screen.findByText(/Emissor em simulação/u)).toBeInTheDocument();
  });

  it("sem acesso às notas fiscais: não pergunta nada ao servidor", async () => {
    mocks.access.options = { deny: ["fiscal"] };
    renderFiscal(<PosFiscalTab />, "/dashboard/pdv");
    expect(await screen.findByText("Seu perfil não vê as notas fiscais.")).toBeInTheDocument();
    expect(server.calls).toEqual([]);
  });
});
