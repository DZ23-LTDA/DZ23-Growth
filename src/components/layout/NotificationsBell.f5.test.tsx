import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { failWith, newOperations, operationsRoutes, renderOperations, type FakeOperations } from "@/features/home/operations-test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { NotificationsBell, NOTIFICATIONS_ROUTE } from "./NotificationsBell";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

/*
 * F5-H3 (REQ-F5-110): os avisos do sino da F5 — estoque abaixo do mínimo, lote vencendo, pedido aguardando aprovação, nota recebida sem
 * entrada há 3 dias, turno aberto há mais de 14 h, venda offline com pendência e custo que subiu. Cada aviso aparece uma vez, só para
 * quem tem acesso à fonte, e só a partir da F5 (na F4 o sino segue só com os avisos fiscais e não pede nada novo). Os avisos fiscais
 * (F4) têm testes próprios em NotificationsBell.test.tsx; aqui o fiscal fica de fora para provar que o resto funciona sozinho.
 */
const mocked = apiMock(api);
let fake: FakeOperations;
const NO_FISCAL = ["fiscal", "fiscal_received", "fiscal_setup"] as const;

function serve(partial: Partial<FakeOperations> = {}) {
  fake = newOperations(partial);
  routeApi(mocked, operationsRoutes(fake));
}

const everything: Partial<FakeOperations> = {
  belowMinimum: 7,
  expiry: { count: 3, alerts: [{ id: "a1", lotCode: "L-JAN", productName: "Iogurte", daysLeft: 4, title: "Lote L-JAN de Iogurte vence em 4 dias" }] },
  orders: { rascunho: 0, aguardando_aprovacao: 2, aprovado: 0, parcialmente_recebido: 0, recebido: 0, cancelado: 0 },
  staleNotes: 5,
  costAlerts: [{ id: "c1", productName: "Farinha", message: "Custo de Farinha subiu 12,5%", increaseBp: 1250 }, { id: "c2", productName: "Açúcar", message: "Custo de Açúcar subiu 20%", increaseBp: 2000 }],
  pos: {
    generatedAt: "2026-12-19T20:00:00.000Z",
    openShifts: { count: 2, longOpen: { thresholdHours: 14, count: 1, items: [{ id: "t1", terminalId: null, terminalName: "Caixa 1", operator: "Ana", openedAt: "2026-12-19T04:30:00.000Z", hoursOpen: 15 }] } },
    offlinePending: { count: 4 },
  },
};

function mount(phase: "F4" | "F5" = "F5") {
  return renderOperations(<NotificationsBell phase={phase} />);
}

const trigger = () => screen.findByRole("button", { name: /^Notificações/u });
const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await trigger());
  return screen.findByRole("menu");
};
const paths = () => fake.calls.map((call) => call.path);

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = { deny: [...NO_FISCAL] };
  setViewport(1280);
});

describe("sino — avisos de estoque, compras e caixa (F5-H3)", () => {
  it("REQ-F3-022: pagamento avisado sem baixa avisa quem aprova recebimentos e leva a Cobranças; os demais perfis nem pedem", async () => {
    const user = userEvent.setup();
    serve({ stoppedNotices: [{ chargeId: "c1" }, { chargeId: "c2" }], refundNotices: [{ id: "e1" }] });
    const view = mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 2 avisos" }));
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /1 estorno avisado sem registro/u })).toHaveAttribute("href", "/dashboard/cobrancas");
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /2 pagamentos avisados sem baixa/u })).toHaveAttribute("href", "/dashboard/cobrancas");
    view.unmount();
    accessState.options = { deny: [...NO_FISCAL], denyActions: [["finance_receivables", "approve"]] };
    serve({ stoppedNotices: [{ chargeId: "c1" }] });
    mount();
    await waitFor(() => expect(paths()).toContain("/api/pos/v2/overview"));
    expect(paths()).not.toContain("/api/finance/payment-notices/stopped");
    expect(screen.getByRole("button", { name: "Notificações" })).toBeInTheDocument();
  });

  it("lista cada aviso uma vez, na ordem, com o texto do servidor e o link de quem resolve", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: ["fiscal", "fiscal_setup"] };
    serve(everything);
    mount();
    const bell = await screen.findByRole("button", { name: "Notificações, 7 avisos" });
    await user.click(bell);
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("7 produtos abaixo do mínimo"),
      expect.stringContaining("3 lotes vencendo"),
      expect.stringContaining("2 pedidos de compra aguardando aprovação"),
      expect.stringContaining("5 notas recebidas sem entrada há 3 dias ou mais"),
      expect.stringContaining("2 produtos com o custo de compra em alta"),
      expect.stringContaining("1 turno aberto há mais de 14 h"),
      expect.stringContaining("4 vendas offline com pendência"),
      "Preferências de notificação",
    ]);
    expect(within(menu).getByRole("menuitem", { name: /7 produtos abaixo do mínimo/u })).toHaveAttribute("href", "/dashboard/estoque?aba=indicadores");
    expect(within(menu).getByRole("menuitem", { name: /3 lotes vencendo/u })).toHaveTextContent("Lote L-JAN de Iogurte vence em 4 dias");
    expect(within(menu).getByRole("menuitem", { name: /pedidos de compra aguardando aprovação/u })).toHaveAttribute("href", "/dashboard/compras?aba=pedidos");
    expect(within(menu).getByRole("menuitem", { name: /notas recebidas sem entrada/u })).toHaveAttribute("href", "/dashboard/compras?aba=notas");
    expect(within(menu).getByRole("menuitem", { name: /custo de compra em alta/u })).toHaveTextContent("Custo de Farinha subiu 12,5%");
    expect(within(menu).getByRole("menuitem", { name: /turno aberto há mais de 14 h/u })).toHaveTextContent("O mais antigo: Caixa 1, de Ana, aberto há 15 h");
    expect(within(menu).getByRole("menuitem", { name: /vendas offline com pendência/u })).toHaveAttribute("href", "/dashboard/caixa");
    expect(within(menu).getByRole("menuitem", { name: "Preferências de notificação" })).toHaveAttribute("href", NOTIFICATIONS_ROUTE);
  });

  it("SEG-13: quem aprova atendimento é avisado do número que mudou de dono; os outros nem pedem a leitura", async () => {
    const user = userEvent.setup();
    serve({ numberChanges: 1 });
    const { unmount } = mount();
    const menu = await openMenu(user);
    expect(await within(menu).findByRole("menuitem", { name: /1 número de telefone mudou de dono/u })).toHaveAttribute("href", "/dashboard/mensagens");
    unmount();
    accessState.options = { deny: [...NO_FISCAL], denyActions: [["inbox", "approve"]] };
    serve({ numberChanges: 1 });
    mount();
    expect(await within(await openMenu(user)).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(paths()).not.toContain("/api/inbox/number-changes");
  });

  it("reabrir o sino não repete os avisos", async () => {
    const user = userEvent.setup();
    serve({ belowMinimum: 2 });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem")).toHaveLength(2);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem")).toHaveLength(2);
  });

  it("zero em tudo: 'Nenhum aviso agora' (zero real do servidor, não falha)", async () => {
    const user = userEvent.setup();
    serve();
    mount();
    const menu = await openMenu(user);
    expect(await within(menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
  });

  it("nada anunciado sem funcionar: na fase atual (F4) o sino não pede nada de estoque, compras ou caixa", async () => {
    const user = userEvent.setup();
    serve(everything);
    mount("F4");
    const menu = await openMenu(user);
    expect(await within(menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(fake.calls).toHaveLength(0);
  });

  it("só pede a fonte a quem tem acesso a ela: sem estoque, sem caixa e sem aprovar compras, nada disso é pedido nem avisado", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: [...NO_FISCAL, "inventory", "pos"], denyActions: [["purchases", "approve"]] };
    serve(everything);
    mount();
    const menu = await openMenu(user);
    // Sobra o custo de compra (quem vê compras). Notas recebidas exigem notas recebidas: negadas aqui.
    expect(await within(menu).findByRole("menuitem", { name: /custo de compra em alta/u })).toBeInTheDocument();
    expect(within(menu).queryByText(/abaixo do mínimo|lotes vencendo|aprovação|turno|offline|sem entrada/u)).toBeNull();
    expect(paths()).not.toContain("/api/inventory/v2/analytics/replenishment");
    expect(paths()).not.toContain("/api/inventory/v2/lots/expiry-alerts");
    expect(paths()).not.toContain("/api/pos/v2/overview");
    expect(paths()).not.toContain("/api/purchases/orders");
    expect(paths()).not.toContain("/api/fiscal/v2/received");
  });

  it("G-10 (triagem O9): sem ver compras, o custo de compra não é pedido nem avisado (o resto segue)", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: [...NO_FISCAL, "purchases"] };
    serve(everything);
    mount();
    const menu = await openMenu(user);
    expect(await within(menu).findByRole("menuitem", { name: /7 produtos abaixo do mínimo/u })).toBeInTheDocument();
    expect(within(menu).queryByText(/custo de compra|aprovação|sem entrada/u)).toBeNull();
    expect(paths()).not.toContain("/api/purchases/costs/alerts");
    expect(paths()).not.toContain("/api/purchases/orders");
    expect(paths()).not.toContain("/api/fiscal/v2/received");
  });

  it("G-12 (triagem O9): o aviso de custo mostra o total do servidor (count), não o tamanho da página", async () => {
    const user = userEvent.setup();
    const page = Array.from({ length: 100 }, (_, index) => ({ id: `c${index}`, productName: `Produto ${index}`, message: `Custo de Produto ${index} subiu 12%`, increaseBp: 1200 }));
    serve({ costAlerts: page, costCount: 120 });
    mount();
    const menu = await openMenu(user);
    expect(await within(menu).findByRole("menuitem", { name: /120 produtos com o custo de compra em alta/u })).toHaveTextContent("Custo de Produto 0 subiu 12%");
    expect(within(menu).queryByText(/100 produtos/u)).toBeNull();
  });

  it("a nota sem entrada pede só as notas esperando há 3 dias (data limite exata no dia de Brasília), com o total do servidor", async () => {
    // G-09 (triagem O9): relógio fixo às 23 h de 19/12 em Brasília (02 h de 20/12 em UTC): o limite é 16/12, não 17/12.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T02:00:00.000Z"));
    try {
      const user = userEvent.setup();
      accessState.options = { deny: ["fiscal", "fiscal_setup"] };
      serve({ staleNotes: 6, notes: 9 });
      mount();
      const menu = await openMenu(user);
      expect(await within(menu).findByRole("menuitem", { name: /6 notas recebidas sem entrada há 3 dias ou mais/u })).toBeInTheDocument();
      const stale = fake.calls.find((call) => call.path === "/api/fiscal/v2/received" && call.query.to !== undefined)!;
      expect(stale.query).toMatchObject({ model: "nfe", providerStatus: "autorizada", entered: "nao", limit: 1, to: "2026-12-16" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("falha ao ler uma fonte: avisa que não conseguiu (nunca 'nenhum aviso') e as outras seguem", async () => {
    const user = userEvent.setup();
    serve({ belowMinimum: 3 });
    failWith(fake, "/api/pos/v2/overview", 500);
    mount();
    const menu = await openMenu(user);
    expect(await within(menu).findByText("Não foi possível ler os avisos de caixa. Tente de novo.")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /3 produtos abaixo do mínimo/u })).toBeInTheDocument();
    expect(within(menu).queryByText("Nenhum aviso agora.")).toBeNull();
    fake.failures.clear();
    await user.click(within(menu).getByRole("menuitem", { name: "Tentar de novo" }));
    await waitFor(() => expect(within(menu).queryByText(/Não foi possível ler/u)).toBeNull());
  });

  it("sem violações de acessibilidade (sino fechado, aberto com avisos e em 390 px)", async () => {
    const user = userEvent.setup();
    setViewport(390);
    serve(everything);
    accessState.options = { deny: ["fiscal", "fiscal_setup"] };
    mount();
    await screen.findByRole("button", { name: "Notificações, 7 avisos" });
    await expectNoAxeViolations(document.body);
    await user.click(screen.getByRole("button", { name: "Notificações, 7 avisos" }));
    await screen.findByRole("menu");
    await expectNoAxeViolations(document.body);
  });
});
