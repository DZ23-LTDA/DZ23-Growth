import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { saveOfflineEnabled } from "./device";
import { openPosDb, type PosDb } from "./idb";
import { createOfflineQueue, OfflineBlockedError, QUEUE_LIMITS, queuedRecord, type QueuedSaleInput } from "./offline-queue";

/*
 * F5-D6 (ADR-0008 §2.6, §2.7): fila local da venda offline no IndexedDB (`dz23-pdv`, store `fila`), com fake-indexeddb.
 * Registros com a chave da empresa (`tenantId:companyId`); estados na_fila → enviando → aceita | pendencia_estoque | recusada;
 * limite de 500 vendas ou 24 h (aviso em 400 / 20 h); só dinheiro e Pix, sem desconto manual. Dados SINTETICOS.
 */
const scope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };
const T0 = new Date("2026-12-14T12:00:00.000Z");

let db: PosDb;
let clock = T0.getTime();
const now = () => new Date(clock);

function sale(extra: Partial<QueuedSaleInput> = {}): QueuedSaleInput {
  return {
    clientSaleId: crypto.randomUUID(), deviceId: "6f1c2c86-0b8e-4b8f-9a4f-2f2e8f6f8a10", terminalId: "a1a1a1a1-0000-4000-8000-000000000001",
    shiftId: "b2b2b2b2-0000-4000-8000-000000000002", operatorUserId: "caixa-1", soldAt: new Date(clock).toISOString(),
    items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Caneta SINTETICO", qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }],
    discountCents: 0, payments: [{ method: "dinheiro", amountCents: 6000 }], changeCents: 1000, ...extra,
  };
}

beforeEach(async () => {
  clock = T0.getTime();
  db = await openPosDb(new IDBFactory());
});

describe("F5-D6: fila offline (IndexedDB)", () => {
  it("fila guarda e lista em ordem de soldAt (empate por clientSaleId)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    await queue.enqueue(sale({ clientSaleId: "00000000-0000-4000-8000-00000000000c", soldAt: "2026-12-14T11:59:00.000Z" }));
    await queue.enqueue(sale({ clientSaleId: "00000000-0000-4000-8000-00000000000b", soldAt: "2026-12-14T11:00:00.000Z" }));
    await queue.enqueue(sale({ clientSaleId: "00000000-0000-4000-8000-00000000000a", soldAt: "2026-12-14T11:59:00.000Z" }));
    const listed = await queue.list();
    expect(listed.map((item) => item.clientSaleId)).toEqual([
      "00000000-0000-4000-8000-00000000000b", "00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000c",
    ]);
    expect(listed.every((item) => item.state === "na_fila" && item.tenantId === scope.tenantId && item.companyId === scope.companyId)).toBe(true);
    expect(listed[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("contador de pendências bate com a fila (na_fila + enviando; aceita não conta; problemas à parte)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale({ soldAt: "2026-12-14T10:00:00.000Z" });
    const b = sale({ soldAt: "2026-12-14T11:00:00.000Z" });
    const c = sale({ soldAt: "2026-12-14T11:30:00.000Z" });
    const d = sale({ soldAt: "2026-12-14T11:45:00.000Z" });
    for (const item of [a, b, c, d]) await queue.enqueue(item);
    expect(await queue.count()).toEqual({ pending: 4, oldestSoldAt: "2026-12-14T10:00:00.000Z", problems: 0 });
    await queue.mark(a.clientSaleId, "aceita");
    await queue.mark(b.clientSaleId, "enviando");
    await queue.mark(c.clientSaleId, "pendencia_estoque", "Sem saldo de Caneta SINTETICO");
    expect(await queue.count()).toEqual({ pending: 2, oldestSoldAt: "2026-12-14T11:00:00.000Z", problems: 1 });
    const listed = await queue.list();
    expect(listed.find((item) => item.clientSaleId === c.clientSaleId)).toMatchObject({ state: "pendencia_estoque", reason: "Sem saldo de Caneta SINTETICO" });
  });

  it("limite de 500 vendas bloqueia nova venda offline com aviso (aviso a partir de 400)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    // Semeia direto no store (uma transação só): 399 pela gravação em lote + 1 pela fila → 400 = aviso.
    await db.putMany("fila", Array.from({ length: QUEUE_LIMITS.warnSales - 1 }, () => queuedRecord(scope, sale(), null, now())));
    expect(await queue.limits()).toMatchObject({ level: "ok" });
    await queue.enqueue(sale());
    expect(await queue.limits()).toMatchObject({ level: "aviso", message: expect.stringContaining("400") });
    await db.putMany("fila", Array.from({ length: QUEUE_LIMITS.maxSales - QUEUE_LIMITS.warnSales }, () => queuedRecord(scope, sale(), null, now())));
    expect(await queue.limits()).toMatchObject({ level: "bloqueado" });
    await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_QUEUE_FULL", message: expect.stringContaining("500") });
    expect((await queue.count()).pending).toBe(500);
  });

  it("limite de 24 h: venda mais antiga com mais de 24 h bloqueia; aviso a partir de 20 h", async () => {
    const queue = createOfflineQueue(db, scope, now);
    await queue.enqueue(sale({ soldAt: T0.toISOString() }));
    clock = T0.getTime() + 20 * 3_600_000 + 1;
    expect(await queue.limits()).toMatchObject({ level: "aviso" });
    clock = T0.getTime() + 24 * 3_600_000 + 1;
    await expect(queue.enqueue(sale({ soldAt: new Date(clock).toISOString() }))).rejects.toBeInstanceOf(OfflineBlockedError);
  });

  it("offline só aceita dinheiro e Pix, sem desconto manual", async () => {
    const queue = createOfflineQueue(db, scope, now);
    await expect(queue.enqueue(sale({ payments: [{ method: "credito", amountCents: 5000 }], changeCents: 0 }))).rejects.toMatchObject({ code: "POS_OFFLINE_CARD_NOT_ALLOWED" });
    await expect(queue.enqueue(sale({ payments: [{ method: "fiado", amountCents: 5000 }], changeCents: 0 }))).rejects.toMatchObject({ code: "POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED" });
    await expect(queue.enqueue(sale({ discountCents: 100 }))).rejects.toMatchObject({ code: "POS_OFFLINE_DISCOUNT_NOT_ALLOWED" });
    expect((await queue.count()).pending).toBe(0);
  });

  it("enviando volta a na_fila ao reabrir; aceita sai da fila em até 24 h", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale();
    const b = sale();
    await queue.enqueue(a);
    await queue.enqueue(b);
    await queue.mark(a.clientSaleId, "enviando");
    await queue.mark(b.clientSaleId, "aceita");
    // Reabriu o navegador: outra instância da fila sobre o mesmo banco.
    const reopened = createOfflineQueue(db, scope, now);
    expect(await reopened.resetSending()).toBe(1);
    expect((await reopened.list()).find((item) => item.clientSaleId === a.clientSaleId)!.state).toBe("na_fila");
    clock = T0.getTime() + 24 * 3_600_000 + 1;
    expect(await reopened.purgeAccepted()).toBe(1);
    expect((await reopened.list()).map((item) => item.clientSaleId)).toEqual([a.clientSaleId]);
  });

  it("registros de outra empresa ficam fora da lista desta sessão (só contados)", async () => {
    const mine = createOfflineQueue(db, scope, now);
    const other = createOfflineQueue(db, { tenantId: "tenant-sintetico", companyId: "empresa-b" }, now);
    await mine.enqueue(sale());
    await other.enqueue(sale());
    await other.enqueue(sale());
    expect(await mine.list()).toHaveLength(1);
    expect(await mine.foreignCount()).toBe(2);
    expect(await other.list()).toHaveLength(2);
  });

  describe("SEG-13: o aparelho para de vender sem internet até reconectar", () => {
    const signal = { serverAt: T0.toISOString(), deviceAt: T0.toISOString() };

    it("quando a fila somaria mais do que o servidor deixou; a venda que cabe entra, e esvaziar a fila libera", async () => {
      await saveOfflineEnabled(db, scope, true, { ...signal, queueMaxCents: 10_000, sellUntil: null });
      const queue = createOfflineQueue(db, scope, now);
      const first = await queue.enqueue(sale());
      await queue.enqueue(sale());
      expect(await queue.limits()).toMatchObject({ level: "bloqueado", message: expect.stringContaining("100,00") });
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_QUEUE_FULL" });
      // Repetir a venda que já está na fila devolve a mesma: nada se perde.
      await expect(queue.enqueue(first)).resolves.toMatchObject({ clientSaleId: first.clientSaleId });
      expect((await queue.count()).pending).toBe(2);
      await queue.mark(first.clientSaleId, "aceita");
      await expect(queue.enqueue(sale())).resolves.toMatchObject({ state: "na_fila" });
    });

    it("quando a assinatura vence, pela hora do servidor mesmo com o relógio do aparelho atrasado; o que está na fila fica", async () => {
      // O relógio do aparelho está duas horas atrás do servidor.
      await saveOfflineEnabled(db, scope, true, { serverAt: new Date(clock + 2 * 3_600_000).toISOString(), deviceAt: T0.toISOString(), sellUntil: new Date(clock + 3 * 3_600_000).toISOString() });
      const queue = createOfflineQueue(db, scope, now);
      await queue.enqueue(sale());
      clock += 3_600_000;
      expect(await queue.limits()).toMatchObject({ level: "bloqueado", message: expect.stringContaining("assinatura") });
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_ACCESS_ENDED" });
      expect((await queue.count()).pending).toBe(1);
      await saveOfflineEnabled(db, scope, true, { ...signal, sellUntil: null });
      await expect(queue.enqueue(sale())).resolves.toMatchObject({ state: "na_fila" });
    });

    it("quando o relógio volta para antes do último sinal (o acerto de poucos minutos não conta)", async () => {
      await saveOfflineEnabled(db, scope, true, { ...signal, sellUntil: null });
      const queue = createOfflineQueue(db, scope, now);
      clock -= 4 * 60_000;
      await expect(queue.enqueue(sale())).resolves.toMatchObject({ state: "na_fila" });
      clock -= 2 * 60_000;
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_CLOCK_CHANGED" });
    });

    it("com a assinatura vencida, voltar o relógio não reabre, nem aos poucos; só o sinal novo libera", async () => {
      const ended = { ...signal, sellUntil: new Date(clock + 3_600_000).toISOString() };
      await saveOfflineEnabled(db, scope, true, ended);
      const queue = createOfflineQueue(db, scope, now);
      await queue.enqueue(sale());
      clock += 3_600_000;
      expect(await queue.limits()).toMatchObject({ level: "bloqueado", message: expect.stringContaining("assinatura") });
      // Poucos minutos antes do fim, dentro da folga do relógio: o prazo já passou neste aparelho.
      clock -= 3 * 60_000;
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_ACCESS_ENDED" });
      clock = T0.getTime() + 60_000;
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_CLOCK_CHANGED" });
      // Reabrir a tela não esquece o que o aparelho já viu.
      await expect(createOfflineQueue(db, scope, now).enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_CLOCK_CHANGED" });
      expect((await queue.count()).pending).toBe(1);
      await saveOfflineEnabled(db, scope, true, { serverAt: now().toISOString(), deviceAt: now().toISOString(), sellUntil: null });
      await expect(queue.enqueue(sale())).resolves.toMatchObject({ state: "na_fila" });
    });

    it("a venda mais nova da fila também marca a hora: o relógio não pode ficar antes dela", async () => {
      await saveOfflineEnabled(db, scope, true, { ...signal, sellUntil: new Date(clock + 3_600_000).toISOString() });
      await db.put("fila", queuedRecord(scope, sale({ soldAt: new Date(clock + 2 * 3_600_000).toISOString() }), null, now()));
      const queue = createOfflineQueue(db, scope, now);
      expect(await queue.limits()).toMatchObject({ level: "bloqueado", message: expect.stringContaining("relógio") });
      await expect(queue.enqueue(sale())).rejects.toMatchObject({ code: "POS_OFFLINE_CLOCK_CHANGED" });
    });
  });
});
