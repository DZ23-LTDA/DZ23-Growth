import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

import type { AcquirerFile, ConfirmPreview, MatchView } from "./api";
import { CardReconciliationPanel } from "./CardReconciliationPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mocked = api as unknown as Record<"get" | "post", ReturnType<typeof vi.fn>>;
const FILE_ID = "9a9a9a9a-0000-4000-8000-000000000001";
const HASH = "d".repeat(64);
const TENANT = { company: { id: "empresa-a", name: "Empresa A SINTETICO", branding: { brandName: "DZ23" } }, workspace: { id: "ws" }, membership: { role: "owner" } } as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

const FILE: AcquirerFile = { id: FILE_ID, acquirerDocument: "00000000000191", fileName: "adquirente-SINTETICO.csv", lineCount: 4, bankAccountId: null, createdAt: "2026-12-19T12:00:00.000Z" };
const SUMMARY = { lines: 4, conciliado: 2, divergente: 1, semPar: 1, aguardando: 0, confirmados: 0 };

function match(id: string, state: MatchView["state"], overrides: Partial<MatchView> = {}): MatchView {
  return {
    id, lineId: `${id}-l`, kind: "liquidacao", installmentNumber: 1, saleId: "f6f6f6f6-0000-4000-8000-000000000007", rule: "nsu_autorizacao", state,
    reasons: state === "divergente" ? ["taxa_acima_contratada"] : state === "sem_par" ? ["nenhuma_venda"] : [], differenceCents: state === "divergente" ? -15 : 0,
    expectedGrossCents: 4990, confirmedAt: null, undoneAt: null,
    line: { lineNumber: 2, kind: "liquidacao", nsu: "123456", authorizationCode: "A1B2C3", brand: "VISA", method: "credito", installmentNumber: 1, installmentsTotal: 1, grossCents: 4990, mdrFeeCents: 150, advanceFeeCents: 0, netCents: 4840, saleDate: "2026-12-18", paidDate: "2026-12-19", cardLast4: "1234" },
    ...overrides,
  };
}

const MATCHES = [match("m-1", "conciliado"), match("m-2", "divergente"), match("m-3", "sem_par", { saleId: null })];
const PREVIEW: ConfirmPreview = { items: [], totals: { netCents: 4840, expenseCents: 150 }, previewHash: HASH };

function installServer() {
  mocked.get.mockImplementation(async (path: string, options?: { query?: Record<string, unknown> }) => {
    if (path === "/api/card-reconciliation/files") return { data: { items: [FILE] } };
    if (path === `/api/card-reconciliation/files/${FILE_ID}`) return { data: { file: FILE, summary: SUMMARY } };
    if (path === "/api/card-reconciliation/matches") {
      const state = options?.query?.state;
      return { data: { items: MATCHES.filter((entry) => !state || entry.state === state), nextCursor: null } };
    }
    throw new Error(`GET inesperado ${path}`);
  });
  mocked.post.mockImplementation(async (path: string) => {
    if (path === "/api/card-reconciliation/files") return { data: { file: FILE, summary: SUMMARY, replayed: false, duplicateLines: 0 } };
    if (path === "/api/card-reconciliation/confirm-preview") return { data: { preview: PREVIEW } };
    if (path === "/api/card-reconciliation/confirm") return { data: { items: [], replayed: false } };
    throw new Error(`POST inesperado ${path}`);
  });
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}><TenantContext.Provider value={tenantValue}><CardReconciliationPanel /></TenantContext.Provider></QueryClientProvider>);
}

describe("CardReconciliationPanel — conciliação de cartões na aba do Caixa (F5-D7, D5)", () => {
  beforeEach(() => {
    mocked.get.mockReset();
    mocked.post.mockReset();
    installServer();
    mocks.access.options = {};
    setViewport(1280);
  });

  it("importa o arquivo do adquirente em base64 e mostra o resumo do servidor", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel();
    await screen.findByText("adquirente-SINTETICO.csv");
    const input = screen.getByLabelText("Arquivo do adquirente (CSV)");
    await user.upload(input, new File(["tipo;nsu\nliquidacao;123456\n"], "novo-SINTETICO.csv", { type: "text/csv" }));
    await user.click(screen.getByRole("button", { name: "Importar arquivo" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith("/api/card-reconciliation/files", expect.objectContaining({ fileName: "novo-SINTETICO.csv", contentBase64: btoa("tipo;nsu\nliquidacao;123456\n") }), expect.anything()));
    const body = mocked.post.mock.calls[0]![1] as { idempotencyKey: string };
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    const summary = await screen.findByRole("region", { name: "Resumo do arquivo" });
    expect(within(summary).getByText("Conciliados: 2")).toBeInTheDocument();
    expect(within(summary).getByText("Divergentes: 1")).toBeInTheDocument();
    expect(within(summary).getByText("Sem par: 1")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("lista conciliado, divergente e sem par; o filtro pede só aquele estado ao servidor", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Abrir adquirente-SINTETICO.csv" }));
    const list = await screen.findByRole("list", { name: "Casamentos do arquivo" });
    expect(within(list).getByText("Conciliado")).toBeInTheDocument();
    expect(within(list).getByText("Divergente")).toBeInTheDocument();
    expect(within(list).getByText("Sem par")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Divergentes" }));
    await waitFor(() => expect(mocked.get).toHaveBeenCalledWith("/api/card-reconciliation/matches", expect.objectContaining({ query: expect.objectContaining({ fileId: FILE_ID, state: "divergente" }) })));
  });

  it("confirmar: prévia do servidor e, com divergência, só com o aceite marcado", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Abrir adquirente-SINTETICO.csv" }));
    const list = await screen.findByRole("list", { name: "Casamentos do arquivo" });
    await user.click(within(list).getByRole("checkbox", { name: "Selecionar NSU 123456 (Conciliado)" }));
    await user.click(within(list).getByRole("checkbox", { name: "Selecionar NSU 123456 (Divergente)" }));
    expect(within(list).queryByRole("checkbox", { name: /Sem par/u })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Ver prévia da baixa" }));
    const dialog = await screen.findByRole("dialog", { name: "Baixa no financeiro" });
    expect(within(dialog).getByText(/R\$\s*48,40/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/R\$\s*1,50/u)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Confirmar a baixa" });
    expect(confirm).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: "Aceitar a divergência" }));
    await user.click(confirm);
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith("/api/card-reconciliation/confirm", { matchIds: ["m-1", "m-2"], previewHash: HASH, acceptDivergence: true }, expect.anything()));
  });

  it("Pix não entra aqui: o painel diz onde o Pix é conferido", async () => {
    renderPanel();
    expect(await screen.findByText(/Pix é conferido na Conciliação bancária/u)).toBeInTheDocument();
  });

  it("sem acesso à conciliação: estado sem permissão, nada é pedido ao servidor", async () => {
    mocks.access.options = { deny: ["reconciliation"] };
    renderPanel();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("só vê, sem criar: não importa nem confirma", async () => {
    mocks.access.options = { denyActions: [["reconciliation", "create"]] };
    renderPanel();
    await screen.findByText("adquirente-SINTETICO.csv");
    expect(screen.queryByLabelText("Arquivo do adquirente (CSV)")).toBeNull();
  });
});
