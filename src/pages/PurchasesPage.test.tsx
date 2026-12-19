import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import { fakeApi, installFake, makeOrder, makeQuotation, makeReceipt, makeReceivedNote, makeReturn, newFake, renderPurchases, type FakePurchases } from "@/features/purchases/test-utils";

import { PurchasesPage } from "./PurchasesPage";

/** Simula a busca global / menu Novo levando a pessoa a um endereço de Compras já com a página aberta. */
function NavigateTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => void navigate(to)}>Ir para o link</button>;
}

/**
 * F5-F1 — a página de Compras: abas por permissão, cada aba com o que o servidor devolve, e as ligações que a busca, o menu
 * Novo e Notas fiscais usam (`?novo=1`, `?registro=`, `?aba=`).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const PEDIDO = makeOrder({ status: "aguardando_aprovacao", totalCents: 123456 });

function renderPage(url = "/dashboard/compras", access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderPurchases(<PurchasesPage />, url);
}

describe("PurchasesPage — Compras com abas (F5-F1)", () => {
  beforeEach(() => {
    server = newFake({ orders: [PEDIDO], quotations: [makeQuotation()], receipts: [makeReceipt()], received: [makeReceivedNote(), makeReceivedNote({ environment: "homologacao", issuerName: "Fornecedor Teste SINTETICO" })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra as cinco abas e abre em Pedidos", async () => {
    renderPage();
    const tabs = await screen.findByRole("tablist");
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Pedidos", "Cotações", "Recebimentos", "Notas para dar entrada", "Devoluções"]);
    expect(await screen.findByRole("table", { name: "Pedidos de compra" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Compras" })).toBeInTheDocument();
  });

  it("quem não vê as notas recebidas não vê a aba das notas nem o atalho", async () => {
    renderPage("/dashboard/compras", { deny: ["fiscal_received"] });
    await screen.findByRole("table", { name: "Pedidos de compra" });
    expect(screen.queryByRole("tab", { name: "Notas para dar entrada" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Notas fiscais recebidas" })).toBeNull();
  });

  it("quem vê as notas recebidas tem o atalho para a aba Recebidas da tela fiscal", async () => {
    renderPage();
    expect(await screen.findByRole("link", { name: "Notas fiscais recebidas" })).toHaveAttribute("href", "/dashboard/fiscal?aba=recebidas");
  });

  it("?novo=1 abre o formulário de novo pedido (só para quem pode criar)", async () => {
    renderPage("/dashboard/compras?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo pedido" })).toBeInTheDocument();
  });

  it("?registro=<id> abre o pedido achado na busca", async () => {
    renderPage(`/dashboard/compras?registro=${PEDIDO.id}`);
    expect(await screen.findByRole("dialog", { name: `Pedido ${PEDIDO.number}` })).toBeInTheDocument();
  });

  it("P-a: ?registro=<id> de pedido fora da primeira página abre o detalhe pelo id", async () => {
    const muitos = Array.from({ length: 60 }, () => makeOrder({ status: "rascunho" }));
    const alvo = muitos[59]!;
    server.orders = muitos;
    renderPage(`/dashboard/compras?registro=${alvo.id}`);
    expect(await screen.findByRole("dialog", { name: `Pedido ${alvo.number}` })).toBeInTheDocument();
    expect(server.count("GET", new RegExp(`/api/purchases/orders/${alvo.id}$`, "u"))).toBeGreaterThan(0);
  });

  it("P-a: ?registro=<id> que não existe (ou fora do perfil) avisa no painel, sem quebrar", async () => {
    renderPage("/dashboard/compras?registro=22222222-0000-4000-8000-000000009999");
    expect(await screen.findByText("Pedido não encontrado")).toBeInTheDocument();
  });

  it("G-07: depois de trocar de aba, abrir pelo ?registro= (busca global) ainda abre o pedido", async () => {
    renderPurchases(<><PurchasesPage /><NavigateTo to={`/dashboard/compras?registro=${PEDIDO.id}`} /></>, "/dashboard/compras?aba=notas");
    await screen.findByRole("table", { name: "Notas recebidas" });
    await userEvent.click(screen.getByRole("tab", { name: "Recebimentos" }));
    await screen.findByRole("table", { name: "Recebimentos" });
    await userEvent.click(screen.getByRole("button", { name: "Ir para o link" }));
    expect(await screen.findByRole("dialog", { name: `Pedido ${PEDIDO.number}` })).toBeInTheDocument();
    // O painel do pedido é modal (o resto fica oculto ao leitor de tela): a aba é conferida com `hidden`.
    expect(screen.getByRole("tab", { name: "Pedidos", selected: true, hidden: true })).toBeInTheDocument();
  });

  it("G-07: depois de trocar de aba, o menu Novo (?novo=1) abre o formulário", async () => {
    renderPurchases(<><PurchasesPage /><NavigateTo to="/dashboard/compras?novo=1" /></>, "/dashboard/compras");
    await screen.findByRole("table", { name: "Pedidos de compra" });
    await userEvent.click(screen.getByRole("tab", { name: "Cotações" }));
    await screen.findByRole("table", { name: "Cotações" });
    await userEvent.click(screen.getByRole("button", { name: "Ir para o link" }));
    expect(await screen.findByRole("dialog", { name: "Novo pedido" })).toBeInTheDocument();
  });

  it("P-d: ?devolucao=<id> abre a aba Devoluções com o detalhe da devolução", async () => {
    const devolucao = makeReturn();
    server.returns = [devolucao];
    renderPage(`/dashboard/compras?aba=devolucoes&devolucao=${devolucao.id}`);
    expect(await screen.findByRole("dialog", { name: "Devolução de compra" })).toBeInTheDocument();
    expect(await screen.findByText("Embalagem avariada SINTETICO")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Devoluções", selected: true, hidden: true })).toBeInTheDocument();
  });

  it("P-d: quem configura a empresa vê Alçada de aprovação e abre o formulário", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Alçada de aprovação" }));
    expect(await screen.findByRole("dialog", { name: "Alçada de aprovação" })).toBeInTheDocument();
  });

  it("P-d: sem permissão de configurar a empresa, não vê Alçada de aprovação", async () => {
    renderPage("/dashboard/compras", { denyActions: [["settings", "edit"]] });
    await screen.findByRole("table", { name: "Pedidos de compra" });
    expect(screen.queryByRole("button", { name: "Alçada de aprovação" })).toBeNull();
  });

  it("?aba=notas abre as notas para dar entrada, e a de homologação mostra o motivo e não deixa seguir", async () => {
    renderPage("/dashboard/compras?aba=notas");
    const table = await screen.findByRole("table", { name: "Notas recebidas" });
    const homologada = within(table).getByText("Fornecedor Teste SINTETICO").closest("tr")!;
    expect(within(homologada).getByText("Homologação")).toBeInTheDocument();
    expect(within(homologada).getByText(/não vale como compra e não pode dar entrada no estoque/u)).toBeInTheDocument();
    expect(within(homologada).queryByRole("button", { name: /Dar entrada/u })).toBeNull();
    const normal = within(table).getByText("Moinho Sul SINTETICO").closest("tr")!;
    await userEvent.click(within(normal).getByRole("button", { name: /Dar entrada na nota de Moinho Sul SINTETICO/u }));
    expect(await screen.findByRole("dialog", { name: "Dar entrada pela nota do fornecedor" })).toBeInTheDocument();
  });

  it("comprador não vê Aprovar nem Devolver", async () => {
    renderPage("/dashboard/compras", { denyActions: [["purchases", "approve"]] });
    await userEvent.click(await screen.findByRole("button", { name: `Abrir o pedido ${PEDIDO.number}` }));
    const panel = await screen.findByRole("dialog", { name: `Pedido ${PEDIDO.number}` });
    await within(panel).findByText("Aguardando aprovação");
    expect(within(panel).queryByRole("button", { name: "Aprovar pedido" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("tab", { name: "Devoluções" }));
    await screen.findByText("Nenhuma devolução ainda");
    expect(screen.queryByRole("button", { name: "Nova devolução" })).toBeNull();
  });

  it("quem pode aprovar abre Devoluções e vê Nova devolução", async () => {
    renderPage("/dashboard/compras?aba=devolucoes");
    expect(await screen.findByRole("button", { name: "Nova devolução" })).toBeInTheDocument();
  });

  it("sem permissão de ver produtos: a tela abre sem pedir o catálogo", async () => {
    renderPage("/dashboard/compras", { deny: ["products"] });
    await screen.findByRole("table", { name: "Pedidos de compra" });
    expect(server.count("GET", /\/api\/catalog\/items$/u)).toBe(0);
  });

  it("a aba Cotações mostra as cotações e a aba Recebimentos os recebimentos", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "Cotações" }));
    expect(await screen.findByRole("table", { name: "Cotações" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Recebimentos" }));
    expect(await screen.findByRole("table", { name: "Recebimentos" })).toBeInTheDocument();
  });

  it("do pedido aprovado, Receber mercadoria inicia o recebimento e abre a conferência", async () => {
    const aprovado = makeOrder({ status: "aprovado" });
    server.orders = [aprovado];
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: `Abrir o pedido ${aprovado.number}` }));
    await userEvent.click(await screen.findByRole("button", { name: "Receber mercadoria" }));
    await waitFor(() => expect(server.count("POST", /\/api\/purchases\/receipts$/u)).toBe(1));
    expect(server.last("POST", /\/api\/purchases\/receipts$/u)?.arg).toMatchObject({ purchaseOrderId: aprovado.id, supplierPartyId: aprovado.supplierPartyId, locationId: aprovado.locationId });
    expect(await screen.findByRole("dialog", { name: "Recebimento de mercadoria" })).toBeInTheDocument();
  });

  it("390 px: a lista de pedidos vira cartões e a página não rola na horizontal", async () => {
    setViewport(390);
    const { container } = renderPage();
    const list = await screen.findByRole("list", { name: "Pedidos de compra" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(container.querySelector("table")).toBeNull();
  });

  it("não tem violações de acessibilidade", async () => {
    const { container } = renderPage();
    await screen.findByRole("table", { name: "Pedidos de compra" });
    await expectNoAxeViolations(container);
  });
});
