import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import { usePosStore, type CashRegister } from "@/stores/posStore";
import { closePosDb, getPosDb } from "@/features/pos/offline/idb";
import { connection, saveOfflineEnabled } from "@/features/pos/offline/device";
import { posService } from "./pos.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const register: CashRegister = {
  id: "b2b2b2b2-0000-4000-8000-000000000002",
  operator: "Caixa 1",
  openedAt: "2026-08-12T18:00:00.000Z",
  initialAmount: 100,
  status: "aberto",
};

const payload = {
  items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Produto", unitPrice: 25, quantity: 1 }],
  payments: [{ method: "dinheiro" as const, amount: 25 }],
  discount: 0,
  subtotal: 25,
  total: 25,
};

const terminalId = "a1a1a1a1-0000-4000-8000-000000000001";
const sessionScope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };

/** F5-D6: banco IndexedDB novo por teste (fake-indexeddb) e a empresa da sessão. */
async function freshOfflineStorage() {
  closePosDb();
  globalThis.indexedDB = new IDBFactory();
  connection.reset();
  useAuthStore.setState({ selectedTenantId: sessionScope.tenantId, selectedCompanyId: sessionScope.companyId });
}

/** FIX-O6 G-01: a chave da venda offline da empresa, como o heartbeat a gravaria. */
async function setOfflineEnabled(enabled: boolean) {
  await saveOfflineEnabled(await getPosDb(), sessionScope, enabled);
}

/** O turno aberto, como o caixa novo (D7) guarda enquanto há internet. */
async function rememberOpenShift() {
  await posService.offline.rememberShift({ terminalId, shiftId: register.id, openedAt: register.openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" });
}

/**
 * F5-D6: o caixa novo (D7) guarda o turno e o catálogo enquanto há internet; sem isso a venda offline falha fechada.
 * FIX-O6 G-01: e o heartbeat confirmou que a venda offline está LIGADA nesta empresa (sem a confirmação, falha fechada).
 */
async function prepareOfflineCashier() {
  await setOfflineEnabled(true);
  await rememberOpenShift();
  await posService.offline.saveCatalog([{ id: payload.items[0].productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);
}

describe("posService offline lifecycle", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    usePosStore.setState({ register: null, sales: [], movements: [], offlineMode: false });
    await freshOfflineStorage();
  });

  it("caches the current online register for a later offline session", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: register });

    await expect(posService.getRegister()).resolves.toEqual(register);
    expect(usePosStore.getState().register).toEqual(register);
  });

  // F5-D6 (reescrito: a fila mudou): a venda sem internet vai para a fila do IndexedDB (ADR-0008 §2.6/§2.7), não mais para o
  // zustand. Mesmas asserções de antes — nada chama a API, a venda volta não sincronizada no turno do caixa — e a fila tem 1.
  it("records a sale locally without calling the API while offline", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await prepareOfflineCashier();

    const sale = await posService.finalizeSale(payload);

    expect(sale.synced).toBe(false);
    expect(sale.registerId).toBe(register.id);
    expect(api.post).not.toHaveBeenCalled();
    expect(usePosStore.getState().sales).toHaveLength(0);
    expect(await posService.offline.summary()).toMatchObject({ pending: 1, problems: 0 });
  });

  // F5-D6 (reescrito: a fila mudou): a sincronização usa o executor novo contra POST /api/pos/v2/devices/:id/sales; a chave
  // estável é a derivada (deviceId + clientSaleId da venda), a mesma em toda nova tentativa — antes `pos-offline:<id local>`.
  it("synchronizes queued sales with a stable idempotency key", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await prepareOfflineCashier();
    const localSale = await posService.finalizeSale(payload);
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      return { data: { result: { state: "aceita", saleId: "sale-server-1", offlineSaleId: "off-1", replayed: false, conflicts: [], lateSync: false } } };
    });
    usePosStore.getState().setOfflineMode(false);

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 1, accepted: 1 });
    const submit = vi.mocked(api.post).mock.calls.find(([url]) => String(url).endsWith("/sales"))!;
    expect(submit[0]).toBe(`/api/pos/v2/devices/${deviceId}/sales`);
    expect(submit[1]).toMatchObject({ deviceId, clientSaleId: localSale.id, terminalId, shiftId: register.id, changeCents: 0,
      items: [{ productId: payload.items[0].productId, qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0, name: "Produto" }],
      payments: [{ method: "dinheiro", amountCents: 2500 }] });
    expect(submit[2]).toMatchObject({ retry: false, timeoutMs: 8_000 });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  it("keeps accounting operations fail-closed while offline", async () => {
    usePosStore.setState({ register, offlineMode: true });

    await expect(posService.closeRegister({ informedAmount: 100 })).rejects.toThrow(
      "Fechar o caixa exige conexão",
    );
    expect(api.post).not.toHaveBeenCalled();
  });

  // FIX-O6 G-05 (reescrito): antes o cartão era tentado com o catálogo ainda vencido e o `rejects.toThrow()` sem código passava
  // com "Catálogo desatualizado"; agora o caixa está pronto (turno, catálogo em dia, venda offline ligada) e o cartão é recusado
  // PELO cartão. Mesmas asserções de antes (sem turno → "Sem internet"; catálogo vencido → "Catálogo desatualizado"; fila vazia).
  it("F5-D6: sem turno guardado ou com catálogo vencido, a venda sem internet falha fechada (nada some)", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await setOfflineEnabled(true);
    await expect(posService.finalizeSale(payload)).rejects.toMatchObject({ code: "POS_OFFLINE_SHIFT_UNKNOWN", message: expect.stringContaining("Sem internet") });
    await rememberOpenShift();
    await expect(posService.finalizeSale(payload)).rejects.toThrow("Catálogo desatualizado: conecte para atualizar.");
    await prepareOfflineCashier();
    for (const method of ["credito", "debito"] as const) {
      await expect(posService.finalizeSale({ ...payload, payments: [{ method, amount: 25 }] })).rejects.toMatchObject({ code: "POS_OFFLINE_CARD_NOT_ALLOWED" });
    }
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  it("FIX-O6 G-01: venda offline com a configuração ausente ou desligada falha fechada, nada some", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await rememberOpenShift();
    await posService.offline.saveCatalog([{ id: payload.items[0].productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);

    // Aparelho que nunca recebeu a resposta do heartbeat (aparelho novo, IndexedDB limpo): não se sabe se está ligada.
    await expect(posService.finalizeSale(payload)).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(false);
    await expect(posService.finalizeSale(payload)).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(true);
    await expect(posService.finalizeSale(payload)).resolves.toMatchObject({ synced: false });
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("FIX-O6 G-03: a mesma chave da tela offline enfileira uma venda só", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await prepareOfflineCashier();
    const uuid = "0D9F6A2C-6B1E-4C5A-9E3F-7A8B9C0D1E2F";

    const first = await posService.finalizeSale(payload, { idempotencyKey: `sale_${uuid}` });
    const again = await posService.finalizeSale(payload, { idempotencyKey: `sale_${uuid}` });
    expect(first.id).toBe(uuid.toLowerCase());
    expect(again.id).toBe(first.id);
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });

    // Chave sem UUID (formato antigo): o id é derivado dela de forma estável e continua sendo um UUID válido.
    const legacy = await posService.finalizeSale(payload, { idempotencyKey: "sale_chave-estavel-do-carrinho" });
    const legacyAgain = await posService.finalizeSale(payload, { idempotencyKey: "sale_chave-estavel-do-carrinho" });
    expect(legacy.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(legacyAgain.id).toBe(legacy.id);
    expect(await posService.offline.summary()).toMatchObject({ pending: 2 });

    // Outra chave (outro carrinho) = outra venda.
    const other = await posService.finalizeSale(payload, { idempotencyKey: `sale_${crypto.randomUUID()}` });
    expect(other.id).not.toBe(first.id);
    expect(await posService.offline.summary()).toMatchObject({ pending: 3 });
  });

  it("FIX-O6 G-02: sem empresa selecionada a fila offline falha fechada e nada é gravado no IndexedDB", async () => {
    usePosStore.setState({ register, offlineMode: true });
    useAuthStore.setState({ selectedCompanyId: null });

    await expect(posService.offline.rememberShift({ terminalId, shiftId: register.id, openedAt: register.openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" }))
      .rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.enqueue({
      clientSaleId: crypto.randomUUID(), items: [{ productId: payload.items[0].productId, name: "Produto", qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0 }],
      discountCents: 0, payments: [{ method: "dinheiro", amountCents: 2500 }], changeCents: 0,
    })).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.finalizeSale(payload)).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });

    const db = await getPosDb();
    expect(await db.all("fila")).toEqual([]);
    expect(await db.all("estado")).toEqual([]);
    expect(await db.all("catalogo")).toEqual([]);

    useAuthStore.setState({ selectedTenantId: null, selectedCompanyId: sessionScope.companyId });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
  });

  it("F5-D6: rede caída na sincronização deixa a venda na fila; o contador do painel sai da fila real", async () => {
    usePosStore.setState({ register, offlineMode: true });
    await prepareOfflineCashier();
    await posService.finalizeSale(payload);
    vi.mocked(api.post).mockRejectedValue(new ApiError({ code: "network", message: "Sem rede" }));
    vi.mocked(api.get).mockResolvedValue({ data: [] });

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 0, stopped: "rede" });
    expect(connection.isOffline()).toBe(true);
    expect((await posService.dashboard()).pendingSync).toBe(1);
  });
});

/** F2-FIX5 itens 2 e 3: a chave de idempotência vem de quem conhece a operação. */
describe("posService idempotência por operação", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    usePosStore.setState({ register, sales: [], movements: [], offlineMode: false });
    await freshOfflineStorage();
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
