import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import { NOW, makeDetail, newDetailFake } from "./detail-test-support";
import { FiscalDocumentDetail } from "./FiscalDocumentDetail";
import { makeRelated, newReturnsFake, returnRoutes } from "./returns-test-support";

import type { FiscalDocumentDetailData } from "./api";
import type { RelatedReturns } from "./returns-api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);

interface Options {
  access?: FakeAccessOptions;
  doc?: FiscalDocumentDetailData;
  /** Ações do servidor por modelo (padrão: NF-e devolve e complementa; NFC-e só devolve). */
  returnNote?: (model: string) => boolean;
  complementary?: (model: string) => boolean;
  related?: RelatedReturns;
}

function renderDetail({ access = {}, doc = makeDetail(), returnNote = (model) => model === "nfe" || model === "nfce", complementary = (model) => model === "nfe", related }: Options = {}) {
  mocks.access.options = access;
  const fake = newDetailFake(doc);
  const models = makeModels("comercio");
  fake.fiscal.models = { ...models, items: models.items.map((item) => (item.actions ? { ...item, actions: { ...item.actions, returnNote: returnNote(item.model), complementary: complementary(item.model) } } : item)) };
  routeApi(mockedApi, returnRoutes(fake, newReturnsFake(related ? { related } : {})));
  return renderFiscal(<FiscalDocumentDetail id={fake.detail.id} />, `/dashboard/fiscal/${fake.detail.id}`);
}

const actionsGroup = async () => screen.findByRole("group", { name: "Ações da nota" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FiscalDocumentDetail — devolução e complementar (F4-E4)", () => {
  it("NF-e autorizada mostra Devolver e Complementar; abrir Devolver mostra o diálogo com o saldo", async () => {
    const user = userEvent.setup();
    renderDetail();
    const group = await actionsGroup();
    const devolver = await within(group).findByRole("button", { name: "Devolver" });
    expect(within(group).getByRole("button", { name: "Complementar" })).toBeInTheDocument();
    await user.click(devolver);
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    expect(await within(dialog).findByText("Mesa SINTETICA")).toBeInTheDocument();
  });

  it("NFC-e devolve mas não complementa (o servidor diz)", async () => {
    renderDetail({ doc: makeDetail({ type: "nfce" }) });
    const group = await actionsGroup();
    expect(await within(group).findByRole("button", { name: "Devolver" })).toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: "Complementar" })).toBeNull();
  });

  it("NFS-e não tem Devolver nem Complementar (o servidor diz)", async () => {
    renderDetail({ doc: makeDetail({ type: "nfse" }) });
    const group = await actionsGroup();
    await screen.findByRole("heading", { level: 2, name: "Ações" });
    expect(within(group).queryByRole("button", { name: "Devolver" })).toBeNull();
    expect(within(group).queryByRole("button", { name: "Complementar" })).toBeNull();
  });
  it("sem fiscal: criar, nota não autorizada, nota que já é devolução ou emissor sem a finalidade → sem os botões", async () => {
    const cases: Options[] = [
      { access: { denyActions: [["fiscal", "create"]] } },
      { doc: makeDetail({ status: "processando", accessKey: null, protocol: null, number: null, series: null }) },
      { doc: makeDetail({ purpose: "devolucao" }) },
      { returnNote: () => false, complementary: () => false },
    ];
    for (const options of cases) {
      const view = renderDetail(options);
      const group = await actionsGroup();
      await screen.findByRole("heading", { level: 2, name: "Ações" });
      expect(within(group).queryByRole("button", { name: "Devolver" }), JSON.stringify(options)).toBeNull();
      expect(within(group).queryByRole("button", { name: "Complementar" }), JSON.stringify(options)).toBeNull();
      view.unmount();
    }
  });

  it("linha do tempo mostra as devoluções e complementares da nota, com a situação e o valor de cada uma", async () => {
    renderDetail({
      related: makeRelated({
        items: [
          { requestId: "p1", kind: "devolucao", factDate: "2026-12-20", createdAt: "2026-12-10T13:00:00.000Z", createdBy: "pessoa-1",
            lines: [{ itemId: "linha-1", quantity: "2" }], complement: null,
            document: { id: "dev-1", status: "autorizada", number: "7", series: "1", accessKey: null, totals: { documentCents: 200_000 }, authorizedAt: "2026-12-10T13:01:00.000Z" } },
          { requestId: "p2", kind: "complementar", factDate: "2026-12-20", createdAt: "2026-12-10T14:00:00.000Z", createdBy: "pessoa-1", lines: [],
            complement: { kind: "valor", itemId: "linha-1", amountCents: 5_000, reason: "Reajuste SINTETICO" },
            document: { id: "comp-1", status: "processando", number: null, series: null, accessKey: null, totals: { documentCents: 5_000 }, authorizedAt: null } },
        ],
      }),
    });
    const timeline = await screen.findByRole("list", { name: "Linha do tempo" });
    const devolucao = await within(timeline).findByText("Devolução — NF-e nº 7");
    const entry = devolucao.closest("li")!;
    expect(within(entry).getByText("Autorizada")).toBeInTheDocument();
    expect(within(entry).getByText(/R\$\s*2\.000,00/u)).toBeInTheDocument();
    expect(within(entry).getByRole("link", { name: "Abrir a nota de devolução" })).toHaveAttribute("href", "/dashboard/fiscal/dev-1");
    const complementar = within(timeline).getByText("Nota complementar").closest("li")!;
    expect(within(complementar).getByText("Processando…")).toBeInTheDocument();
    expect(within(complementar).getByText(/Reajuste SINTETICO/u)).toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderDetail({ related: makeRelated() });
    await actionsGroup();
    await screen.findByRole("button", { name: "Devolver" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
