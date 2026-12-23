import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { CustomerContextPanel } from "./CustomerContextPanel";

/**
 * F2-I4 — painel de contexto do atendimento: cliente e oportunidade vêm de pessoas (`/api/parties`)
 * e do funil (`/api/crm`), não dos recursos antigos `contacts`/`deals`. Os links levam à ficha da
 * pessoa e ao cartão do funil; "Criar oportunidade" abre o formulário do funil.
 */
const calls = vi.hoisted(() => ({ parties: [] as boolean[], deals: [] as boolean[], deny: [] as string[], sofia: [] as Array<string | undefined>, task: [] as Array<string | undefined>, sofiaDeal: [] as Array<string | undefined>, taskDeal: [] as Array<string | undefined>, linkDeal: vi.fn() }));
const contactApi = vi.hoisted(() => ({ contactPanel: vi.fn(), setContact: vi.fn(), refuseContact: vi.fn(), chooseOpportunity: vi.fn() }));
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: contactApi }));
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
  useInboxStore: (select: (s: unknown) => unknown) => select({ linkContact: vi.fn(), linkDeal: calls.linkDeal, macros: [], addMacro: vi.fn(), removeMacro: vi.fn() }),
}));
vi.mock("@/components/inbox/SofiaSuggestionsPanel", () => ({ SofiaSuggestionsPanel: ({ thread: shown }: { thread: { clientId?: string; dealId?: string } }) => (calls.sofia.push(shown.clientId), calls.sofiaDeal.push(shown.dealId), <p>sugestões</p>) }));
vi.mock("@/components/forms/TaskFormDialog", () => ({ TaskFormDialog: ({ defaultClientId, defaultDealId }: { defaultClientId?: string; defaultDealId?: string }) => (calls.task.push(defaultClientId), calls.taskDeal.push(defaultDealId), null) }));

// O servidor não manda clientId na conversa: o cadastro ligado vem do painel do cliente.
// PONTOS-W2: a oportunidade escolhida também vem do servidor; a que ficou na memória deste navegador (`o-velha`) não vale.
const thread = { id: "t-1", dealId: "o-velha", customer: "Padaria Sol", messages: [] } as never;
const linked = { restricted: false, id: "c-1", channel: "meta_whatsapp", displayName: "Sol SINTETICO", status: "confirmado", party: { partyId: "p-1", name: "Padaria Sol", state: "ativo" }, suggestions: [] };
const unlinked = { ...linked, status: "sem_vinculo", party: null };
const chosen = { id: "o-1", title: "Plano anual", valueCents: 150000, status: "aberta", stageId: "s-1", linked: true };
const other = { id: "o-2", title: "Reforma SINTETICO", valueCents: 90000, status: "aberta", stageId: "s-1", linked: false };
const deals = (items: unknown[]) => ({ opportunities: { restricted: false, items }, canChooseOpportunity: true });

function renderPanel() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CustomerContextPanel thread={thread} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("CustomerContextPanel (F2-I4)", () => {
  beforeEach(() => {
    calls.parties = [];
    calls.deals = [];
    calls.deny = [];
    calls.sofia = [];
    calls.task = [];
    vi.clearAllMocks();
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([chosen, other]) });
  });

  it("mostra o cliente e a oportunidade dos domínios novos com links para a ficha e o funil", async () => {
    const { container } = renderPanel();
    const panel = screen.getByRole("complementary");
    await waitFor(() => expect(panel).toHaveTextContent("contato@padaria.test"));
    expect(within(panel).getByRole("link", { name: /Abrir ficha do cliente/u })).toHaveAttribute("href", "/dashboard/contatos?registro=p-1");
    await waitFor(() => expect(panel).toHaveTextContent("Plano anual"));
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

describe("Contato da conversa (R-F7-55)", () => {
  beforeEach(() => {
    calls.deny = [];
    calls.sofia = [];
    calls.task = [];
    vi.clearAllMocks();
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([chosen, other]) });
  });

  it("mostra o cadastro ligado no servidor e passa o cliente às sugestões e à tarefa", async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toHaveTextContent("Padaria Sol"));
    expect(contactApi.contactPanel).toHaveBeenCalledWith("t-1");
    expect(screen.getByText("Cadastro confirmado por uma pessoa da equipe.")).toBeInTheDocument();
    expect(screen.queryByText("— Não vinculado —")).toBeNull();
    expect(calls.sofia.at(-1)).toBe("p-1");
    expect(calls.task.at(-1)).toBe("p-1");
  });

  it("mostra o nome de um cadastro ligado que não está na lista de clientes", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: { ...linked, status: "automatico", party: { partyId: "p-9", name: "Fornecedor SINTETICO", state: "arquivado" } }, canEditContact: true, ...deals([]) });
    renderPanel();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toHaveTextContent("Fornecedor SINTETICO"));
    expect(screen.getByText("Ligado sozinho, porque o telefone é o mesmo do cadastro.")).toBeInTheDocument();
    expect(screen.getByText("Este cadastro está arquivado.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Abrir ficha do cliente/u })).toHaveAttribute("href", "/dashboard/contatos?registro=p-9");
  });

  it("confirma uma sugestão no servidor e mostra o cadastro devolvido", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: { ...unlinked, status: "ambiguo", suggestions: [{ partyId: "p-1", name: "Padaria Sol", documentMasked: "**.***.***/0001-**", match: "exato" }, { partyId: "p-2", name: "Sol Filial", documentMasked: null, match: "nono_digito" }] }, canEditContact: true, ...deals([]) });
    contactApi.setContact.mockResolvedValue(linked);
    const { container } = renderPanel();
    await screen.findByText("Mais de um cadastro tem este telefone. Confirme qual é.");
    await expectNoAxeViolations(container);
    fireEvent.click(screen.getByRole("button", { name: "Confirmar Padaria Sol" }));
    await waitFor(() => expect(contactApi.setContact).toHaveBeenCalledWith("t-1", "confirm", "p-1"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toHaveTextContent("Padaria Sol"));
    expect(screen.queryByRole("button", { name: "Confirmar Sol Filial" })).toBeNull();
  });

  it("recusa as sugestões sem ligar ninguém", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: { ...unlinked, status: "sugerido", suggestions: [{ partyId: "p-1", name: "Padaria Sol", documentMasked: null, match: "nono_digito" }] }, canEditContact: true, ...deals([]) });
    contactApi.refuseContact.mockResolvedValue({ ...unlinked, status: "recusado" });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Não é nenhum destes" }));
    await waitFor(() => expect(contactApi.refuseContact).toHaveBeenCalledWith("t-1"));
    expect(await screen.findByText("Contato sem cadastro por decisão da equipe.")).toBeInTheDocument();
  });

  it("falha ao carregar mostra o erro e deixa tentar de novo, sem dizer que não há vínculo", async () => {
    contactApi.contactPanel.mockRejectedValueOnce(new Error("fora do ar"));
    renderPanel();
    expect(screen.getByText("Carregando o contato…")).toBeInTheDocument();
    expect(await screen.findByText("Não foi possível carregar o contato desta conversa.")).toBeInTheDocument();
    expect(screen.queryByText("— Não vinculado —")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toHaveTextContent("Padaria Sol"));
  });

  it("sem acesso ao cadastro, sem contato e sem direito de editar não oferecem troca", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: { restricted: true }, canEditContact: false, ...deals([]) });
    const first = renderPanel();
    expect(await screen.findByText("Você não tem acesso ao cadastro deste contato.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Contato vinculado" })).toBeNull();
    first.unmount();
    contactApi.contactPanel.mockResolvedValue({ contact: null, canEditContact: false, ...deals([]) });
    const second = renderPanel();
    expect(await screen.findByText("Esta conversa ainda não tem um contato identificado.")).toBeInTheDocument();
    second.unmount();
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: false, ...deals([]) });
    renderPanel();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toBeDisabled());
  });
});

describe("Oportunidade escolhida na conversa (PONTOS-W2)", () => {
  const field = () => screen.findByRole("combobox", { name: "Oportunidade vinculada" });
  const choose = async (name: RegExp) => {
    fireEvent.keyDown(await field(), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name }));
  };
  beforeEach(() => {
    calls.deny = [];
    calls.sofiaDeal = [];
    calls.taskDeal = [];
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([other, chosen]) });
  });

  it("mostra a escolhida que está no servidor, também à Sofia e à tarefa, e não a da memória do navegador", async () => {
    renderPanel();
    expect(await field()).toHaveTextContent("Plano anual");
    expect(calls.sofiaDeal.at(-1)).toBe("o-1");
    expect(calls.taskDeal.at(-1)).toBe("o-1");
    expect(calls.sofiaDeal).not.toContain("o-velha");
  });

  it("escolher grava no servidor e mostra a nova; tirar grava nenhuma", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([other]) });
    contactApi.chooseOpportunity.mockResolvedValueOnce("o-1").mockResolvedValueOnce(null);
    renderPanel();
    expect(await field()).toHaveTextContent("Não vinculado");
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([other, chosen]) });
    await choose(/Plano anual/u);
    await waitFor(() => expect(contactApi.chooseOpportunity).toHaveBeenCalledWith("t-1", "o-1"));
    await waitFor(async () => expect(await field()).toHaveTextContent("Plano anual"));
    await waitFor(async () => expect(await field()).toBeEnabled());
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([other]) });
    await choose(/Não vinculado/u);
    await waitFor(() => expect(contactApi.chooseOpportunity).toHaveBeenLastCalledWith("t-1", null));
    await waitFor(async () => expect(await field()).toHaveTextContent("Não vinculado"));
    expect(calls.linkDeal).not.toHaveBeenCalled();
  });

  it("falha ao gravar não mostra a escolha como feita e lê o servidor de novo", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([other]) });
    contactApi.chooseOpportunity.mockRejectedValue(new Error("fora do ar"));
    renderPanel();
    await choose(/Plano anual/u);
    await waitFor(() => expect(contactApi.contactPanel).toHaveBeenCalledTimes(2));
    expect(await field()).toHaveTextContent("Não vinculado");
  });

  it("mostra a escolhida que não está na lista de oportunidades carregada", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, ...deals([{ ...other, linked: true }]) });
    renderPanel();
    expect(await field()).toHaveTextContent("Reforma SINTETICO");
    expect(screen.getByRole("link", { name: /Abrir no funil/u })).toHaveAttribute("href", "/dashboard/funil?registro=o-2");
  });

  it("confirmar o contato não apaga da tela a oportunidade escolhida", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: { ...unlinked, status: "sugerido", suggestions: [{ partyId: "p-1", name: "Padaria Sol", documentMasked: null, match: "exato" }] }, canEditContact: true, ...deals([chosen]) });
    contactApi.setContact.mockResolvedValue(linked);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar Padaria Sol" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Contato vinculado" })).toHaveTextContent("Padaria Sol"));
    expect(await field()).toHaveTextContent("Plano anual");
  });

  it("sem acesso a vendas não mostra o campo; sem direito de editar a conversa mostra sem deixar trocar", async () => {
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: true, opportunities: { restricted: true }, canChooseOpportunity: false });
    const first = renderPanel();
    expect(await screen.findByText("Você não tem acesso às oportunidades.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Oportunidade vinculada" })).toBeNull();
    first.unmount();
    contactApi.contactPanel.mockResolvedValue({ contact: linked, canEditContact: false, opportunities: { restricted: false, items: [chosen] }, canChooseOpportunity: false });
    renderPanel();
    expect(await field()).toHaveTextContent("Plano anual");
    expect(await field()).toBeDisabled();
  });

  it("falha ao carregar avisa e não diz que não há oportunidade", async () => {
    contactApi.contactPanel.mockRejectedValue(new Error("fora do ar"));
    renderPanel();
    expect(screen.getByText("Carregando a oportunidade…")).toBeInTheDocument();
    expect(await screen.findByText("Não foi possível carregar a oportunidade desta conversa.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Oportunidade vinculada" })).toBeNull();
  });
});
