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
