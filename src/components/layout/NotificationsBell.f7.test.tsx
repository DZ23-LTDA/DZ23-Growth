import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderOperations } from "@/features/home/operations-test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { NotificationsBell } from "./NotificationsBell";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

/* F7-B7 (R-F7-48 e R-F7-52): prazo da autorização e webhook pausado no sino, só a partir da F7 e só para quem resolve. */
const CONSENT = "/api/finance/dunning/whatsapp-consent/alerts";
const WEBHOOKS = "/api/developer/webhooks/alerts";
const REQUESTS = "/api/connection-operations";
const aiRequest = (pedido: string) => ({
  pedido, titulo: "Enviar a proposta por e-mail", situacao: "incerto", resumo: "Proposta SINTETICO", valorCents: null, efeitos: [], destinatarios: [], mensagem: "Sem resultado.", conexao: "SINTETICO Assistente",
  quando: "2026-12-20T15:00:00.000Z", conferir: null, naoAconteceuApos: null as string | null, efeitoGravadoEm: null as string | null, conferencia: null,
});
const mocked = apiMock(api);
let calls: string[];
let answers: Record<string, () => unknown>;

const open = async () => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Notificações/u }));
  return { user, menu: await screen.findByRole("menu") };
};

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  accessState.options = { allow: ["finance_setup", "settings"] };
  answers = {
    [CONSENT]: () => ok({ items: [{ id: "whatsapp-autorizacao:2027-02-01:7", deadline: "2027-02-01", daysLeft: 7, withoutConsent: 12 }] }),
    [WEBHOOKS]: () => ok({ items: [{ id: "webhook-pausado:w1:2027-01-20T10:00:00.000Z", webhookId: "w1", name: "Destino SINTETICO", pausedAt: "2027-01-20T10:00:00.000Z", code: "HTTP_500" }] }),
    [REQUESTS]: () => ok({ itens: [], haMais: false }),
  };
  routeApi(mocked, { get: (path) => {
    // O fuso da empresa é lido por outros avisos; não é fonte daqui.
    if (path.endsWith("/settings")) return ok({ businessTimezone: "America/Sao_Paulo" });
    calls.push(path); const answer = answers[path]; if (!answer) throw new Error(`chamada inesperada: ${path}`); return answer(); } });
});

describe("sino — autorização na cobrança por WhatsApp e webhook pausado (F7-B7)", () => {
  it("mostra os dois avisos, com a data, a contagem e o lugar de resolver", async () => {
    renderOperations(<NotificationsBell phase="F7" />);
    await screen.findByRole("button", { name: "Notificações, 2 avisos" });
    const { menu } = await open();
    const consent = within(menu).getByRole("menuitem", { name: /faltam 7 dias/u });
    expect(consent).toHaveTextContent("Em 01/02/2027 a cobrança por WhatsApp passa a exigir autorização. 12 clientes ainda estão sem.");
    expect(consent).toHaveAttribute("href", "/dashboard/configuracoes/financeiro?aba=regua");
    expect(within(menu).getByRole("menuitem", { name: /Webhook pausado: Destino SINTETICO/u })).toHaveAttribute("href", "/dashboard/desenvolvedores");
    await expectNoAxeViolations(document.body);
  });

  it("no último dia e com um cliente, o texto fica no singular", async () => {
    answers[CONSENT] = () => ok({ items: [{ id: "whatsapp-autorizacao:2027-02-01:1", deadline: "2027-02-01", daysLeft: 1, withoutConsent: 1 }] });
    renderOperations(<NotificationsBell phase="F7" />);
    const { menu } = await open();
    expect(await within(menu).findByRole("menuitem", { name: /falta 1 dia/u })).toHaveTextContent("1 cliente ainda está sem.");
  });

  it("antes da F7 não pede nada; na F7, só pede a quem pode resolver", async () => {
    const before = renderOperations(<NotificationsBell phase="F6" />);
    await open();
    expect(calls).toEqual([]);
    before.unmount();
    accessState.options = { allow: ["finance_setup", "settings"], denyActions: [["settings", "edit"]] };
    renderOperations(<NotificationsBell phase="F7" />);
    await screen.findByRole("button", { name: "Notificações, 1 aviso" });
    expect([...calls].sort()).toEqual([REQUESTS, CONSENT]);
  });

  it("plano sem webhooks (403) não é falha; erro do servidor é, e tentar de novo resolve", async () => {
    answers[CONSENT] = () => ok({ items: [] });
    answers[WEBHOOKS] = () => { throw apiError(403, "BILLING_FEATURE_DISABLED", "Fora do plano."); };
    const denied = renderOperations(<NotificationsBell phase="F7" />);
    expect(await within((await open()).menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    denied.unmount();
    answers[WEBHOOKS] = () => { throw apiError(500, "INTERNAL", "Falhou."); };
    renderOperations(<NotificationsBell phase="F7" />);
    const { user, menu } = await open();
    expect(await within(menu).findByText("Não foi possível ler os avisos de webhooks. Tente de novo.")).toBeInTheDocument();
    answers[WEBHOOKS] = () => ok({ items: [] });
    await user.click(within(menu).getByRole("menuitem", { name: "Tentar de novo" }));
    await waitFor(() => expect(within(menu).getByText("Nenhum aviso agora.")).toBeInTheDocument());
  });

  it("F7-FIX-K4F: pedido de IA sem resultado aparece para quem o servidor diz que pode resolver, e leva ao lugar certo", async () => {
    accessState.options = { allow: [] };
    answers[REQUESTS] = () => ok({ itens: [aiRequest("p1")], haMais: false });
    const one = renderOperations(<NotificationsBell phase="F7" />);
    await screen.findByRole("button", { name: "Notificações, 1 aviso" });
    expect(within((await open()).menu).getByRole("menuitem", { name: /Pedido de IA sem resultado: Enviar a proposta por e-mail/u })).toHaveAttribute("href", "/dashboard/desenvolvedores/pedidos-das-ias?pedido=p1");
    expect(mocked.get).toHaveBeenCalledWith(REQUESTS, expect.objectContaining({ query: { situacao: "duvida", limit: 5 } }));
    one.unmount();
    answers[REQUESTS] = () => ok({ itens: ["p1", "p2", "p3", "p4", "p5"].map(aiRequest), haMais: true, proxima: "1~x" });
    const many = renderOperations(<NotificationsBell phase="F7" />);
    await screen.findByRole("button", { name: "Notificações, 1 aviso" });
    expect(within((await open()).menu).getByRole("menuitem", { name: /Mais de 5 pedidos de IA sem resultado/u })).toHaveAttribute("href", "/dashboard/desenvolvedores/pedidos-das-ias");
    many.unmount();
    // Quem o servidor não deixa ver recebe a lista vazia: nenhum aviso, e nenhum erro.
    answers[REQUESTS] = () => ok({ itens: [], haMais: false, proxima: null });
    const none = renderOperations(<NotificationsBell phase="F7" />);
    expect(await within((await open()).menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    none.unmount();
    answers[REQUESTS] = () => { throw apiError(500, "INTERNAL", "Falhou."); };
    renderOperations(<NotificationsBell phase="F7" />);
    expect(await within((await open()).menu).findByText("Não foi possível ler os avisos de pedidos de IA. Tente de novo.")).toBeInTheDocument();
  });

  it("F7-FIX-K4G: enquanto a ação pode terminar, o sino pergunta de novo; terminou, avisa com outro texto", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      accessState.options = { allow: [] };
      answers[REQUESTS] = () => ok({ itens: [{ ...aiRequest("p1"), naoAconteceuApos: "2099-01-01T00:00:00.000Z" }, aiRequest("p2")], haMais: false, proxima: null });
      renderOperations(<NotificationsBell phase="F7" />);
      await screen.findByRole("button", { name: "Notificações, 1 aviso" });
      answers[REQUESTS] = () => ok({ itens: [{ ...aiRequest("p1"), efeitoGravadoEm: "2026-12-20T15:08:00.000Z" }, aiRequest("p2")], haMais: false, proxima: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      await screen.findByRole("button", { name: "Notificações, 2 avisos" });
      const before = calls.filter((path) => path === REQUESTS).length;
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(calls.filter((path) => path === REQUESTS)).toHaveLength(before);
    } finally { vi.useRealTimers(); }
    const { menu } = await open();
    expect(within(menu).getByRole("menuitem", { name: /Pedido de IA terminou: Enviar a proposta por e-mail/u })).toHaveAttribute("href", "/dashboard/desenvolvedores/pedidos-das-ias?pedido=p1");
    expect(within(menu).getByRole("menuitem", { name: /Pedido de IA sem resultado: Enviar a proposta por e-mail/u })).toBeInTheDocument();
  });
});