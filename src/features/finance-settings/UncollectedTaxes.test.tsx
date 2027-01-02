import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import type { UncollectedTaxesPreview } from "./api";
import { apiError, newFake, ok, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";
import { UncollectedTaxes } from "./UncollectedTaxes";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

/* R27 (PEND-146): vendas já confirmadas cobradas sem o IPI e o ICMS-ST da nota. Nada muda sozinho: a pessoa procura, escolhe e confirma. Dados SINTETICOS. */
const PATH = "/api/sales/uncollected-taxes";
const venda = (n: number) => ({ saleId: `00000000-0000-4000-8000-00000000000${n}`, number: n, issueDate: "2026-11-10", customerName: `Cliente SINTETICO ${n}`, chargedCents: 10_000, noteCents: 11_000, differenceCents: 1_000, receivedCents: n === 1 ? 10_000 : 0, noteIssued: n === 1 });
const page = (items: ReturnType<typeof venda>[], next: string | null, hash: string): UncollectedTaxesPreview => ({ items, totals: { sales: items.length, differenceCents: items.length * 1_000 }, next, previewHash: hash.repeat(64) });

let server: FakeSettingsServer;
beforeEach(() => {
  vi.clearAllMocks();
  server = newFake();
  wireApi(api, settingsRoutes(server));
  // Primeiras 50 vendas sem diferença: a tela segue sozinha até achar.
  server.overrides.set(`GET ${PATH}`, () => ok(page([], "v50", "0")));
  server.overrides.set(`GET ${PATH}?after=v50`, () => ok(page([venda(1), venda(2)], null, "a")));
  server.overrides.set(`POST ${PATH}/charge`, () => ok({ sales: 1, differenceCents: 1_000 }));
});
const reads = () => server.calls.filter((call) => call.method === "GET" && call.path.startsWith(PATH));
const posts = () => server.calls.filter((call) => call.method === "POST" && call.path === `${PATH}/charge`);
async function procurar() {
  const user = userEvent.setup();
  const view = renderSettings(<UncollectedTaxes />);
  expect(reads()).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Procurar vendas" }));
  return { user, ...view, panel: await screen.findByRole("dialog", { name: "Vendas cobradas sem IPI ou ICMS-ST" }) };
}

describe("Vendas cobradas sem IPI ou ICMS-ST (R27, PEND-146)", () => {
  it("só procura quando a pessoa pede, e mostra cobrado, nota e diferença de cada venda", async () => {
    const { panel } = await procurar();
    const linha = (await within(panel).findByRole("checkbox", { name: /^Venda 1 · Cliente SINTETICO 1/u })).closest("li")!;
    expect(linha).toHaveTextContent(/Cobrado\s*R\$\s100,00/u);
    expect(linha).toHaveTextContent(/Valor da nota\s*R\$\s110,00/u);
    expect(linha).toHaveTextContent(/Falta cobrar\s*R\$\s10,00/u);
    expect(linha).toHaveTextContent("A nota já foi emitida.");
    await expectNoAxeViolations(panel);
  });

  it("nenhuma vem marcada; cobra só as escolhidas, com a data e a prévia que a pessoa viu", async () => {
    const { user, panel } = await procurar();
    await user.click(await within(panel).findByRole("checkbox", { name: /^Venda 2 /u }));
    const cobrar = within(panel).getByRole("button", { name: /^Cobrar R\$\s10,00$/u });
    expect(cobrar).toBeDisabled();
    await user.type(within(panel).getByLabelText("Vencimento da cobrança"), "2027-01-15");
    await user.click(cobrar);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ previewHash: "a".repeat(64), after: "v50", saleIds: [venda(2).saleId], dueDate: "2027-01-15" });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("prévia velha: mostra o aviso do servidor, lê de novo e desmarca", async () => {
    server.overrides.set(`POST ${PATH}/charge`, () => { throw apiError(409, "SALES_UNCOLLECTED_TAXES_CHANGED", "As vendas mudaram depois da prévia."); });
    const { user, panel } = await procurar();
    await user.click(await within(panel).findByRole("checkbox", { name: /^Venda 2 /u }));
    await user.type(within(panel).getByLabelText("Vencimento da cobrança"), "2027-01-15");
    const antes = reads().length;
    await user.click(within(panel).getByRole("button", { name: /^Cobrar/u }));
    expect(await within(panel).findByText("As vendas mudaram depois da prévia.")).toBeInTheDocument();
    await waitFor(() => expect(reads().length).toBeGreaterThan(antes));
    await waitFor(() => expect(within(panel).getByRole("checkbox", { name: /^Venda 2 /u })).not.toBeChecked());
  });

  it("nada a cobrar: diz isso", async () => {
    server.overrides.set(`GET ${PATH}`, () => ok(page([], null, "0")));
    const { panel } = await procurar();
    expect(await within(panel).findByText("Nenhuma venda para cobrar: o que foi cobrado bate com a nota.")).toBeInTheDocument();
  });
});
