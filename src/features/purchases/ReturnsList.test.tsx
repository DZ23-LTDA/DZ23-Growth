import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { ReturnDetail } from "./ReturnDetail";
import { ReturnsList } from "./ReturnsList";
import { apiError, fakeApi, installFake, makeReturn, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;
const DEVOLUCAO = makeReturn();

function renderList(props: Partial<Parameters<typeof ReturnsList>[0]> = {}) {
  return renderPurchases(<ReturnsList canReturn onNew={vi.fn()} onOpen={vi.fn()} {...props} />);
}

describe("ReturnsList e ReturnDetail — devoluções de compra (F5-F1, auditoria O7)", () => {
  beforeEach(() => {
    server = newFake({ returns: [DEVOLUCAO] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("G-23: mostra o valor que saiu do estoque e o efeito na conta a pagar (do servidor)", async () => {
    renderList();
    const table = await screen.findByRole("table", { name: "Devoluções de compra" });
    expect(within(table).getByText(/R\$\s*45,00/u)).toBeInTheDocument();
    expect(within(table).getByText("Abatido na conta a pagar")).toBeInTheDocument();
  });

  it("P-d: Abrir entrega a devolução escolhida", async () => {
    const onOpen = vi.fn();
    renderList({ onOpen });
    await userEvent.click(await screen.findByRole("button", { name: /Abrir a devolução de 12\/12\/2026 — Moinho Sul/u }));
    expect(onOpen).toHaveBeenCalledWith(DEVOLUCAO.id);
  });

  it("P-d: o detalhe da devolução vem do servidor (motivo, itens, valor e conta a pagar)", async () => {
    renderPurchases(<ReturnDetail returnId={DEVOLUCAO.id} onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Devolução de compra" });
    expect(await within(panel).findByText("Embalagem avariada SINTETICO")).toBeInTheDocument();
    expect(within(panel).getByText("Abatido na conta a pagar")).toBeInTheDocument();
    expect(within(panel).getAllByText(/R\$\s*45,00/u).length).toBeGreaterThan(0);
    expect(await within(panel).findByText("Farinha de trigo")).toBeInTheDocument();
    expect(server.count("GET", new RegExp(`/api/purchases/returns/${DEVOLUCAO.id}$`, "u"))).toBe(1);
  });

  it("P-d: devolução que não existe (ou fora do perfil): avisa sem quebrar", async () => {
    renderPurchases(<ReturnDetail returnId="66666666-0000-4000-8000-000000000999" onOpenChange={vi.fn()} />);
    expect(await screen.findByText("Devolução não encontrada")).toBeInTheDocument();
  });

  it("P-d: detalhe sem valor (perfil sem custo): traço, nunca zero inventado", async () => {
    server.returns = [makeReturn({ id: DEVOLUCAO.id, valueCents: undefined, abatedCents: undefined, lines: DEVOLUCAO.lines.map((line) => ({ ...line, valueCents: undefined })) })];
    renderPurchases(<ReturnDetail returnId={DEVOLUCAO.id} onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Devolução de compra" });
    await within(panel).findByText("Embalagem avariada SINTETICO");
    expect(within(panel).queryByText(/R\$\s*0,00/u)).toBeNull();
  });

  it("P-d: com mais de 50 devoluções, pagina pelo servidor", async () => {
    server.returns = Array.from({ length: 55 }, () => makeReturn());
    renderList();
    await screen.findByText("Página 1 de 2");
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(server.last("GET", /\/api\/purchases\/returns$/u)?.arg).toMatchObject({ query: { limit: 50, offset: 50 } }));
  });

  it("G-23: sem devoluções, explica o que aparece aqui", async () => {
    server.returns = [];
    renderList();
    expect(await screen.findByText("Nenhuma devolução ainda")).toBeInTheDocument();
  });

  it("G-23: quem não aprova compras não vê Nova devolução", async () => {
    renderList({ canReturn: false });
    await screen.findByRole("table", { name: "Devoluções de compra" });
    expect(screen.queryByRole("button", { name: "Nova devolução" })).toBeNull();
  });

  it("G-23: erro do servidor: mensagem e Tentar de novo", async () => {
    server.failNext("GET", /\/api\/purchases\/returns$/u, apiError(500, "INTERNAL", "Falhou."));
    renderList();
    expect(await screen.findByText("Não foi possível carregar as devoluções")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("table", { name: "Devoluções de compra" })).toBeInTheDocument();
  });

  it("G-23: sem permissão (403): estado de acesso negado", async () => {
    server.failAlways("GET", /\/api\/purchases\/returns$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("G-23: 390 px vira cartões, sem tabela", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Devoluções de compra" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("G-23: não tem violações de acessibilidade (lista e detalhe)", async () => {
    const { container } = renderList();
    await screen.findByRole("table", { name: "Devoluções de compra" });
    await expectNoAxeViolations(container);
  });

  it("G-23: o detalhe não tem violações de acessibilidade e cabe em 390 px", async () => {
    setViewport(390);
    renderPurchases(<ReturnDetail returnId={DEVOLUCAO.id} onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Devolução de compra" });
    await within(panel).findByText("Embalagem avariada SINTETICO");
    expect(within(panel).queryByRole("table")).toBeNull();
    await expectNoAxeViolations(document.body);
  });
});
