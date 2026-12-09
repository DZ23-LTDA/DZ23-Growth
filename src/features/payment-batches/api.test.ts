import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, ok } from "@/test/parties";

import { approveBatch, createBatch, listBatches, listDda } from "./api";
import { B_AGUARDANDO, HASH_1, makeBatch, makeDda } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = apiMock(api);

beforeEach(() => { for (const fn of Object.values(mocked)) fn.mockReset(); });

describe("api do pagamento em lote (F3-I6)", () => {
  it("lista de lotes pede a página grande e o filtro de situação; truncated vem do servidor (e some se não vier)", async () => {
    mocked.get.mockResolvedValueOnce(ok({ items: [makeBatch()], total: 1, page: 1, pageSize: 200, partial: false, truncated: true }));
    const page = await listBatches("aprovado");
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/payment-batches", expect.objectContaining({ query: { page: 1, pageSize: 200, status: "aprovado" } }));
    expect(page.truncated).toBe(true);
    mocked.get.mockResolvedValueOnce(ok({ items: [], total: 0, page: 1, pageSize: 200, partial: false }));
    expect((await listBatches("")).truncated).toBe(false);
  });

  it("lista do DDA repete o contrato", async () => {
    mocked.get.mockResolvedValueOnce(ok({ items: [makeDda()], total: 1, page: 1, pageSize: 200, partial: false, truncated: true }));
    const page = await listDda("novo");
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/dda", expect.objectContaining({ query: { page: 1, pageSize: 200, status: "novo" } }));
    expect(page.truncated).toBe(true);
  });

  it("montar o lote leva a chave de idempotência no corpo e no cabeçalho", async () => {
    mocked.post.mockResolvedValueOnce(ok({ batch: makeBatch(), items: [], approvals: [], approvalsCount: 0, previousApprovals: [], replayed: false }));
    await createBatch({ bankAccountId: "c", scheduledFor: "2026-12-12", items: [], idempotencyKey: "lote_abc12345" });
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/payment-batches", expect.objectContaining({ idempotencyKey: "lote_abc12345" }), expect.objectContaining({ idempotencyKey: "lote_abc12345" }));
  });

  it("aprovar manda o hash que a pessoa viu", async () => {
    mocked.post.mockResolvedValueOnce(ok({ batch: makeBatch(), items: [], approvals: [], approvalsCount: 1, previousApprovals: [] }));
    await approveBatch(B_AGUARDANDO, { itemsHash: HASH_1 });
    expect(mocked.post).toHaveBeenCalledWith(`/api/finance/payment-batches/${B_AGUARDANDO}/approve`, { itemsHash: HASH_1 }, expect.anything());
  });
});
