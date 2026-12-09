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

