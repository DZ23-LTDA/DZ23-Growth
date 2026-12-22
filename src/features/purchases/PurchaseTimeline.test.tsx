import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { PurchaseTimeline } from "./PurchaseTimeline";
import { apiError, fakeApi, installFake, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePurchases;
const PEDIDO = "22222222-0000-4000-8000-000000000777";

describe("PurchaseTimeline — histórico do pedido (F5-F1, auditoria O7)", () => {
  beforeEach(() => {
    server = newFake();
    server.events = [
      { id: "e1", orderId: PEDIDO, kind: "criado", fromStatus: null, toStatus: "rascunho", details: {}, occurredAt: "2026-12-31T01:30:00.000Z", createdBy: "u" },
      { id: "e2", orderId: PEDIDO, kind: "cancelado", fromStatus: "rascunho", toStatus: "cancelado", details: { reason: "Fornecedor desistiu SINTETICO" }, occurredAt: "2026-12-31T02:00:00.000Z", createdBy: "u" },
    ];
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    setViewport(1280);
  });

  it("G-23: mostra os eventos na ordem do servidor, com o horário de Brasília e o motivo", async () => {
    renderPurchases(<PurchaseTimeline orderId={PEDIDO} />);
    const list = await screen.findByRole("list", { name: "Histórico do pedido" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Pedido criado");
    expect(items[0]).toHaveTextContent("30/12/2026");
    expect(items[1]).toHaveTextContent("Motivo: Fornecedor desistiu SINTETICO");
  });

  it("G-23: sem eventos, diz que nada foi registrado", async () => {
    server.events = [];
    renderPurchases(<PurchaseTimeline orderId={PEDIDO} />);
    expect(await screen.findByText("Nada registrado neste pedido ainda.")).toBeInTheDocument();
  });

  it("G-23: erro do servidor: mensagem e Tentar de novo", async () => {
    server.failNext("GET", /\/timeline$/u, apiError(500, "INTERNAL", "Falhou."));
    renderPurchases(<PurchaseTimeline orderId={PEDIDO} />);
    expect(await screen.findByText("Não foi possível carregar o histórico")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("list", { name: "Histórico do pedido" })).toBeInTheDocument();
  });

  it("G-23: sem permissão (403): diz que não pode ver o histórico", async () => {
    server.failAlways("GET", /\/timeline$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderPurchases(<PurchaseTimeline orderId={PEDIDO} />);
    expect(await screen.findByText("Sem permissão para ver o histórico")).toBeInTheDocument();
  });

  it("G-23: 390 px e axe", async () => {
    setViewport(390);
    const { container } = renderPurchases(<PurchaseTimeline orderId={PEDIDO} />);
    await screen.findByRole("list", { name: "Histórico do pedido" });
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
