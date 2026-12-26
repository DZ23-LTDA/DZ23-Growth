import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess, type FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { PRESET_PROFILES } from "../../../backend/api/src/access-control/presets";

import { QuoteDialog } from "./QuoteDialog";
import { CESTA } from "./test-fixtures";

const mocks = vi.hoisted(() => ({ quote: vi.fn(), items: vi.fn(), access: {} as Record<string, unknown> }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => fakeAccess(mocks.access as FakeAccessOptions) }));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), quoteOpportunity: mocks.quote }));
vi.mock("@/features/catalog/api", async (original) => ({ ...(await original<typeof import("@/features/catalog/api")>()), listCatalogItems: mocks.items }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const CESTA_ITEM = { id: "i-cesta", type: "produto", format: "simples", name: "Cesta básica", sku: "CST-1", unit: "UN", salePriceCents: 12990, fiscal: {}, variants: [], kit: null, active: true };

/** O que o vendedor pronto do servidor vê: quem orça pelo funil precisa achar o catálogo aqui. */
const VENDEDOR = PRESET_PROFILES.vendedor.grants.filter((grant) => grant.actions.includes("view")).map((grant) => grant.resource);

beforeEach(() => {
  mocks.access = { allow: VENDEDOR };
  mocks.quote.mockReset();
  mocks.items.mockReset().mockResolvedValue({ items: [CESTA_ITEM], total: 1, page: 1, pageSize: 20 });
});

async function escolherCesta(user: ReturnType<typeof userEvent.setup>) {
  const dialogo = await screen.findByRole("dialog", { name: "Gerar orçamento de “Cestas de Natal”" });
  await preencher(user, within(dialogo).getByLabelText("Buscar item"), "cesta");
  await user.click(await within(dialogo).findByRole("button", { name: "Adicionar Cesta básica" }));
  // Escolher limpa a busca; o vazio entra na hora (useDebounced não agenda timer para texto vazio),
  // então a situação volta ao texto inicial sem nenhuma atualização atrasada fora do act.
  expect(await within(dialogo).findByText("Digite 2 letras ou mais do nome, SKU ou código de barras.")).toBeInTheDocument();
  return dialogo;
}

describe("QuoteDialog (F2-G10)", () => {
  it("sem item não envia e diz o que falta", async () => {
    const user = userEvent.setup();
    renderWithClient(<QuoteDialog opportunity={CESTA} onClose={vi.fn()} onCreated={vi.fn()} />);
    const dialogo = await screen.findByRole("dialog", { name: "Gerar orçamento de “Cestas de Natal”" });
    await user.click(within(dialogo).getByRole("button", { name: "Gerar orçamento" }));
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(within(dialogo).getByText("Inclua ao menos um produto ou serviço do catálogo para gerar o orçamento.")).toBeInTheDocument();
  });

  it("todo perfil pronto que cria orçamento vê o catálogo", () => {
    const sellers = Object.values(PRESET_PROFILES).filter((profile) => profile.grants.some((grant) => grant.resource === "sales" && grant.actions.includes("create")));
    expect(sellers.length).toBeGreaterThan(0);
    expect(sellers.filter((profile) => !profile.grants.some((grant) => grant.resource === "products" && grant.actions.includes("view")))).toEqual([]);
  });

  it("perfil sem produtos: diz o motivo, não pede o catálogo, e o envio sem item mostra a falta", async () => {
    mocks.access = { allow: VENDEDOR.filter((resource) => resource !== "products") };
    const user = userEvent.setup();
    renderWithClient(<QuoteDialog opportunity={CESTA} onClose={vi.fn()} onCreated={vi.fn()} />);
    const dialogo = await screen.findByRole("dialog", { name: "Gerar orçamento de “Cestas de Natal”" });
    const campo = within(dialogo).getByRole("group", { name: "Buscar item" });
    expect(campo).toHaveTextContent(/Restrito ao seu perfil.*você não vê os produtos e serviços/u);
    await user.click(within(dialogo).getByRole("button", { name: "Gerar orçamento" }));
    expect(campo).toHaveAccessibleDescription("Inclua ao menos um produto ou serviço do catálogo para gerar o orçamento.");
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(mocks.items).not.toHaveBeenCalled();
    await expectNoAxeViolations(dialogo);
  });

  it("gera o orçamento com os itens e a chave; devolve o orçamento criado", async () => {
    const quote = { id: "q-12", number: 12 };
    mocks.quote.mockResolvedValue({ opportunity: { ...CESTA, quoteId: "q-12" }, quote });
    const onCreated = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<QuoteDialog opportunity={CESTA} onClose={vi.fn()} onCreated={onCreated} />);
    const dialogo = await escolherCesta(user);
    await preencher(user, within(dialogo).getByLabelText("Quantidade de Cesta básica"), "10");
    await expectNoAxeViolations(dialogo);
    const gerar = within(dialogo).getByRole("button", { name: "Gerar orçamento" });
    await user.click(gerar);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(quote, expect.objectContaining({ quoteId: "q-12" })));
    expect(mocks.quote).toHaveBeenCalledTimes(1);
    const [id, body] = mocks.quote.mock.calls[0];
    expect(id).toBe(CESTA.id);
    expect(body.items).toEqual([{ itemId: "i-cesta", quantity: "10" }]);
    expect(body.idempotencyKey).toMatch(/^orcamento-funil_/u);
  });

  it("quantidade inválida fica no campo, sem enviar", async () => {
    const user = userEvent.setup();
    renderWithClient(<QuoteDialog opportunity={CESTA} onClose={vi.fn()} onCreated={vi.fn()} />);
    const dialogo = await escolherCesta(user);
    const quantidade = within(dialogo).getByLabelText("Quantidade de Cesta básica");
    await preencher(user, quantidade, "0");
    await user.click(within(dialogo).getByRole("button", { name: "Gerar orçamento" }));
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(quantidade).toHaveAttribute("aria-invalid", "true");
    expect(within(dialogo).getByText("Digite uma quantidade maior que zero (ex.: 1 ou 2,5).")).toBeInTheDocument();
  });

  it("erro do servidor (cliente não vinculado) aparece no diálogo", async () => {
    mocks.quote.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "x", details: { serverCode: "OPPORTUNITY_PARTY_REQUIRED" } }));
    const user = userEvent.setup();
    renderWithClient(<QuoteDialog opportunity={CESTA} onClose={vi.fn()} onCreated={vi.fn()} />);
    const dialogo = await escolherCesta(user);
    await user.click(within(dialogo).getByRole("button", { name: "Gerar orçamento" }));
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("Vincule um cliente à oportunidade antes de gerar o orçamento.");
  });
});
