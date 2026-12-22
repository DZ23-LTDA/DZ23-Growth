import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { ReceivedNotesList } from "./ReceivedNotesList";
import { apiError, fakeApi, installFake, makeReceivedNote, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

function renderList(props: Partial<Parameters<typeof ReceivedNotesList>[0]> = {}) {
  return renderPurchases(<ReceivedNotesList canEnter onEnter={vi.fn()} {...props} />);
}

describe("ReceivedNotesList — notas para dar entrada (F5-F1, auditoria O7)", () => {
  beforeEach(() => {
    server = newFake({ received: [makeReceivedNote()] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("G-05: pede ao servidor só NF-e autorizada sem entrada, com página", async () => {
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(server.last("GET", /\/api\/fiscal\/v2\/received$/u)?.arg).toMatchObject({ query: { model: "nfe", providerStatus: "autorizada", entered: "nao", limit: 50, offset: 0 } });
  });

  it("G-05: com 120 notas aptas, pagina pelo servidor e mostra a segunda página", async () => {
    server.received = Array.from({ length: 120 }, (_, index) => makeReceivedNote({ issuerName: `Fornecedor ${index + 1} SINTETICO` }));
    renderList();
    await screen.findByText("Página 1 de 3");
    expect(screen.getByText("Fornecedor 1 SINTETICO")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(server.last("GET", /\/api\/fiscal\/v2\/received$/u)?.arg).toMatchObject({ query: { model: "nfe", offset: 50 } }));
    expect(await screen.findByText("Fornecedor 51 SINTETICO")).toBeInTheDocument();
  });

  it("G-05: nota apta além das 50 primeiras (CT-e e já lançadas na frente) aparece", async () => {
    const cte = Array.from({ length: 60 }, () => makeReceivedNote({ model: "cte" }));
    server.received = [...cte, makeReceivedNote({ issuerName: "Nota apta SINTETICO" })];
    renderList();
    expect(await screen.findByText("Nota apta SINTETICO")).toBeInTheDocument();
  });

  it("G-24: sem nota apta, explica que a lista só traz NF-e autorizada que ainda não deu entrada", async () => {
    server.received = [makeReceivedNote({ model: "cte" })];
    renderList();
    expect(await screen.findByText("Nenhuma nota para dar entrada")).toBeInTheDocument();
    expect(screen.getByText(/só traz NF-e autorizada que ainda não deu entrada/u)).toBeInTheDocument();
  });

  it("G-23: quem não cria compra vê as notas sem o botão Dar entrada", async () => {
    renderList({ canEnter: false });
    const table = await screen.findByRole("table", { name: "Notas recebidas" });
    expect(within(table).getByText("O seu perfil não cria compras.")).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: /Dar entrada/u })).toBeNull();
  });

  it("G-23: Dar entrada entrega a nota escolhida", async () => {
    const onEnter = vi.fn();
    renderList({ onEnter });
    await userEvent.click(await screen.findByRole("button", { name: /Dar entrada na nota de Moinho Sul SINTETICO/u }));
    expect(onEnter).toHaveBeenCalledWith(expect.objectContaining({ issuerName: "Moinho Sul SINTETICO" }));
  });

  it("G-23: erro do servidor: mensagem e Tentar de novo", async () => {
    server.failNext("GET", /\/api\/fiscal\/v2\/received$/u, apiError(500, "INTERNAL", "Falhou."));
    renderList();
    expect(await screen.findByText("Não foi possível carregar as notas recebidas")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/u }));
    expect(await screen.findByRole("table", { name: "Notas recebidas" })).toBeInTheDocument();
  });

  it("G-23: sem permissão (403): estado de acesso negado", async () => {
    server.failAlways("GET", /\/api\/fiscal\/v2\/received$/u, apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."));
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("G-23: 390 px vira cartões, sem tabela", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Notas recebidas" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("G-23: não tem violações de acessibilidade", async () => {
    const { container } = renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    await expectNoAxeViolations(container);
  });
});
