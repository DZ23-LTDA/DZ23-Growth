import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { CESTA, PIPELINE, STAGES, UNIFORMES } from "@/features/crm/test-fixtures";
import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { UseAccessResult } from "@/features/access/useAccess";

import FunnelPage from "./FunnelPage";

const mocks = vi.hoisted(() => ({
  pipelines: vi.fn(),
  opportunities: vi.fn(),
  move: vi.fn(),
  win: vi.fn(),
  lose: vi.fn(),
  quote: vi.fn(),
  detail: vi.fn(),
  salespeople: vi.fn(),
  partyName: vi.fn(),
  items: vi.fn(),
  access: { current: null as UseAccessResult | null },
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/features/crm/api", async (original) => ({
  ...(await original<typeof import("@/features/crm/api")>()),
  listPipelines: mocks.pipelines,
  listOpportunities: mocks.opportunities,
  moveOpportunity: mocks.move,
  winOpportunity: mocks.win,
  loseOpportunity: mocks.lose,
  quoteOpportunity: mocks.quote,
  getOpportunity: mocks.detail,
  listSalespeopleOptions: mocks.salespeople,
  getPartyName: mocks.partyName,
}));
vi.mock("@/features/catalog/api", async (original) => ({ ...(await original<typeof import("@/features/catalog/api")>()), listCatalogItems: mocks.items }));
vi.mock("@/features/access/useAccess", async (original) => ({
  ...(await original<typeof import("@/features/access/useAccess")>()),
  useAccess: () => mocks.access.current,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/stores/authStore", () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: { id: "u-ana" } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

function Onde() {
  const location = useLocation();
  return <p>{`Tela de vendas ${location.search}`}</p>;
}

let lastClient: QueryClient | null = null;
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  lastClient = client;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/dashboard/funil"]}>
        <Routes>
          <Route path="/dashboard/funil" element={<FunnelPage />} />
          <Route path="/dashboard/vendas" element={<Onde />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const MOVED = { ...CESTA, stageId: STAGES.proposta.id, position: 0 };

beforeEach(() => {
  setViewport(1280);
  mocks.access.current = fakeAccess();
  mocks.pipelines.mockReset().mockResolvedValue([PIPELINE]);
  mocks.opportunities.mockReset().mockResolvedValue({ items: [CESTA, UNIFORMES], total: 2 });
  mocks.move.mockReset().mockResolvedValue(MOVED);
  mocks.win.mockReset();
  mocks.lose.mockReset();
  mocks.quote.mockReset();
  mocks.detail.mockReset().mockImplementation(async (id: string) => ({ opportunity: id === CESTA.id ? CESTA : UNIFORMES, history: [] }));
  mocks.salespeople.mockReset().mockResolvedValue([{ id: "v-ana", name: "Ana Souza" }]);
  mocks.partyName.mockReset().mockResolvedValue("Mercado Bom Preço");
  mocks.items.mockReset().mockResolvedValue({ items: [{ id: "i-cesta", type: "produto", format: "simples", name: "Cesta básica", sku: "CST-1", unit: "UN", salePriceCents: 12990, fiscal: {}, variants: [], kit: null, active: true }], total: 1, page: 1, pageSize: 20 });
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

afterEach(() => restoreViewport());

async function moverPeloTeclado(user: ReturnType<typeof userEvent.setup>, titulo: string, passos: number) {
  screen.getByRole("button", { name: `Mover ${titulo}` }).focus();
  await user.keyboard(" ");
  for (let i = 0; i < passos; i += 1) await user.keyboard("{ArrowRight}");
  await user.keyboard(" ");
}

describe("FunnelPage (F2-G10)", () => {
  it("mostra o funil do domínio novo com nomes de cliente e vendedor", async () => {
    const { container } = renderPage();
    expect(await screen.findByRole("heading", { level: 1, name: "Funil de vendas" })).toBeInTheDocument();
    const cartao = await screen.findByRole("article", { name: "Cestas de Natal" });
    await waitFor(() => expect(within(cartao).getByText("Mercado Bom Preço")).toBeInTheDocument());
    await waitFor(() => expect(within(cartao).getByText("Ana Souza")).toBeInTheDocument());
    expect(mocks.opportunities).toHaveBeenCalledWith({ pipelineId: "p1" });
    // Espera TODAS as leituras (nomes de clientes e vendedores dos outros cartões) ANTES do axe: o axe
    // demora e uma resposta que chegasse durante ele atualizaria a tela fora do act (F2-J1).
    await waitFor(() => expect(lastClient?.isFetching() ?? 0).toBe(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await expectNoAxeViolations(container);
  });

  it("mover pelo teclado chama /move com a etapa e a posição", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("article", { name: "Cestas de Natal" });
    await moverPeloTeclado(user, "Cestas de Natal", 2);
    await waitFor(() => expect(mocks.move).toHaveBeenCalledWith(CESTA.id, { stageId: STAGES.proposta.id, position: 0 }));
    expect(within(screen.getByRole("region", { name: "Proposta" })).getByRole("article", { name: "Cestas de Natal" })).toBeInTheDocument();
  });

  it("soltar em Perdido pede o motivo; sem motivo não envia", async () => {
    mocks.move.mockResolvedValue({ ...CESTA, stageId: STAGES.perdido.id, status: "perdida", lostReason: "Preço" });
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("article", { name: "Cestas de Natal" });
    await moverPeloTeclado(user, "Cestas de Natal", 4);
    const dialogo = await screen.findByRole("dialog", { name: "Marcar “Cestas de Natal” como perdida" });
    await user.click(within(dialogo).getByRole("button", { name: "Marcar como perdida" }));
    expect(mocks.move).not.toHaveBeenCalled();
    await user.click(within(dialogo).getByRole("button", { name: "Preço" }));
    await user.click(within(dialogo).getByRole("button", { name: "Marcar como perdida" }));
    await waitFor(() => expect(mocks.move).toHaveBeenCalledWith(CESTA.id, { stageId: STAGES.perdido.id, position: 0, lostReason: "Preço" }));
  });

  it("cancelar a perda deixa o cartão onde estava", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("article", { name: "Cestas de Natal" });
    await moverPeloTeclado(user, "Cestas de Natal", 4);
    const dialogo = await screen.findByRole("dialog", { name: "Marcar “Cestas de Natal” como perdida" });
    await user.click(within(dialogo).getByRole("button", { name: "Cancelar" }));
    expect(mocks.move).not.toHaveBeenCalled();
    expect(within(screen.getByRole("region", { name: "Novo lead" })).getByRole("article", { name: "Cestas de Natal" })).toBeInTheDocument();
  });

  it("oportunidade de colega: o servidor nega (403) e o cartão volta com a explicação", async () => {
    mocks.move.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "x", details: { serverCode: "ACCESS_OWN_ONLY" } }));
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("article", { name: "Cestas de Natal" });
    await moverPeloTeclado(user, "Cestas de Natal", 2);
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Esta oportunidade é de outro vendedor. Você só pode mexer nas suas."));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Novo lead" })).getByRole("article", { name: "Cestas de Natal" })).toBeInTheDocument());
  });

  it("vendedor 'só os seus': aviso na tela e cartão de colega sem alça de arrastar", async () => {
    mocks.access.current = {
      ...fakeAccess({ denyActions: [["settings", "edit"]] }),
      access: { profileId: "vendedor", profileName: "Vendedor", isOwner: false, grants: [{ resource: "sales", actions: ["view", "create", "edit"], ownOnly: true }], scopes: { bankAccountIds: "all", costCenterIds: "all" } },
    } as UseAccessResult;
    mocks.opportunities.mockResolvedValue({ items: [CESTA, { ...UNIFORMES, ownerId: "u-bruno" }], total: 2 });
    renderPage();
    expect(await screen.findByText("Você vê só as suas oportunidades.")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Mover Cestas de Natal" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mover Uniformes 2027" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar etapas" })).not.toBeInTheDocument();
  });

  it("quem tem configurações: editar vê o botão Editar etapas", async () => {
    renderPage();
    expect(await screen.findByRole("button", { name: "Editar etapas" })).toBeInTheDocument();
  });

  it("Gerar orçamento chama /quote e abre o orçamento criado na tela de vendas", async () => {
    mocks.quote.mockResolvedValue({ opportunity: { ...CESTA, quoteId: "q-12", stageId: STAGES.proposta.id }, quote: { id: "q-12", number: 12 } });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Cestas de Natal" }));
    const painel = await screen.findByRole("dialog", { name: "Cestas de Natal" });
    await user.click(within(painel).getByRole("button", { name: "Gerar orçamento" }));
    const dialogo = await screen.findByRole("dialog", { name: "Gerar orçamento de “Cestas de Natal”" });
    await preencher(user, within(dialogo).getByLabelText("Buscar item"), "cesta");
    await user.click(await within(dialogo).findByRole("button", { name: "Adicionar Cesta básica" }));
    expect(await within(dialogo).findByText("Digite 2 letras ou mais do nome, SKU ou código de barras.")).toBeInTheDocument();
    await user.click(within(dialogo).getByRole("button", { name: "Gerar orçamento" }));
    expect(await screen.findByText("Tela de vendas ?documento=q-12")).toBeInTheDocument();
    expect(mocks.quote).toHaveBeenCalledWith(CESTA.id, expect.objectContaining({ items: [{ itemId: "i-cesta", quantity: "1" }] }));
    expect(mocks.toast.success).toHaveBeenCalledWith("Orçamento nº 12 gerado.");
  });

  it("sem cliente vinculado, Gerar orçamento explica e não chama a API", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Uniformes 2027" }));
    const painel = await screen.findByRole("dialog", { name: "Uniformes 2027" });
    await user.click(within(painel).getByRole("button", { name: "Gerar orçamento" }));
    expect(within(painel).getByRole("alert")).toHaveTextContent("Vincule um cliente à oportunidade antes de gerar o orçamento.");
    expect(within(painel).getByRole("button", { name: "Editar oportunidade" })).toBeInTheDocument();
    expect(mocks.quote).not.toHaveBeenCalled();
  });

  it("orçamento já gerado: o botão abre o orçamento sem nova chamada", async () => {
    mocks.opportunities.mockResolvedValue({ items: [{ ...CESTA, quoteId: "q-7" }], total: 1 });
    mocks.detail.mockResolvedValue({ opportunity: { ...CESTA, quoteId: "q-7" }, history: [] });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Cestas de Natal" }));
    const painel = await screen.findByRole("dialog", { name: "Cestas de Natal" });
    await user.click(within(painel).getByRole("button", { name: "Abrir orçamento" }));
    expect(await screen.findByText("Tela de vendas ?documento=q-7")).toBeInTheDocument();
    expect(mocks.quote).not.toHaveBeenCalled();
  });

  it("Ganhou e Perdeu pelo painel (perder exige motivo)", async () => {
    mocks.win.mockResolvedValue({ ...CESTA, status: "ganha", stageId: STAGES.ganho.id });
    mocks.lose.mockResolvedValue({ ...UNIFORMES, status: "perdida", stageId: STAGES.perdido.id });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Cestas de Natal" }));
    let painel = await screen.findByRole("dialog", { name: "Cestas de Natal" });
    await user.click(within(painel).getByRole("button", { name: "Ganhou" }));
    await waitFor(() => expect(mocks.win).toHaveBeenCalledWith(CESTA.id));
    expect(mocks.toast.success).toHaveBeenCalledWith("Oportunidade marcada como ganha.");

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Cestas de Natal" })).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Abrir Uniformes 2027" }));
    painel = await screen.findByRole("dialog", { name: "Uniformes 2027" });
    await user.click(within(painel).getByRole("button", { name: "Perdeu" }));
    const perda = await screen.findByRole("dialog", { name: "Marcar “Uniformes 2027” como perdida" });
    await user.click(within(perda).getByRole("button", { name: "Marcar como perdida" }));
    expect(mocks.lose).not.toHaveBeenCalled();
    await preencher(user, within(perda).getByLabelText("Motivo da perda"), "Prazo de entrega");
    await user.click(within(perda).getByRole("button", { name: "Marcar como perdida" }));
    await waitFor(() => expect(mocks.lose).toHaveBeenCalledWith(UNIFORMES.id, "Prazo de entrega"));
  });

  it("mover pelo painel (sem arrastar) usa a mesma rota /move", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Cestas de Natal" }));
    const painel = await screen.findByRole("dialog", { name: "Cestas de Natal" });
    await user.selectOptions(within(painel).getByLabelText("Mover para a etapa"), STAGES.proposta.id);
    await user.click(within(painel).getByRole("button", { name: "Mover" }));
    await waitFor(() => expect(mocks.move).toHaveBeenCalledWith(CESTA.id, { stageId: STAGES.proposta.id }));
  });

  it("funil vazio: diz o que fazer e mantém o quadro", async () => {
    mocks.opportunities.mockResolvedValue({ items: [], total: 0 });
    renderPage();
    expect(await screen.findByText("Nenhuma oportunidade no funil")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Nova oportunidade" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("region", { name: "Novo lead" })).toBeInTheDocument();
  });

  it("erro ao carregar mostra Tentar de novo", async () => {
    mocks.pipelines.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderPage();
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("F2-J1: 403 do servidor vira o estado de acesso (não um erro genérico com Tentar de novo)", async () => {
    mocks.pipelines.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }));
    renderPage();
    const titulo = await screen.findByRole("heading", { name: "Sem acesso ao funil" });
    const estado = titulo.closest<HTMLElement>('[role="status"]')!;
    expect(within(estado).getByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tentar de novo" })).not.toBeInTheDocument();
  });

  it("sem acesso a vendas não chama a API e explica", async () => {
    mocks.access.current = fakeAccess({ deny: ["sales"] });
    renderPage();
    expect(await screen.findByText(/Seu perfil não permite ver o funil/u)).toBeInTheDocument();
    expect(mocks.pipelines).not.toHaveBeenCalled();
  });
});
