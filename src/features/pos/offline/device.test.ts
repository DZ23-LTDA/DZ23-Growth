import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { assertCatalogFresh, CATALOG_TTL_MS, loadCatalog, saveCatalog } from "./catalog-cache";
import { connection, ensureDeviceId, logoutCleanup, readShiftContext, saveShiftContext } from "./device";
import { openPosDb, type PosDb } from "./idb";
import { createOfflineQueue, type QueuedSaleInput } from "./offline-queue";

/*
 * F5-D6 (ADR-0008 §2.7): aparelho (deviceId gerado SEMPRE no primeiro uso e guardado em `estado`, sobrevive ao "sair"),
 * catálogo em cache por empresa que vence em 12 h (vencido bloqueia venda offline nova), "sair" apaga catálogo e estado (menos o
 * deviceId) e MANTÉM a fila com venda não aceita, com o aviso; queda detectada por falha de envio ou navigator.onLine falso.
 */
const scope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };
const T0 = new Date("2026-12-14T08:00:00.000Z");
let db: PosDb;

function sale(extra: Partial<QueuedSaleInput> = {}): QueuedSaleInput {
  return {
    clientSaleId: crypto.randomUUID(), deviceId: "6f1c2c86-0b8e-4b8f-9a4f-2f2e8f6f8a10", terminalId: "a1a1a1a1-0000-4000-8000-000000000001",
    shiftId: "b2b2b2b2-0000-4000-8000-000000000002", operatorUserId: "caixa-1", soldAt: T0.toISOString(),
    items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Caneta SINTETICO", qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }],
    discountCents: 0, payments: [{ method: "pix", amountCents: 3333 }], changeCents: 0, ...extra,
  };
}

const products = [{ id: "c3c3c3c3-0000-4000-8000-000000000003", name: "Caneta SINTETICO", sku: "CAN-1", gtin: null, priceCents: 3333, unit: "UN", tracksLots: false }];

beforeEach(async () => {
  db = await openPosDb(new IDBFactory());
  connection.reset();
});

describe("F5-D6: aparelho, catálogo e sair", () => {
  it("deviceId é gerado no primeiro uso e reaproveitado (UUID)", async () => {
    const first = await ensureDeviceId(db);
    const second = await ensureDeviceId(db);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(second).toBe(first);
  });

  it("catálogo com mais de 12 h bloqueia venda offline", async () => {
    await saveCatalog(db, scope, products, T0);
    await expect(assertCatalogFresh(db, scope, new Date(T0.getTime() + CATALOG_TTL_MS))).resolves.toEqual(products);
    await expect(assertCatalogFresh(db, scope, new Date(T0.getTime() + CATALOG_TTL_MS + 1))).rejects.toMatchObject({
      code: "POS_OFFLINE_CATALOG_EXPIRED", message: "Catálogo desatualizado: conecte para atualizar.",
    });
    expect(await loadCatalog(db, scope, new Date(T0.getTime() + CATALOG_TTL_MS + 1))).toMatchObject({ expired: true, savedAt: T0.toISOString() });
    // Sem catálogo da empresa: também bloqueia; o de outra empresa não serve.
    await expect(assertCatalogFresh(db, { ...scope, companyId: "empresa-b" }, T0)).rejects.toMatchObject({ code: "POS_OFFLINE_CATALOG_EXPIRED" });
  });

  it("sair apaga catálogo e estado e mantém a fila com venda pendente (com o aviso)", async () => {
    const deviceId = await ensureDeviceId(db);
    await saveCatalog(db, scope, products, T0);
    await saveShiftContext(db, scope, { terminalId: "a1a1a1a1-0000-4000-8000-000000000001", shiftId: "b2b2b2b2-0000-4000-8000-000000000002", openedAt: T0.toISOString(), operatorUserId: "caixa-1", operatorName: "Caixa 1" });
    const queue = createOfflineQueue(db, scope, () => T0);
    const kept = sale();
    const sent = sale();
    await queue.enqueue(kept);
    await queue.enqueue(sent);
    await queue.mark(sent.clientSaleId, "aceita");
    const result = await logoutCleanup(db);
    expect(result).toEqual({ unsent: 1, warning: "Há 1 venda sem enviar neste aparelho; ela fica aqui até alguém da empresa entrar e enviar." });
    expect(await loadCatalog(db, scope, T0)).toBeNull();
    expect(await readShiftContext(db, scope)).toBeNull();
    expect(await ensureDeviceId(db)).toBe(deviceId);
    // A fila fica com a venda não aceita; a aceita sai no "sair".
    expect((await queue.list()).map((item) => item.clientSaleId)).toEqual([kept.clientSaleId]);
  });

  it("sair sem venda pendente: sem aviso", async () => {
    await ensureDeviceId(db);
    expect(await logoutCleanup(db)).toEqual({ unsent: 0, warning: null });
  });

  it("queda detectada por falha de envio ou navigator.onLine falso; volta quando o heartbeat responde (sem interruptor manual)", () => {
    expect(connection.isOffline()).toBe(false);
    connection.markDown();
    expect(connection.isOffline()).toBe(true);
    connection.markUp();
    expect(connection.isOffline()).toBe(false);
    const original = Object.getOwnPropertyDescriptor(window.navigator, "onLine");
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    try {
      expect(connection.isOffline()).toBe(true);
    } finally {
      if (original) Object.defineProperty(window.navigator, "onLine", original);
      else Reflect.deleteProperty(window.navigator, "onLine");
    }
  });
});
