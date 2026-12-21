import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import { closePosDb, getPosDb } from "@/features/pos/offline/idb";
import { connection, saveOfflineEnabled } from "@/features/pos/offline/device";
import { posService } from "./pos.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

/*
 * F5-L1 (ADR-0008 §8): o caminho antigo em reais saiu do serviço (abrir/fechar/reabrir caixa, vender e cancelar pela rota
 * antiga, sangria antiga, o painel somado no navegador, o store zustand e o interruptor manual de "modo offline"). Ficam a fila
 * offline do IndexedDB (D6) — testada aqui pela MESMA porta que o caixa novo usa (`posService.offline.enqueue`) — e a leitura
 * das vendas antigas. Correspondência dos testes antigos no relatório da L1 (evidencias/F05/L1/README.md).
 */
const shiftId = "b2b2b2b2-0000-4000-8000-000000000002";
const openedAt = "2026-08-12T18:00:00.000Z";
const productId = "c3c3c3c3-0000-4000-8000-000000000003";
const terminalId = "a1a1a1a1-0000-4000-8000-000000000001";
const sessionScope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };

/** A venda como o caixa novo (D7) a enfileira: centavos e milésimos, chave do carrinho. */
function queuedSale(overrides: { clientSaleId?: string; method?: "dinheiro" | "pix" | "credito" | "debito" } = {}) {
  return {
    clientSaleId: overrides.clientSaleId ?? crypto.randomUUID(),
    items: [{ productId, name: "Produto", qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0 }],
    discountCents: 0,
    payments: [{ method: overrides.method ?? ("dinheiro" as const), amountCents: 2500 }],
    changeCents: 0,
  };
}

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
  await posService.offline.rememberShift({ terminalId, shiftId, openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" });
}

/**
 * F5-D6: o caixa novo (D7) guarda o turno e o catálogo enquanto há internet; sem isso a venda offline falha fechada.
 * FIX-O6 G-01: e o heartbeat confirmou que a venda offline está LIGADA nesta empresa (sem a confirmação, falha fechada).
 */
async function prepareOfflineCashier() {
  await setOfflineEnabled(true);
  await rememberOpenShift();
  await posService.offline.saveCatalog([{ id: productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);
}

describe("posService: fila offline do caixa (D6) e leitura das vendas antigas", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await freshOfflineStorage();
  });

  it("F5-L1: lê as vendas antigas direto do servidor (GET /api/pos/sales), sem POST nem cópia local; o serviço só expõe getSales, syncOffline e offline", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [{ id: "venda-antiga", total: 25 }] });

    await expect(posService.getSales()).resolves.toEqual([{ id: "venda-antiga", total: 25 }]);
    expect(api.get).toHaveBeenCalledWith("/api/pos/sales");
    expect(api.post).not.toHaveBeenCalled();
    // FIX-O9 G-24: "sem cópia local" provado no próprio IndexedDB do caixa (fila, estado e catálogo continuam vazios).
    const db = await getPosDb();
    expect(await db.all("fila")).toEqual([]);
    expect(await db.all("estado")).toEqual([]);
    expect(await db.all("catalogo")).toEqual([]);
    expect(Object.keys(posService)).toEqual(["getSales", "syncOffline", "offline"]);
  });

  it("a venda sem internet vai para a fila do aparelho, sem chamar a API, no turno guardado", async () => {
    await prepareOfflineCashier();

    const sale = await posService.offline.enqueue(queuedSale());

    expect(sale.shiftId).toBe(shiftId);
    expect(sale.terminalId).toBe(terminalId);
    expect(api.post).not.toHaveBeenCalled();
    expect(await posService.offline.summary()).toMatchObject({ pending: 1, problems: 0 });
  });

  it("a sincronização manda a fila por POST /api/pos/v2/devices/:id/sales com a chave estável (deviceId + clientSaleId)", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      return { data: { result: { state: "aceita", saleId: "sale-server-1", offlineSaleId: "off-1", replayed: false, conflicts: [], lateSync: false } } };
    });

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 1, accepted: 1 });
    const submit = vi.mocked(api.post).mock.calls.find(([url]) => String(url).endsWith("/sales"))!;
    expect(submit[0]).toBe(`/api/pos/v2/devices/${deviceId}/sales`);
    expect(submit[1]).toMatchObject({ deviceId, clientSaleId: local.clientSaleId, terminalId, shiftId, changeCents: 0,
      items: [{ productId, qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0, name: "Produto" }],
      payments: [{ method: "dinheiro", amountCents: 2500 }] });
    expect(submit[2]).toMatchObject({ retry: false, timeoutMs: 8_000 });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  // FIX-O6 G-05: o caixa pronto (turno, catálogo em dia, venda offline ligada) recusa o cartão PELO cartão.
  it("F5-D6: sem turno guardado ou com catálogo vencido, a venda sem internet falha fechada (nada some)", async () => {
    await setOfflineEnabled(true);
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_SHIFT_UNKNOWN", message: expect.stringContaining("Sem internet") });
    await rememberOpenShift();
    await expect(posService.offline.enqueue(queuedSale())).rejects.toThrow("Catálogo desatualizado: conecte para atualizar.");
    await prepareOfflineCashier();
    for (const method of ["credito", "debito"] as const) {
      await expect(posService.offline.enqueue(queuedSale({ method }))).rejects.toMatchObject({ code: "POS_OFFLINE_CARD_NOT_ALLOWED" });
    }
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  it("FIX-O6 G-01: venda offline com a configuração ausente ou desligada falha fechada, nada some", async () => {
    await rememberOpenShift();
    await posService.offline.saveCatalog([{ id: productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);

    // Aparelho que nunca recebeu a resposta do heartbeat (aparelho novo, IndexedDB limpo): não se sabe se está ligada.
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(false);
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(true);
    await expect(posService.offline.enqueue(queuedSale())).resolves.toMatchObject({ shiftId });
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("FIX-O6 G-03: o mesmo carrinho (mesmo clientSaleId) enfileira uma venda só; outro carrinho é outra venda", async () => {
    await prepareOfflineCashier();
    const clientSaleId = crypto.randomUUID();

    await posService.offline.enqueue(queuedSale({ clientSaleId }));
    await posService.offline.enqueue(queuedSale({ clientSaleId }));
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });

    await posService.offline.enqueue(queuedSale());
    expect(await posService.offline.summary()).toMatchObject({ pending: 2 });
  });

  it("FIX-O6 G-02: sem empresa selecionada a fila offline falha fechada e nada é gravado no IndexedDB", async () => {
    useAuthStore.setState({ selectedCompanyId: null });

    await expect(posService.offline.rememberShift({ terminalId, shiftId, openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" }))
      .rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });

    const db = await getPosDb();
    expect(await db.all("fila")).toEqual([]);
    expect(await db.all("estado")).toEqual([]);
    expect(await db.all("catalogo")).toEqual([]);

    useAuthStore.setState({ selectedTenantId: null, selectedCompanyId: sessionScope.companyId });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
  });

  it("FIX-O10B (B-03): recusa local sem linha no servidor conta como pendência no heartbeat (o turno não fecha calado)", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      // 400 de formato ANTES de o servidor guardar a recusa: nenhuma linha `recusada` no servidor (sem offlineSaleId).
      throw new ApiError({ code: "validation", httpStatus: 400, message: "Corpo fora do formato.", details: { serverCode: "VALIDATION_ERROR" } });
    });

    await expect(posService.syncOffline()).resolves.toMatchObject({ rejected: 1 });
    const beat = vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/heartbeat")).at(-1)!;
    expect(beat[1]).toMatchObject({ terminalId, pendingCount: 1 });
    expect((beat[1] as { oldestSoldAt: string | null }).oldestSoldAt).toBe(local.soldAt);
  });

  it("FIX-O13C (R2-B-01): a recusa local segura SÓ o turno em que a venda foi feita; o turno seguinte do aparelho fecha normal e a recusa continua na fila", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      throw new ApiError({ code: "validation", httpStatus: 400, message: "Corpo fora do formato.", details: { serverCode: "VALIDATION_ERROR" } });
    });
    await expect(posService.syncOffline()).resolves.toMatchObject({ rejected: 1 });
    expect(await posService.offline.summary()).toMatchObject({ shiftId, problems: 1 });

    // O turno da recusa fechou (forçado, com motivo, por quem aprova o caixa) e o caixa abriu um turno NOVO neste aparelho.
    const nextShiftId = "b2b2b2b2-0000-4000-8000-000000000099";
    await posService.offline.rememberShift({ terminalId, shiftId: nextShiftId, openedAt: "2026-08-13T11:00:00.000Z", operatorUserId: "caixa-1", operatorName: "Caixa 1" });
    vi.mocked(api.post).mockClear();
    await posService.offline.heartbeat();

    const beat = vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/heartbeat")).at(-1)!;
    expect(beat[1]).toEqual({ terminalId, pendingCount: 0, oldestSoldAt: null });
    // A venda recusada não some em silêncio: continua na fila, recusada, com o turno de origem e o motivo.
    const kept = (await posService.offline.list()).find((item) => item.clientSaleId === local.clientSaleId);
    expect(kept).toMatchObject({ state: "recusada", shiftId, offlineSaleId: null, reason: "Corpo fora do formato." });
    expect(await posService.offline.summary()).toMatchObject({ shiftId: nextShiftId, problems: 1 });
  });

  it("F5-D6: rede caída na sincronização deixa a venda na fila; o contador sai da fila real", async () => {
    await prepareOfflineCashier();
    await posService.offline.enqueue(queuedSale());
    vi.mocked(api.post).mockRejectedValue(new ApiError({ code: "network", message: "Sem rede" }));

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 0, stopped: "rede" });
    expect(connection.isOffline()).toBe(true);
    expect(await posService.offline.summary()).toMatchObject({ pending: 1, offline: true });
  });
});
