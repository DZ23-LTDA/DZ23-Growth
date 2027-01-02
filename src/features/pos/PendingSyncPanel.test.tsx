import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { PendingSyncPanel } from "./PendingSyncPanel";
import { HASH, HASH_REABRIR, apiError, fakeApi, fakePosService, installPosFake, makeOfflineSale, makeReceipt, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, service: null as null | ReturnType<typeof import("./test-utils").fakePosService> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

const queued = (clientSaleId: string, state: string, reason: string | null = null) => ({
  id: `t:empresa-a:${clientSaleId}`, clientSaleId, soldAt: "2026-12-19T12:30:00.000Z", state, reason,
  items: [{ productId: "p", name: "Pão francês SINTETICO", qtyMilli: 1000, unitPriceCents: 110, discountCents: 0 }],
  payments: [{ method: "dinheiro", amountCents: 110 }],
});

describe("PendingSyncPanel — pendências do caixa (F5-D7, ADR-0008 §2.9)", () => {
  beforeEach(() => {
    server = newPosFake({ offlineSales: [makeOfflineSale(), makeOfflineSale({ id: "aaaa0000-0000-4000-8000-000000000201", state: "recusada", reasonCode: "POS_DEVICE_NOT_REGISTERED", reasonMessage: "Este aparelho não está registrado no caixa desta empresa.", conflicts: [], saleId: null })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    mocks.service = fakePosService();
    mocks.service.posService.offline.list.mockResolvedValue([queued("11110000-0000-4000-8000-000000000001", "na_fila"), queued("11110000-0000-4000-8000-000000000002", "enviando")]);
  });

  it("lista a fila deste aparelho e as pendências do servidor com o estado e o motivo", async () => {
    const { container } = renderPos(<PendingSyncPanel />);
    const local = await screen.findByRole("list", { name: "Vendas na fila deste aparelho" });
    expect(within(local).getAllByText("Na fila")).toHaveLength(1);
    expect(within(local).getByText("Enviando")).toBeInTheDocument();
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    expect(within(remote).getByText("Pendência de estoque")).toBeInTheDocument();
    expect(within(remote).getByText("Recusada")).toBeInTheDocument();
    expect(within(remote).getByText("Este aparelho não está registrado no caixa desta empresa.")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("SEG-13: a venda fora do normal aparece com o motivo em português para quem aprova vendas, sem botão de decisão", async () => {
    server = newPosFake({ offlineSales: [
      makeOfflineSale({ id: "aaaa0000-0000-4000-8000-000000000301", state: "aceita", operatorName: "Bia SINTETICO", conflicts: [{ kind: "fora_do_normal", reasons: ["valor_alto", "dia_da_virada", "motivo_novo"] }] }),
      makeOfflineSale({ id: "aaaa0000-0000-4000-8000-000000000302", state: "aceita", conflicts: [] }),
    ] });
    installPosFake(mockedApi, server);
    const { container } = renderPos(<PendingSyncPanel />);
    const region = await screen.findByRole("region", { name: "Vendas fora do normal" });
    expect(within(region).getAllByRole("listitem")).toHaveLength(1);
    expect(within(region).getByText("Fora do normal: valor muito acima do costume; pela hora do aparelho foi feita antes da mudança do imposto, mas o sistema só confirmou depois: a nota sai com o dia em que a venda chegou, e quem confere isso é o contador; venda diferente do costume.")).toBeInTheDocument();
    expect(within(region).getByText(/por Bia SINTETICO/u)).toBeInTheDocument();
    expect(within(region).queryByRole("button")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("SEG-13: quem não aprova vendas não pede nem vê a lista de fora do normal", async () => {
    mocks.access.options = { denyActions: [["sales", "approve"]] };
    renderPos(<PendingSyncPanel />);
    await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    expect(screen.queryByRole("region", { name: "Vendas fora do normal" })).toBeNull();
    expect(mockedApi.get.mock.calls.some(([, options]) => (options as { query?: { unusual?: string } } | undefined)?.query?.unusual !== undefined)).toBe(false);
  });

  it("FIX-F6-FINAL: a venda que ainda está na fila reabre o comprovante guardado no aparelho", async () => {
    const user = userEvent.setup();
    mocks.service!.posService.offline.deviceReceipt.mockResolvedValue({ ...makeReceipt({ client: null }), pendingSend: true });
    renderPos(<PendingSyncPanel />);
    const local = await screen.findByRole("list", { name: "Vendas na fila deste aparelho" });
    await user.click(within(local).getAllByRole("button", { name: /^Comprovante da venda/u })[0]!);
    expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("Venda ainda não enviada");
    expect(mocks.service!.posService.offline.deviceReceipt).toHaveBeenCalledWith("11110000-0000-4000-8000-000000000001");
  });

  it("SEG-13: quem aprova vendas aprova ou contesta a venda abaixo do limite de desconto; quem não aprova não vê", async () => {
    const user = userEvent.setup();
    server.offlineSales.push(makeOfflineSale({ id: "aaaa0000-0000-4000-8000-000000000301", state: "aceita", conflicts: [], operatorName: "Caixa 1", approval: { state: "pendente", diffCents: 1250, decidedAt: null, decidedBy: null, reason: null } }));
    const first = renderPos(<PendingSyncPanel />);
    const waiting = await screen.findByRole("list", { name: "Vendas esperando aprovação" });
    expect(waiting).toHaveTextContent(/por Caixa 1/u);
    expect(waiting).toHaveTextContent(/12,50 abaixo do catálogo/u);
    await expectNoAxeViolations(first.container);
    await user.click(within(waiting).getByRole("button", { name: /^Contestar a venda/u }));
    const dialog = await screen.findByRole("dialog", { name: "Contestar a venda" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Desconto sem autorização");
    await user.click(within(dialog).getByRole("button", { name: "Contestar a venda" }));
    await waitFor(() => expect(server.last("POST", /\/contest$/u)?.arg).toEqual({ reason: "Desconto sem autorização" }));
    first.unmount();

    mocks.access.options = { denyActions: [["sales", "approve"]] };
    renderPos(<PendingSyncPanel />);
    await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    expect(screen.queryByRole("list", { name: "Vendas esperando aprovação" })).not.toBeInTheDocument();
  });

  it("SEG-13: venda no preço certo que espera conferência aparece como \"A conferir\", sem diferença de preço", async () => {
    server.offlineSales.push(makeOfflineSale({ id: "aaaa0000-0000-4000-8000-000000000302", state: "aceita", conflicts: [], operatorName: "Caixa 1", approval: { state: "pendente", diffCents: 0, decidedAt: null, decidedBy: null, reason: null } }));
    renderPos(<PendingSyncPanel />);
    const waiting = await screen.findByRole("list", { name: "Vendas esperando aprovação" });
    expect(waiting).toHaveTextContent(/A conferir/u);
    expect(waiting).not.toHaveTextContent(/abaixo do catálogo/u);
    expect(await screen.findByRole("list", { name: "Vendas que chegaram da fila" })).toHaveTextContent(/A conferir/u);
  });

  it("SEG-13: com muitas vendas, as duas listas avisam que há mais e chegam até a última", async () => {
    const user = userEvent.setup();
    const id = (index: number) => `bbbb0000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    server.offlineSales = Array.from({ length: 201 }, (_, index) => makeOfflineSale({ id: id(index), state: "aceita", conflicts: [], operatorName: `Caixa ${index}`, approval: { state: "pendente", diffCents: 100, decidedAt: null, decidedBy: null, reason: null } }));
    renderPos(<PendingSyncPanel />);
    for (const [name, more] of [["Vendas esperando aprovação", "Mostrar mais vendas esperando aprovação"], ["Vendas que chegaram da fila", "Mostrar mais vendas da fila"]] as const) {
      const list = await screen.findByRole("list", { name });
      while (list.children.length < 201) {
        const before = list.children.length;
        await user.click(screen.getByRole("button", { name: more }));
        await waitFor(() => expect(list.children.length).toBeGreaterThan(before));
      }
      expect(screen.queryByRole("button", { name: more })).not.toBeInTheDocument();
    }
  }, 30_000);

  it("baixar agora usa a prévia do servidor", async () => {
    const user = userEvent.setup();
    renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    await user.click(within(remote).getByRole("button", { name: "Baixar agora" }));
    const dialog = await screen.findByRole("dialog", { name: "Baixar agora" });
    await user.click(within(dialog).getByRole("button", { name: "Confirmar a baixa" }));
    await waitFor(() => expect(server.last("POST", /\/stock-now$/u)?.arg).toEqual({ previewHash: HASH }));
  });

  it("estornar exige motivo e manda o hash do cancelamento", async () => {
    const user = userEvent.setup();
    renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    await user.click(within(remote).getByRole("button", { name: "Estornar" }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar a venda" });
    const confirm = within(dialog).getByRole("button", { name: "Estornar a venda" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Motivo"), "Mercadoria devolvida pelo cliente");
    await user.click(confirm);
    await waitFor(() => expect(server.last("POST", /\/reverse$/u)?.arg).toEqual({ previewHash: HASH_REABRIR, reason: "Mercadoria devolvida pelo cliente" }));
  });

  it("G-08: estornar com a prévia ainda carregando fica desabilitado (sem clique morto)", async () => {
    const user = userEvent.setup();
    server.holds.push({ method: "GET", path: /\/resolve-preview$/u });
    renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    await user.click(within(remote).getByRole("button", { name: "Estornar" }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar a venda" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Mercadoria devolvida pelo cliente");
    expect(within(dialog).getByText("Carregando a prévia…")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Estornar a venda" })).toBeDisabled();
  });

  it("G-08: estornar com a prévia velha (409) busca a prévia nova e o novo envio leva o hash novo", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "POST", path: /\/reverse$/u, error: apiError(409, "POS_SALE_PREVIEW_STALE", "A venda mudou depois da prévia: confira e confirme de novo."), once: true });
    renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    await user.click(within(remote).getByRole("button", { name: "Estornar" }));
    const dialog = await screen.findByRole("dialog", { name: "Estornar a venda" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Mercadoria devolvida pelo cliente");
    await within(dialog).findByText(/Venda de/u);
    await user.click(within(dialog).getByRole("button", { name: "Estornar a venda" }));
    expect(await within(dialog).findByText(/A venda mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.all("GET", /\/resolve-preview$/u)).toHaveLength(2));
  });

  it("sem pos.edit não vê Baixar agora; sem pos.delete não vê Estornar", async () => {
    mocks.access.options = { denyActions: [["pos", "edit"], ["pos", "delete"]] };
    renderPos(<PendingSyncPanel />);
    const remote = await screen.findByRole("list", { name: "Vendas que chegaram da fila" });
    expect(within(remote).queryByRole("button", { name: "Baixar agora" })).toBeNull();
    expect(within(remote).queryByRole("button", { name: "Estornar" })).toBeNull();
  });

  it("FIX-O13C (R2-B-01): a recusa só deste aparelho diz qual turno ela segura (o dela) e a de turno anterior fica como aviso, sem sumir", async () => {
    const turnoAtual = "b2b2b2b2-0000-4000-8000-000000000002";
    mocks.service!.summary.shiftId = turnoAtual;
    mocks.service!.posService.offline.list.mockResolvedValue([
      { ...queued("11110000-0000-4000-8000-000000000003", "recusada", "Corpo fora do formato."), shiftId: turnoAtual, offlineSaleId: null },
      { ...queued("11110000-0000-4000-8000-000000000004", "recusada", "Corpo fora do formato."), shiftId: "b2b2b2b2-0000-4000-8000-000000000001", offlineSaleId: null },
      { ...queued("11110000-0000-4000-8000-000000000005", "recusada", "Aparelho não registrado."), shiftId: turnoAtual, offlineSaleId: "off-guardada" },
    ]);
    const { container } = renderPos(<PendingSyncPanel />);
    const local = await screen.findByRole("list", { name: "Vendas na fila deste aparelho" });
    expect(within(local).getAllByText("Recusada")).toHaveLength(3);
    expect(await within(local).findByText(/O servidor não guardou esta venda: ela segura o fechamento deste turno/u)).toBeInTheDocument();
    expect(within(local).getByText(/de um turno anterior: não segura mais o fechamento/u)).toBeInTheDocument();
    // A recusa guardada no servidor não ganha aviso local (aparece em "Vendas que chegaram da fila").
    expect(within(local).getAllByText(/O servidor não guardou esta venda|de um turno anterior/u)).toHaveLength(2);
    await expectNoAxeViolations(container);
  });

  it("R27: venda sem internet para cliente que pode ser órgão público: a pendência diz por que a nota não sai e o que fazer", async () => {
    server.offlineSales = [makeOfflineSale({ conflicts: [{ kind: "comprador_publico", code: "PUBLIC_BUYER_UNCONFIRMED", message: "O cadastro deste cliente não diz se ele é particular ou órgão público.", nextStep: "Responda no cadastro do cliente." }] })];
    renderPos(<PendingSyncPanel />);
    expect(await screen.findByText(/não diz se ele é particular ou órgão público.*a nota dela não sai assim.*Responda no cadastro do cliente/u)).toBeInTheDocument();
  });

  it("Enviar agora roda a sincronização", async () => {
    const user = userEvent.setup();
    renderPos(<PendingSyncPanel />);
    await user.click(await screen.findByRole("button", { name: "Enviar agora" }));
    await waitFor(() => expect(mocks.service!.posService.syncOffline).toHaveBeenCalled());
  });
});
