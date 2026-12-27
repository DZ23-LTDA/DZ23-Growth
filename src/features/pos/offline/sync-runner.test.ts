import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { openPosDb, type PosDb } from "./idb";
import { createOfflineQueue, type QueuedSale, type QueuedSaleInput } from "./offline-queue";
import { retryDelayMs, runSync, type SyncApi, type SyncSubmitResult } from "./sync-runner";

/*
 * F5-D6 (ADR-0008 §2.10): o executor envia UMA venda por vez, em ordem de soldAt (empate por clientSaleId); resposta de negócio
 * (aceita, pendencia_estoque, recusada) marca e segue; rede/timeout/5xx deixa na_fila e espera 5 s, 15 s, 60 s até 5 min; 401 e
 * 403 param a rodada; só envia os registros da empresa da sessão. A garantia contra duplicidade é o servidor (chave derivada).
 */
const scope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };
let db: PosDb;
/** Relógio fixo do aparelho (as vendas são de 14/12; o limite de 24 h conta a partir dele). */
const now = () => new Date("2026-12-14T12:30:00.000Z");

function sale(soldAt: string, extra: Partial<QueuedSaleInput> = {}): QueuedSaleInput {
  return {
    clientSaleId: crypto.randomUUID(), deviceId: "6f1c2c86-0b8e-4b8f-9a4f-2f2e8f6f8a10", terminalId: "a1a1a1a1-0000-4000-8000-000000000001",
    shiftId: "b2b2b2b2-0000-4000-8000-000000000002", operatorUserId: "caixa-1", soldAt,
    items: [{ productId: "c3c3c3c3-0000-4000-8000-000000000003", name: "Caneta SINTETICO", qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }],
    discountCents: 0, payments: [{ method: "pix", amountCents: 3333 }], changeCents: 0, ...extra,
  };
}

/** Servidor de teste: guarda as vendas pela chave derivada (como o banco) e responde o estado escolhido por venda. */
function fakeServer(answers: Record<string, SyncSubmitResult["state"] | Error> = {}) {
  const stored = new Map<string, SyncSubmitResult>();
  const calls: string[] = [];
  const api: SyncApi = {
    submit: vi.fn(async (item: QueuedSale) => {
      calls.push(item.clientSaleId);
      const answer = answers[item.clientSaleId];
      if (answer instanceof Error) throw answer;
      const key = `pos-v2:${item.deviceId}:${item.clientSaleId}`;
      const prior = stored.get(key);
      if (prior) return { ...prior, replayed: true };
      const state = answer ?? "aceita";
      const result: SyncSubmitResult = {
        state, saleId: state === "recusada" ? null : crypto.randomUUID(), offlineSaleId: crypto.randomUUID(), replayed: false,
        ...(state === "recusada" ? { reason: { code: "POS_OFFLINE_CARD_NOT_ALLOWED", message: "Cartão exige internet." } } : {}),
        ...(state === "pendencia_estoque" ? { reason: { code: "estoque", message: "Venda aceita com pendência de estoque." } } : {}),
      };
      stored.set(key, result);
      return result;
    }),
  };
  return { api, calls, stored };
}

beforeEach(async () => {
  db = await openPosDb(new IDBFactory());
});

describe("F5-D6: executor da sincronização", () => {
  it("uma por vez, em ordem de soldAt; marca cada uma com a resposta do servidor", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const late = sale("2026-12-14T12:00:00.000Z");
    const early = sale("2026-12-14T10:00:00.000Z");
    await queue.enqueue(late);
    await queue.enqueue(early);
    const server = fakeServer();
    let inFlight = 0;
    let maxInFlight = 0;
    const original = server.api.submit;
    server.api.submit = async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try { return await original(item); } finally { inFlight -= 1; }
    };
    const outcome = await runSync(queue, server.api);
    expect(outcome).toMatchObject({ accepted: 2, pending: 0, rejected: 0, stopped: null });
    expect(server.calls).toEqual([early.clientSaleId, late.clientSaleId]);
    expect(maxInFlight).toBe(1);
    expect((await queue.list()).map((item) => item.state)).toEqual(["aceita", "aceita"]);
  });

  it("sync continua depois de uma pendência de estoque (e de uma recusada)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    const b = sale("2026-12-14T10:05:00.000Z");
    const c = sale("2026-12-14T10:10:00.000Z");
    for (const item of [a, b, c]) await queue.enqueue(item);
    const server = fakeServer({ [a.clientSaleId]: "pendencia_estoque", [b.clientSaleId]: "recusada" });
    const outcome = await runSync(queue, server.api);
    expect(outcome).toMatchObject({ accepted: 1, pending: 1, rejected: 1, stopped: null });
    expect(server.calls).toEqual([a.clientSaleId, b.clientSaleId, c.clientSaleId]);
    const states = Object.fromEntries((await queue.list()).map((item) => [item.clientSaleId, item]));
    expect(states[a.clientSaleId]).toMatchObject({ state: "pendencia_estoque" });
    expect(states[b.clientSaleId]).toMatchObject({ state: "recusada", reason: "Cartão exige internet." });
    expect(states[c.clientSaleId]).toMatchObject({ state: "aceita" });
    expect(await queue.count()).toMatchObject({ pending: 0, problems: 2 });
  });

  it("enviando volta a na_fila ao recarregar e não duplica (o servidor devolve a mesma venda)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    await queue.enqueue(a);
    const server = fakeServer();
    // Primeira tentativa chegou ao servidor, mas a aba fechou antes de marcar: a venda ficou "enviando".
    await server.api.submit((await queue.list())[0]!);
    await queue.mark(a.clientSaleId, "enviando");
    const reopened = createOfflineQueue(db, scope, now);
    await reopened.resetSending();
    const outcome = await runSync(reopened, server.api);
    expect(outcome.accepted).toBe(1);
    expect(server.stored.size).toBe(1);
    expect((await reopened.list())[0]).toMatchObject({ state: "aceita" });
  });

  it("rede caída deixa na fila e espera 5 s, 15 s, 60 s até 5 min; as outras ficam para a próxima rodada", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    const b = sale("2026-12-14T10:05:00.000Z");
    await queue.enqueue(a);
    await queue.enqueue(b);
    const server = fakeServer({ [a.clientSaleId]: new ApiError({ code: "timeout", message: "Tempo esgotado" }) });
    const outcome = await runSync(queue, server.api, { attempt: 0 });
    expect(outcome).toMatchObject({ accepted: 0, stopped: "rede", retryInMs: 5_000 });
    expect((await queue.list()).map((item) => item.state)).toEqual(["na_fila", "na_fila"]);
    expect([0, 1, 2, 3, 4, 9].map(retryDelayMs)).toEqual([5_000, 15_000, 60_000, 300_000, 300_000, 300_000]);
    const server5xx = fakeServer({ [a.clientSaleId]: new ApiError({ code: "server", httpStatus: 503, message: "Indisponível" }) });
    expect(await runSync(queue, server5xx.api, { attempt: 2 })).toMatchObject({ stopped: "rede", retryInMs: 60_000 });
  });

  it("401 para a rodada (sessão vencida) e 403 para a rodada desta sessão; nada é marcado como recusado", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    await queue.enqueue(a);
    const expired = fakeServer({ [a.clientSaleId]: new ApiError({ code: "unauthorized", httpStatus: 401, message: "Sessão vencida" }) });
    expect(await runSync(queue, expired.api)).toMatchObject({ stopped: "sessao", accepted: 0, rejected: 0 });
    const forbidden = fakeServer({ [a.clientSaleId]: new ApiError({ code: "forbidden", httpStatus: 403, message: "Só os seus" }) });
    expect(await runSync(queue, forbidden.api)).toMatchObject({ stopped: "permissao" });
    expect((await queue.list())[0]).toMatchObject({ state: "na_fila" });
  });

  it("402 (assinatura do DZ23 vencida): a rodada para e a venda feita sem internet continua na fila", async () => {
    const queue = createOfflineQueue(db, scope, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    await queue.enqueue(a);
    const unpaid = fakeServer({ [a.clientSaleId]: new ApiError({ code: "unknown", httpStatus: 402, message: "Assinatura vencida" }) });
    expect(await runSync(queue, unpaid.api)).toMatchObject({ stopped: "licenca", accepted: 0, rejected: 0, retryInMs: null });
    expect((await queue.list())[0]).toMatchObject({ state: "na_fila" });
  });

  it("registros de outra empresa não são enviados com esta sessão", async () => {
    const mine = createOfflineQueue(db, scope, now);
    const other = createOfflineQueue(db, { tenantId: "tenant-sintetico", companyId: "empresa-b" }, now);
    const a = sale("2026-12-14T10:00:00.000Z");
    const foreign = sale("2026-12-14T09:00:00.000Z");
    await mine.enqueue(a);
    await other.enqueue(foreign);
    const server = fakeServer();
    await runSync(mine, server.api);
    expect(server.calls).toEqual([a.clientSaleId]);
    expect((await other.list())[0]).toMatchObject({ state: "na_fila" });
  });

  // FIX-O6 G-06 (reescrito): a trava falsa antiga executava o callback na hora, então as duas rodadas corriam juntas e o teste só
  // provava que o nome `dz23-pdv-sync` foi pedido. Agora a trava falsa é uma FILA (como `navigator.locks`: cada pedido espera o
  // anterior terminar), a primeira rodada fica presa no envio e o teste confere que a segunda só termina depois dela, com no máximo
  // uma rodada dentro da trava. Mesmas asserções de antes (nome pedido duas vezes; o servidor guardou uma venda só).
  it("duas abas: com navigator.locks a segunda rodada espera a primeira (o servidor ainda garante a unicidade)", async () => {
    const queue = createOfflineQueue(db, scope, now);
    await queue.enqueue(sale("2026-12-14T10:00:00.000Z"));
    const server = fakeServer();
    const held: string[] = [];
    let tail: Promise<unknown> = Promise.resolve();
    let insideLock = 0;
    let maxInsideLock = 0;
    const locks = {
      request<T>(name: string, callback: () => Promise<T>): Promise<T> {
        held.push(name);
        const run = tail.then(async () => {
          insideLock += 1;
          maxInsideLock = Math.max(maxInsideLock, insideLock);
          try { return await callback(); } finally { insideLock -= 1; }
        });
        tail = run.catch(() => undefined);
        return run;
      },
    };
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstSubmitted!: () => void;
    const submitted = new Promise<void>((resolve) => { firstSubmitted = resolve; });
    const slowApi: SyncApi = {
      submit: async (item) => { firstSubmitted(); await firstHeld; return server.api.submit(item); },
    };
    const finished: string[] = [];

    const first = runSync(queue, slowApi, { locks }).then((outcome) => { finished.push("primeira"); return outcome; });
    await submitted;
    const second = runSync(createOfflineQueue(db, scope, now), slowApi, { locks }).then((outcome) => { finished.push("segunda"); return outcome; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(finished).toEqual([]);

    releaseFirst();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(finished).toEqual(["primeira", "segunda"]);
    expect(maxInsideLock).toBe(1);
    expect(firstOutcome).toMatchObject({ accepted: 1, stopped: null });
    expect(secondOutcome).toMatchObject({ accepted: 0, pending: 0, rejected: 0, stopped: null });
    expect(held).toEqual(["dz23-pdv-sync", "dz23-pdv-sync"]);
    expect(server.stored.size).toBe(1);
  });
});
