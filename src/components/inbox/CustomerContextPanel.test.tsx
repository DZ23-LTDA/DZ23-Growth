import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { CustomerContextPanel } from "./CustomerContextPanel";

/**
 * F2-I4 — painel de contexto do atendimento: cliente e oportunidade vêm de pessoas (`/api/parties`)
 * e do funil (`/api/crm`), não dos recursos antigos `contacts`/`deals`. Os links levam à ficha da
 * pessoa e ao cartão do funil; "Criar oportunidade" abre o formulário do funil.
 */
const calls = vi.hoisted(() => ({ parties: [] as boolean[], deals: [] as boolean[], deny: [] as string[] }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ deny: calls.deny as never }) };
});
vi.mock("@/features/parties/lookups", () => ({
  usePartyClients: (_role: string, o: { enabled?: boolean } = {}) => (calls.parties.push(o.enabled !== false), {
    data: o.enabled === false ? [] : [{ id: "p-1", name: "Padaria Sol", email: "contato@padaria.test", phone: "11 99999-0000", status: "Ativo", tags: [], createdAt: "" }],
  }),
}));
vi.mock("@/features/crm/lookups", () => ({
  useOpportunityOptions: (o: { enabled?: boolean } = {}) => (calls.deals.push(o.enabled !== false), {
    data: o.enabled === false ? [] : [{ id: "o-1", title: "Plano anual", valueCents: 150000, stageName: "Proposta", probabilityBp: 5000, status: "aberta" }],
  }),
}));
vi.mock("@/stores/inboxStore", () => ({
  useInboxStore: (select: (s: unknown) => unknown) => select({ linkContact: vi.fn(), linkDeal: vi.fn(), macros: [], addMacro: vi.fn(), removeMacro: vi.fn() }),
}));
vi.mock("@/components/inbox/SofiaSuggestionsPanel", () => ({ SofiaSuggestionsPanel: () => <p>sugestões</p> }));
vi.mock("@/components/forms/TaskFormDialog", () => ({ TaskFormDialog: () => null }));

const thread = { id: "t-1", clientId: "p-1", dealId: "o-1", customer: "Padaria Sol", messages: [] } as never;

function renderPanel() {
  return render(
    <MemoryRouter>
      <CustomerContextPanel thread={thread} />
    </MemoryRouter>,
  );
}

describe("CustomerContextPanel (F2-I4)", () => {
  beforeEach(() => {
    calls.parties = [];
    calls.deals = [];
    calls.deny = [];
  });

  it("mostra o cliente e a oportunidade dos domínios novos com links para a ficha e o funil", async () => {
    const { container } = renderPanel();
    const panel = screen.getByRole("complementary");
    expect(panel).toHaveTextContent("contato@padaria.test");
    expect(within(panel).getByRole("link", { name: /Abrir ficha do cliente/u })).toHaveAttribute("href", "/dashboard/contatos?registro=p-1");
    expect(panel).toHaveTextContent("Plano anual");
    expect(panel).toHaveTextContent("Proposta · 50%");
    expect(within(panel).getByRole("link", { name: /Abrir no funil/u })).toHaveAttribute("href", "/dashboard/funil?registro=o-1");
    expect(within(panel).getByRole("link", { name: /Criar oportunidade/u })).toHaveAttribute("href", "/dashboard/funil?novo=1");
    await expectNoAxeViolations(container);
  });

  it("sem acesso a clientes e vendas não pede as listas nem oferece criar oportunidade", () => {
    calls.deny = ["customers", "sales"];
    renderPanel();
    expect(calls.parties.some(Boolean)).toBe(false);
    expect(calls.deals.some(Boolean)).toBe(false);
    expect(screen.queryByRole("link", { name: /Criar oportunidade/u })).toBeNull();
  });
});
