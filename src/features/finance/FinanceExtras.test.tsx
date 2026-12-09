import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { financeErrorInfo, listTitles } from "./api";
import { AttachmentsField } from "./AttachmentsField";
import { ChargeDialog } from "./ChargeDialog";
import { RecurrenceForm } from "./RecurrenceForm";
import { CAT_ALUGUEL, DOC_ID, PARC_1, PARC_2, apiError, financeRoutes, newFake, renderFinance, type FakeFinance } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: make } = await import("@/test/access");
  return { useAccess: () => make() };
});
vi.mock("sonner", () => ({ toast: mocks.toast }));

const mockedApi = apiMock(api);
let server: FakeFinance;

beforeEach(() => {
  server = newFake();
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  routeApi(mockedApi, financeRoutes(server));
  for (const fn of Object.values(mocks.toast)) fn.mockReset();
});

describe("api do Financeiro (F3-I1)", () => {
  it("listTitles manda só os filtros preenchidos", async () => {
    await listTitles({ direction: "pagar", status: "vencida", q: "", page: 2, pageSize: 50 });
    const call = server.calls.find((c) => c.path === "/api/finance/titles")!;
    expect(call.query).toEqual({ direction: "pagar", status: "vencida", page: 2, pageSize: 50 });
  });

  it("erro de rede vira mensagem sem jargão; 503 de provedor é 'aguardando credencial'", () => {
    expect(financeErrorInfo(new Error("Failed to fetch")).message).toMatch(/Sem conexão/u);
    const info = financeErrorInfo(apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Provedor sem credencial."));
    expect(info.providerPending).toBe(true);
    expect(financeErrorInfo(apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.")).forbidden).toBe(true);
  });
});

describe("FIX-TELAS1 item 6: 'nada foi duplicado' só quando a chave de idempotência garante", () => {
  it("sem chave (padrão): erro de rede não promete nada sobre duplicação", () => {
    expect(financeErrorInfo(apiError(0, "NETWORK", "x")).message).not.toMatch(/duplicad/u);
    expect(financeErrorInfo(new Error("Failed to fetch")).message).not.toMatch(/duplicad/u);
    expect(financeErrorInfo(new Error("Failed to fetch")).message).toMatch(/Sem conexão/u);
  });

  it("com chave (idempotent): rede e 5xx afirmam que repetir não duplica; 4xx não", () => {
    expect(financeErrorInfo(new Error("Failed to fetch"), undefined, { idempotent: true }).message).toMatch(/nada foi duplicado/u);
    expect(financeErrorInfo(apiError(503, "INTERNAL", "Servidor fora do ar."), undefined, { idempotent: true }).message).toMatch(/nada será duplicado/u);
    expect(financeErrorInfo(apiError(422, "INVALID", "Valor inválido."), undefined, { idempotent: true }).message).toBe("Valor inválido.");
  });
});

describe("ChargeDialog — Cobrar", () => {
  it("gera uma cobrança por parcela, cada uma com a sua chave", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    server.overrides.set(`POST /api/finance/installments/${PARC_1}/charges`, () => ({ success: true, data: { charge: { id: "c1" } } }));
    server.overrides.set(`POST /api/finance/installments/${PARC_2}/charges`, () => ({ success: true, data: { charge: { id: "c2" } } }));
    renderFinance(<ChargeDialog open onOpenChange={vi.fn()} onDone={onDone} targets={[{ installmentId: PARC_1, description: "A", openCents: 1000 }, { installmentId: PARC_2, description: "B", openCents: 2000 }]} />);
    await user.selectOptions(screen.getByLabelText("Como cobrar"), "pix");
    await user.click(screen.getByRole("button", { name: "Gerar cobrança" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const posts = server.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.every((c) => (c.body as { kind: string }).kind === "pix")).toBe(true);
    expect(new Set(posts.map((c) => (c.body as { idempotencyKey: string }).idempotencyKey)).size).toBe(2);
  });

  const TWO = [{ installmentId: PARC_1, description: "A", openCents: 1000 }, { installmentId: PARC_2, description: "B", openCents: 2000 }];

  it("FIX-TELAS1 itens 4 e 13: falha na 2ª parcela mantém o diálogo aberto com o resultado, e repetir só cobra a que faltou com a MESMA chave", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const onOpenChange = vi.fn();
    let second = 0;
    server.overrides.set(`POST /api/finance/installments/${PARC_1}/charges`, () => ({ success: true, data: { charge: { id: "c1" } } }));
    server.overrides.set(`POST /api/finance/installments/${PARC_2}/charges`, () => {
      second += 1;
      if (second === 1) throw apiError(500, "INTERNAL", "Falha passageira do provedor.");
      return { success: true, data: { charge: { id: "c2" } } };
    });
    renderFinance(<ChargeDialog open onOpenChange={onOpenChange} onDone={onDone} targets={TWO} />);
    await user.click(screen.getByRole("button", { name: "Gerar cobrança" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 de 2 cobranças foram geradas");
    expect(alert).toHaveTextContent("Falha passageira do provedor.");
    expect(onDone).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    const results = screen.getByRole("list", { name: "Resultado por parcela" });
    expect(results).toHaveTextContent(/A.*cobrança gerada/u);
    expect(results).toHaveTextContent(/B.*faltou/u);

    await user.click(screen.getByRole("button", { name: "Repetir as que faltam (1)" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const to1 = server.calls.filter((c) => c.method === "POST" && c.path === `/api/finance/installments/${PARC_1}/charges`);
    const to2 = server.calls.filter((c) => c.method === "POST" && c.path === `/api/finance/installments/${PARC_2}/charges`);
    expect(to1).toHaveLength(1);
    expect(to2).toHaveLength(2);
    expect((to2[0]!.body as { idempotencyKey: string }).idempotencyKey).toBe((to2[1]!.body as { idempotencyKey: string }).idempotencyKey);
  });

  it("FIX-TELAS1 item 4: 409 CHARGE_ALREADY_ACTIVE vira 'já cobrada' e o lote segue", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    server.overrides.set(`POST /api/finance/installments/${PARC_1}/charges`, () => { throw apiError(409, "CHARGE_ALREADY_ACTIVE", "Esta parcela já tem uma cobrança ativa."); });
    server.overrides.set(`POST /api/finance/installments/${PARC_2}/charges`, () => ({ success: true, data: { charge: { id: "c2" } } }));
    renderFinance(<ChargeDialog open onOpenChange={vi.fn()} onDone={onDone} targets={TWO} />);
    await user.click(screen.getByRole("button", { name: "Gerar cobrança" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(server.calls.filter((c) => c.method === "POST" && c.path === `/api/finance/installments/${PARC_2}/charges`)).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("provedor sem credencial: 'Pronto, aguardando credencial' e nada é gerado", async () => {
    const user = userEvent.setup();
    server.overrides.set(`POST /api/finance/installments/${PARC_1}/charges`, () => { throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "x"); });
    const onDone = vi.fn();
    renderFinance(<ChargeDialog open onOpenChange={vi.fn()} onDone={onDone} targets={[{ installmentId: PARC_1, description: "A", openCents: 1000 }]} />);
    await user.click(screen.getByRole("button", { name: "Gerar cobrança" }));
    expect(await screen.findByText(/Pronto, aguardando credencial/u)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("RecurrenceForm — Nova conta fixa", () => {
  it("manda a conta fixa em centavos inteiros, com o dia do 1º vencimento e o término", async () => {
    const user = userEvent.setup();
    server.overrides.set("POST /api/finance/recurrences", () => ({ success: true, data: { recurrence: {} } }));
    const onOpenChange = vi.fn();
    renderFinance(<RecurrenceForm open onOpenChange={onOpenChange} />);
    await preencher(user, screen.getByLabelText("Descrição"), "Aluguel da loja");
    await preencher(user, screen.getByLabelText("Valor (R$)"), "2.500,00");
    await user.selectOptions(await screen.findByLabelText("Categoria"), CAT_ALUGUEL);
    fireEvent.change(screen.getByLabelText("1º vencimento"), { target: { value: "2027-01-05" } });
    await user.selectOptions(screen.getByLabelText("Terminar"), "n_vezes");
    await preencher(user, screen.getByLabelText("Quantas vezes"), "12");
    await user.click(screen.getByRole("button", { name: "Salvar conta fixa" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const body = server.calls.find((c) => c.path === "/api/finance/recurrences" && c.method === "POST")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ direction: "pagar", frequency: "mensal", dayOfMonth: 5, startDate: "2027-01-05", end: { mode: "n_vezes", count: 12 }, template: { allocations: [{ categoryId: CAT_ALUGUEL, amountCents: 250000 }] } });
    await expectNoAxeViolations(document.body);
  });

  it("sem descrição, valor nem categoria: mostra o que falta e não envia", async () => {
    const user = userEvent.setup();
    renderFinance(<RecurrenceForm open onOpenChange={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Salvar conta fixa" }));
    expect(await screen.findByText("Escreva a descrição.")).toBeInTheDocument();
    expect(screen.getByText("Escolha a categoria.")).toBeInTheDocument();
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("AttachmentsField", () => {
  it("antes de salvar, o arquivo fica na fila e pode ser tirado", async () => {
    const user = userEvent.setup();
    const onPendingChange = vi.fn();
    const file = new File(["%PDF-1.4"], "nota.pdf", { type: "application/pdf" });
    renderFinance(<AttachmentsField canEdit pending={[]} onPendingChange={onPendingChange} />);
    await user.upload(screen.getByLabelText("Escolher arquivo para anexar"), file);
    expect(onPendingChange).toHaveBeenCalledWith([file]);
  });

  it("arquivo acima de 10 MB é recusado na tela, sem enviar", async () => {
    const onPendingChange = vi.fn();
    const big = new File(["x"], "grande.pdf", { type: "application/pdf" });
    Object.defineProperty(big, "size", { value: 10_485_761 });
    renderFinance(<AttachmentsField canEdit pending={[]} onPendingChange={onPendingChange} />);
    fireEvent.change(screen.getByLabelText("Escolher arquivo para anexar"), { target: { files: [big] } });
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringMatching(/10 MB/u)));
    expect(onPendingChange).not.toHaveBeenCalled();
  });

  it("título já salvo: sobe o arquivo na hora (multipart) e título com pagamento não deixa apagar", async () => {
    const user = userEvent.setup();
    server.overrides.set(`POST /api/finance/documents/${DOC_ID}/attachments`, () => ({ success: true, data: { attachment: { id: "a1" } } }));
    renderFinance(<AttachmentsField canEdit documentId={DOC_ID} deleteLocked attachments={[{ id: "a1", documentId: DOC_ID, fileName: "comprovante.png", mime: "image/png", sizeBytes: 2048, createdAt: "", createdBy: "u" }]} />);
    expect(screen.queryByRole("button", { name: "Apagar comprovante.png" })).toBeNull();
    expect(screen.getByRole("button", { name: "Baixar comprovante.png" })).toBeInTheDocument();
    await user.upload(screen.getByLabelText("Escolher arquivo para anexar"), new File(["x"], "novo.png", { type: "image/png" }));
    await waitFor(() => expect(server.calls.some((c) => c.method === "POST" && c.path.endsWith("/attachments"))).toBe(true));
    expect((server.calls.find((c) => c.path.endsWith("/attachments"))!.body as FormData).get("file")).toBeInstanceOf(File);
  });
});

