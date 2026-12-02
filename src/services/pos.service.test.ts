import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { usePosStore, type CashRegister } from "@/stores/posStore";
import { posService } from "./pos.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const register: CashRegister = {
  id: "register-1",
  operator: "Caixa 1",
  openedAt: "2026-08-12T18:00:00.000Z",
  initialAmount: 100,
  status: "aberto",
};

const payload = {
  items: [{ productId: "product-1", name: "Produto", unitPrice: 25, quantity: 1 }],
  payments: [{ method: "dinheiro" as const, amount: 25 }],
  discount: 0,
  subtotal: 25,
  total: 25,
};

describe("posService offline lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePosStore.setState({ register: null, sales: [], movements: [], offlineMode: false });
  });

  it("caches the current online register for a later offline session", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: register });

    await expect(posService.getRegister()).resolves.toEqual(register);
    expect(usePosStore.getState().register).toEqual(register);
  });

  it("records a sale locally without calling the API while offline", async () => {
    usePosStore.setState({ register, offlineMode: true });

    const sale = await posService.finalizeSale(payload);

    expect(sale.synced).toBe(false);
    expect(sale.registerId).toBe(register.id);
    expect(api.post).not.toHaveBeenCalled();
    expect(usePosStore.getState().sales).toHaveLength(1);
  });

  it("synchronizes queued sales with a stable idempotency key", async () => {
    usePosStore.setState({ register, offlineMode: true });
    const localSale = await posService.finalizeSale(payload);
    const remoteSale = { ...localSale, id: "sale-server-1", synced: true };
    vi.mocked(api.post).mockResolvedValueOnce({ data: remoteSale });
    usePosStore.getState().setOfflineMode(false);

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 1 });
    expect(api.post).toHaveBeenCalledWith(
      "/api/pos/sales/finalize",
      expect.objectContaining({ total: 25 }),
      { idempotencyKey: `pos-offline:${localSale.id}` },
    );
    expect(usePosStore.getState().sales).toEqual([remoteSale]);
  });

  it("keeps accounting operations fail-closed while offline", async () => {
    usePosStore.setState({ register, offlineMode: true });

    await expect(posService.closeRegister({ informedAmount: 100 })).rejects.toThrow(
      "Fechar o caixa exige conexão",
    );
    expect(api.post).not.toHaveBeenCalled();
  });
});

/** F2-FIX5 itens 2 e 3: a chave de idempotência vem de quem conhece a operação. */
describe("posService idempotência por operação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePosStore.setState({ register, sales: [], movements: [], offlineMode: false });
  });

  it("finalizeSale reusa a chave recebida em vez de gerar uma nova a cada clique", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { id: "sale-1" } });

    await posService.finalizeSale(payload, { idempotencyKey: "sale_chave-estavel" });
    await posService.finalizeSale(payload, { idempotencyKey: "sale_chave-estavel" });

    expect(api.post).toHaveBeenNthCalledWith(1, "/api/pos/sales/finalize", payload, { idempotencyKey: "sale_chave-estavel" });
    expect(api.post).toHaveBeenNthCalledWith(2, "/api/pos/sales/finalize", payload, { idempotencyKey: "sale_chave-estavel" });
  });

  it("sangria leva Idempotency-Key estável e não é reenviada sozinha pelo cliente HTTP", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { id: "mov-1" } });
    const input = { type: "sangria" as const, amount: 50, operator: "Caixa 1" };

    await posService.registerCashMovement(input, { idempotencyKey: "cash_chave-1" });

    expect(api.post).toHaveBeenCalledWith("/api/pos/cash-movements", input, { idempotencyKey: "cash_chave-1", retry: false });
  });
});
