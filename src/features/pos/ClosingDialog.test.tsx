import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { ClosingDialog } from "./ClosingDialog";
import { HASH, HASH_FORCAR, SHIFT, apiError, fakeApi, installPosFake, makeClosingPreview, makeShift, makeTef, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

function renderClosing(canApprove = false, status: "aberto" | "fechando" = "fechando") {
  const shift = makeShift({ status });
  server.current = shift;
  const onDone = vi.fn();
  const view = renderPos(<ClosingDialog open onOpenChange={vi.fn()} shift={shift} canApprove={canApprove} onDone={onDone} />);
  return { onDone, ...view };
}

async function typeCount(dialog: HTMLElement, method: string, value: string) {
  const input = within(dialog).getByLabelText(`Contado em ${method}`);
  await userEvent.clear(input);
  await userEvent.type(input, value);
}

describe("ClosingDialog — fechamento por forma de pagamento (F5-D7, ADR-0008 §2.3)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
  });

  it("uma linha por forma com o esperado do servidor", async () => {
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const table = await within(dialog).findByRole("list", { name: "Contagem por forma" });
    expect(within(table).getByText("Dinheiro")).toBeInTheDocument();
    expect(within(table).getByText(/R\$\s*75,50/u)).toBeInTheDocument();
    expect(within(table).getByText(/R\$\s*10,00/u)).toBeInTheDocument();
  });

  it("fechamento exige justificativa na diferença", async () => {
    const user = userEvent.setup();
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("list", { name: "Contagem por forma" });
    await typeCount(dialog, "Dinheiro", "75,00");
    await typeCount(dialog, "Pix", "10,00");
    await typeCount(dialog, "Crédito", "49,90");
    const justification = within(dialog).getByLabelText("Justificativa da diferença em Dinheiro");
    expect(within(dialog).getByRole("button", { name: "Fechar o turno" })).toBeDisabled();
    await user.type(justification, "Faltou");
    expect(within(dialog).getByRole("button", { name: "Fechar o turno" })).toBeDisabled();
    await user.type(justification, " troco no fim do dia");
    await user.click(within(dialog).getByRole("button", { name: "Fechar o turno" }));
    await waitFor(() => expect(server.last("POST", /\/close$/u)).toBeTruthy());
    expect(server.last("POST", /\/close$/u)!.arg).toMatchObject({
      previewHash: HASH,
      informed: [
        { method: "dinheiro", informedCents: 7500, justification: "Faltou troco no fim do dia" },
        { method: "pix", informedCents: 1000 },
        { method: "credito", informedCents: 4990 },
      ],
    });
    const result = await within(dialog).findByRole("region", { name: "Resultado do fechamento" });
    expect(within(result).getByText(/divergência/iu)).toBeInTheDocument();
    expect(within(result).getByText(/-R\$\s*0,50|−R\$\s*0,50|R\$\s*-0,50/u)).toBeInTheDocument();
  });

  it("fechamento cego esconde o esperado até o informado", async () => {
    const user = userEvent.setup();
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), {
      blind: true, lines: [{ method: "dinheiro", expectedCents: null }, { method: "pix", expectedCents: null }, { method: "credito", expectedCents: null }],
    });
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("list", { name: "Contagem por forma" });
    expect(within(dialog).getByText(/Fechamento cego/u)).toBeInTheDocument();
    expect(within(dialog).queryByText(/R\$\s*75,50/u)).toBeNull();
    await typeCount(dialog, "Dinheiro", "75,00");
    await typeCount(dialog, "Pix", "10,00");
    await typeCount(dialog, "Crédito", "49,90");
    // Sem o esperado, a tela não sabe da diferença: o servidor responde quais formas precisam de justificativa.
    await user.click(within(dialog).getByRole("button", { name: "Fechar o turno" }));
    const justification = await within(dialog).findByLabelText("Justificativa da diferença em Dinheiro");
    expect(within(dialog).queryByText(/R\$\s*75,50/u)).toBeNull();
    await user.type(justification, "Faltou troco no fim do dia");
    await user.click(within(dialog).getByRole("button", { name: "Fechar o turno" }));
    const result = await within(dialog).findByRole("region", { name: "Resultado do fechamento" });
    expect(within(result).getByText(/R\$\s*75,50/u)).toBeInTheDocument();
  });

  it("cego exige passar por 'fechando': com o turno aberto, pede para iniciar o fechamento", async () => {
    server.closingPreview = makeClosingPreview(makeShift({ status: "aberto" }), { blind: true, lines: [{ method: "dinheiro", expectedCents: null }] });
    renderClosing(false, "aberto");
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    expect(await within(dialog).findByText(/Inicie o fechamento antes de contar/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Fechar o turno" })).toBeNull();
  });

  it("cartão lado a lado: registrado no caixa × aprovado na maquininha", async () => {
    server.tef = [makeTef({ status: "aprovada", amountCents: 4990, nsu: "123456" })];
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const credit = await within(dialog).findByRole("group", { name: "Crédito" });
    expect(within(credit).getByText(/Registrado no caixa/u)).toBeInTheDocument();
    expect(await within(credit).findByText(/Aprovado na maquininha: 1 cobrança/u)).toBeInTheDocument();
    expect(within(credit).getByText(/NSU 123456/u)).toBeInTheDocument();
    expect(server.last("GET", /\/api\/pos\/v2\/tef\/transactions$/u)?.arg).toMatchObject({ query: { shiftId: SHIFT, status: "aprovada" } });
  });

  it("FIX-O10B: cobrança de cartão sem solução segura o fechamento: o aviso diz quantas e só quem aprova força", async () => {
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), {
      guard: { allowed: false, devices: [], cards: { approvedWithoutSale: 1, pendente: 0, incerta: 2 } },
    });
    const first = renderClosing(false);
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(/1 aprovada sem venda/u);
    expect(alert).toHaveTextContent(/2 incertas/u);
    expect(within(dialog).queryByText(/aparelho/u)).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Fechar o turno" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Forçar fechamento" })).toBeNull();
    first.unmount();
    renderClosing(true);
    const again = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(again).findByRole("alert");
    expect(within(again).getByRole("button", { name: "Forçar fechamento" })).toBeInTheDocument();
  });

  it("guarda de pendência offline: mostra aparelhos, quantidade e a venda mais antiga; só quem aprova força", async () => {
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), {
      guard: { allowed: false, devices: [{ deviceId: "d4d4d4d4-0000-4000-8000-000000000005", pendingCount: 3, lastHeartbeatAt: "2026-12-19T13:00:00.000Z", oldestSoldAt: "2026-12-19T12:40:00.000Z" }] },
    });
    const first = renderClosing(false);
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const guard = await within(dialog).findByRole("alert");
    expect(guard).toHaveTextContent(/1 aparelho/u);
    expect(guard).toHaveTextContent(/3 vendas sem enviar/u);
    expect(guard).toHaveTextContent(/19\/12\/2026/u);
    expect(within(dialog).queryByRole("button", { name: "Forçar fechamento" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Fechar o turno" })).toBeNull();
    first.unmount();

    renderClosing(true);
    const again = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(again).findByRole("alert");
    await typeCount(again, "Dinheiro", "75,50");
    await typeCount(again, "Pix", "10,00");
    await typeCount(again, "Crédito", "49,90");
    await userEvent.click(within(again).getByRole("button", { name: "Forçar fechamento" }));
    const force = await screen.findByRole("dialog", { name: "Forçar fechamento" });
    await userEvent.type(within(force).getByLabelText("Motivo"), "Tablet quebrado sem enviar a fila");
    await userEvent.click(within(force).getByRole("button", { name: "Forçar fechamento" }));
    await waitFor(() => expect(server.last("POST", /\/force-close$/u)).toBeTruthy());
    expect(server.last("POST", /\/force-close$/u)!.arg).toMatchObject({ previewHash: HASH_FORCAR, reason: "Tablet quebrado sem enviar a fila", informed: expect.any(Array) });
  });

  it("G-02: forçar com a prévia velha (409) refaz a prévia e o novo envio leva o hash novo", async () => {
    const user = userEvent.setup();
    const blocked = { allowed: false, devices: [{ deviceId: "d4d4d4d4-0000-4000-8000-000000000005", pendingCount: 1, lastHeartbeatAt: null, oldestSoldAt: "2026-12-19T12:40:00.000Z" }] };
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), { guard: blocked });
    server.failures.push({ method: "POST", path: /\/force-close$/u, error: apiError(409, "POS_SHIFT_PREVIEW_STALE", "A prévia do fechamento mudou."), once: true });
    renderClosing(true);
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("alert");
    await typeCount(dialog, "Dinheiro", "75,50");
    await typeCount(dialog, "Pix", "10,00");
    await typeCount(dialog, "Crédito", "49,90");
    await user.click(within(dialog).getByRole("button", { name: "Forçar fechamento" }));
    let force = await screen.findByRole("dialog", { name: "Forçar fechamento" });
    // Enquanto isso, um aparelho sincronizou: o servidor tem outra guarda e outro hash de forçar.
    const novoHash = "e".repeat(64);
    server.closingPreview = makeClosingPreview(makeShift({ status: "fechando" }), { guard: blocked, forceClosePreviewHash: novoHash });
    await user.type(within(force).getByLabelText("Motivo"), "Tablet quebrado sem enviar a fila");
    await user.click(within(force).getByRole("button", { name: "Forçar fechamento" }));
    expect(await within(dialog).findByText("A conferência mudou: confira a guarda e force de novo.")).toBeInTheDocument();
    await waitFor(() => expect(server.all("GET", /\/closing-preview$/u)).toHaveLength(2));
    await user.click(await within(dialog).findByRole("button", { name: "Forçar fechamento" }));
    force = await screen.findByRole("dialog", { name: "Forçar fechamento" });
    await user.type(within(force).getByLabelText("Motivo"), "Tablet quebrado sem enviar a fila");
    await user.click(within(force).getByRole("button", { name: "Forçar fechamento" }));
    await waitFor(() => expect(server.all("POST", /\/force-close$/u)).toHaveLength(2));
    const [first, second] = server.all("POST", /\/force-close$/u) as Array<{ arg: { previewHash: string; idempotencyKey: string } }>;
    expect(first!.arg.previewHash).toBe(HASH_FORCAR);
    expect(second!.arg.previewHash).toBe(novoHash);
    expect(second!.arg.idempotencyKey).not.toBe(first!.arg.idempotencyKey);
  });

  it("P-D7-b: o aprovado na maquininha é o resumo do servidor (quantidade e valor), ao lado do registrado no caixa", async () => {
    // A lista tem 1 cobrança, mas o resumo do servidor diz 2 (uma é de outra página): a tela mostra o do servidor, sem somar.
    server.tef = [makeTef({ status: "aprovada", amountCents: 4990, nsu: "123456" })];
    server.tefSummary = { approved: { credito: { count: 2, amountCents: 9980 } }, open: { pendente: 0, incerta: 1, desfazendo: 0 }, approvedWithoutSale: 1 };
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const credit = await within(dialog).findByRole("group", { name: "Crédito" });
    expect(await within(credit).findByText("Aprovado na maquininha: 2 cobranças · R$ 99,80")).toBeInTheDocument();
    expect(within(credit).getByText(/Registrado no caixa: R\$\s*49,90/u)).toBeInTheDocument();
    expect(within(dialog).getByText("Na maquininha: 1 cobrança em aberto e 1 aprovada sem venda. Consulte antes de fechar.")).toBeInTheDocument();
    expect(server.last("GET", /\/api\/pos\/v2\/tef\/shifts\/[^/]+\/summary$/u)?.path).toBe(`/api/pos/v2/tef/shifts/${SHIFT}/summary`);
  });

  // JUNCAO-O11 (triagem O10, T8 b): cobrança com desfazimento em curso não segura o fechamento (decisão FIX-F5-O2), mas se o
  // desfazimento falhar ela vira "aprovada sem venda" num turno já fechado: a tela avisa à parte, com a próxima ação.
  it("cobrança com desfazimento em curso: aviso próprio antes de fechar", async () => {
    server.tefSummary = { approved: {}, open: { pendente: 0, incerta: 0, desfazendo: 2 }, approvedWithoutSale: 0 };
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    expect(await within(dialog).findByText("2 cobranças de cartão com desfazimento em curso. Se o desfazimento falhar, a cobrança vira aprovada sem venda depois do fechamento: confira na maquininha antes de fechar.")).toBeInTheDocument();
  });
  it("acessibilidade: sem violação", async () => {
    renderClosing();
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    await within(dialog).findByRole("list", { name: "Contagem por forma" });
    await expectNoAxeViolations(document.body);
  });
});
