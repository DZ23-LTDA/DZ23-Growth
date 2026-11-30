import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { posAdvancedService } from "@/services/posAdvanced.service";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

describe("posAdvancedService", () => {
  beforeEach(() => vi.clearAllMocks());

  it("loads the tenant-scoped production snapshot", async () => {
    const snapshot = { audit: [], suspended: [], quotes: [], returns: [], commissionRules: [], commissions: [], operators: [] };
    vi.mocked(api.get).mockResolvedValueOnce({ success: true, data: snapshot });
    await expect(posAdvancedService.get()).resolves.toEqual(snapshot);
    expect(api.get).toHaveBeenCalledWith("/api/pos/advanced");
  });

  it("adds an idempotency key to suspended sales and quotes", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { id: "record-1" } });
    await posAdvancedService.suspend({ operator: "Ana", items: [{ productId: "product-1", name: "Produto", quantity: 1, unitPrice: 10 }], discount: 0 });
    await posAdvancedService.addQuote({ validUntil: "2026-08-10", items: [{ productId: "product-1", name: "Produto", quantity: 1, unitPrice: 10 }], discount: 0, total: 10 });
    expect(api.post).toHaveBeenNthCalledWith(1, "/api/pos/advanced/suspended", expect.objectContaining({ idempotencyKey: expect.stringMatching(/.+/u) }));
    expect(api.post).toHaveBeenNthCalledWith(2, "/api/pos/advanced/quotes", expect.objectContaining({ idempotencyKey: expect.stringMatching(/.+/u) }));
  });

  it("sends a PIN only to the protected operator endpoints", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { id: "operator-1", name: "Ana", role: "supervisor" } }).mockResolvedValueOnce({ data: { valid: true, operator: { id: "operator-1", name: "Ana", role: "supervisor" } } });
    await posAdvancedService.addOperator({ name: "Ana", pin: "4826", role: "supervisor" });
    await expect(posAdvancedService.verifyOperator("4826")).resolves.toMatchObject({ valid: true });
    expect(api.post).toHaveBeenNthCalledWith(1, "/api/pos/advanced/operators", { name: "Ana", pin: "4826", role: "supervisor" });
    expect(api.post).toHaveBeenNthCalledWith(2, "/api/pos/advanced/operators/verify", { pin: "4826" });
  });
});
