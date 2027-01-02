import { describe, expect, it } from 'vitest';

import { FinanceReturnCancellationService } from '../api/src/finance/returns/return-cancellation.service.js';
import { SALE_HAS_HELD_RETURN, liveReturnMessage } from '../api/src/fiscal/events/returns/live-return.query.js';
import { SettlementLinkService } from '../api/src/fiscal/settlement/index.js';
import { returnMoneyReference } from '../api/src/fiscal/events/returns/index.js';
import { fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';
import { authorizedOutcome, rejectedOutcome } from './helpers/fiscal-issuance-fakes.js';
import { returns2027 } from './helpers/r27-devolucao-2027.js';

import type { HeldReturnEffectsPort, HeldReturnView } from '../api/src/fiscal/events/returns/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * R27: devolução de venda de 2026 pedida em 2027, com a empresa em produção e a nota ainda não liberada. Serviço, emissão, cálculo e financeiro reais, em
 * memória; o emissor é falso. Concorrência, RLS e estoque: r27-devolucao-guardada.integration.test.ts. Dados SINTETICOS.
 */
const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222' };
let seq = 0;
const key = () => `chave-guardada-SINTETICO-${String(++seq).padStart(4, '0')}`;
type Refusal = Error & { code: string; statusCode: number; details: Record<string, unknown> & { held?: HeldReturnView; taskId?: string } };
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => promise.then(() => { throw new Error('era para recusar'); }, (error: Refusal) => error);

/** Venda de R$ 1.000,00 (10 mesas de R$ 100,00) a prazo ou já paga, com nota autorizada em 2026. `back(3)` = devolver 3 mesas = R$ 300,00. */
async function store(options: { paid?: boolean } = {}) {
  const fx = fiscalFinanceFixture();
  const books: FinanceScope = await fx.freshScope();
  const cancellations = new FinanceReturnCancellationService({ ledger: fx.ledger, repository: fx.ledgerRepository, setup: fx.setup, titles: { titlesOf: async () => [sale.document.id] } });
  const sale = await fx.saleTitle(books, { installments: [100_000] });
  const effects: HeldReturnEffectsPort<unknown> = {
    recordReturn: (tx, _scope, input) => fx.returns.recordReturn(tx, books, input),
    handDiscountCents: (tx, _scope, id) => fx.returns.handDiscountCents(tx, books, id),
    async undoHeld(tx, _scope, input) {
      if (input.reference !== null) await cancellations.undoReturn(tx, books, { fiscalDocumentId: input.reference, originalDocumentId: input.originalDocumentId, cancelledBy: input.cancelledBy });
    },
  };
  const env = await returns2027(SCOPE, { effects, sale: { quantity: '10', unitPriceCents: 10_000 } });
  env.environment('producao');
  const { h, invoiced, returns } = env;
  fx.linkTitles(books, invoiced.document.id, [sale.document.id]);
  const installment = sale.installments[0]!.id;
  if (options.paid) await fx.settle(books, installment, { principalCents: 100_000 });
  const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
  const lines = (quantity: number) => [{ itemId: invoiced.items[0]!, quantity: String(quantity) }];
  const ask = async (quantity: number, more: { settledByHandCents?: number; idempotencyKey?: string } = {}) => {
    const seen = await returns.preview(h.actor(), ref, { lines: lines(quantity) });
    return returns.issue(h.actor(), ref, { lines: lines(quantity), previewHash: seen.previewHash, idempotencyKey: key(), ...more });
  };
  const open = async () => { const row = await fx.installment(books, installment); return row.amountCents - row.paidCents; };
  /** Créditos do cliente ainda a pagar. */
  const credits = async () => {
    const found = (await fx.ledgerRepository.listEntries(undefined, books, {})).map((entry) => entry.documentId).filter((id): id is string => id !== null && id !== sale.document.id);
    const rows = await Promise.all([...new Set(found)].map(async (id) => (await fx.ledgerRepository.findDocument(undefined, books, id))!));
    return rows.filter((row) => row.document.direction === 'pagar' && row.document.status === 'ativo').flatMap((row) => row.installments).reduce((sum, row) => sum + (row.status === 'cancelada' ? 0 : row.amountCents - row.paidCents), 0);
  };
  const balance = async () => (await returns.related(h.actor(), invoiced.document.id)).balance![0]!.available;
  const release = () => { env.environment(null); h.provider.issueScript = (_reference: string, type: Parameters<typeof authorizedOutcome>[0]) => authorizedOutcome(type, 50 + ++seq); };
  const issueHeld = async (requestId: string) => {
    const seen = await returns.previewHeld(h.actor(), requestId);
    return { seen, issued: await returns.issueHeld(h.actor(), requestId, { previewHash: seen.previewHash, idempotencyKey: key() }) };
  };
  return { ...env, fx, books, cancellations, installment, ref, lines, ask, open, credits, balance, release, issueHeld, tasks: () => h.returnsBackend.memory.tasks() };
}

describe('devolução guardada: o dinheiro entra uma vez só', () => {
  it('venda a prazo: guardar abate na hora, diz o que foi feito e o que falta, e a nota que sai depois não abate de novo', async () => {
    const shop = await store();
    const refused = await refusal(shop.ask(3));
    expect(refused).toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', statusCode: 409 });
    expect(await shop.open()).toBe(70_000);
    const held = refused.details.held!;
    expect(held).toMatchObject({ amountCents: 30_000, settledByHandCents: 0, waiting: true, undone: null });
    expect(held.done.join(' ')).toMatch(/R\$\s300,00 já entraram no financeiro/u);
    expect(held.missing.join(' ')).toMatch(/Estoque.*Emitir a nota/su);
    expect(shop.tasks()).toMatchObject([{ id: held.taskId, data: { type: 'devolucao_aguarda_liberacao', status: 'open', amountCents: 30_000, dueDate: '2027-01-22', requestId: held.requestId } }]);
    expect(await shop.balance()).toBe('7');

    shop.release();
    const { seen, issued } = await shop.issueHeld(held.requestId);
    expect(seen.consequences.join(' ')).toContain('nada é lançado de novo');
    expect(issued.document).toMatchObject({ status: 'autorizada', purpose: 'devolucao', factDate: '2027-01-15' });
    expect(await shop.open()).toBe(70_000);
    expect(await shop.credits()).toBe(0);
    expect(shop.tasks()).toMatchObject([{ data: { status: 'done' } }]);
    expect((await shop.returns.related(shop.h.actor(), shop.ref.documentId)).items).toMatchObject([{ document: { status: 'autorizada' }, held: { waiting: false, missing: [] } }]);
  });

  it('venda já paga: guardar registra o crédito do cliente, e a nota não registra outro', async () => {
    const shop = await store({ paid: true });
    const held = (await refusal(shop.ask(3))).details.held!;
    expect([await shop.open(), await shop.credits()]).toEqual([0, 30_000]);
    shop.release();
    await shop.issueHeld(held.requestId);
    expect([await shop.open(), await shop.credits()]).toEqual([0, 30_000]);
  });

  it('R$ 1.000,00 com R$ 300,00 já abatidos à mão: o sistema pergunta, e nem ao guardar nem quando a nota sai abate mais R$ 300,00', async () => {
    const shop = await store();
    await shop.fx.settle(shop.books, shop.installment, { principalCents: 30_000, discountCents: 30_000 });
    expect(await shop.open()).toBe(70_000);
    expect((await shop.returns.preview(shop.h.actor(), shop.ref, { lines: shop.lines(3) })).handDiscountCents).toBe(30_000);
    expect(await refusal(shop.ask(3))).toMatchObject({ code: 'FISCAL_RETURN_HAND_SETTLEMENT_UNCONFIRMED', statusCode: 409, details: { handDiscountCents: 30_000 } });
    expect(shop.h.returnsBackend.memory.requests(), 'a pergunta não grava nada').toEqual([]);

    const held = (await refusal(shop.ask(3, { settledByHandCents: 30_000 }))).details.held!;
    expect(await shop.open()).toBe(70_000);
    expect(held.done.join(' ')).toMatch(/R\$\s300,00 você informou que já tinha acertado por fora/u);
    shop.release();
    await shop.issueHeld(held.requestId);
    expect([await shop.open(), await shop.credits()]).toEqual([70_000, 0]);
    expect((await shop.returns.preview(shop.h.actor(), shop.ref, { lines: shop.lines(1) })).handDiscountCents, 'o desconto já tem dono').toBeUndefined();
  });

  it('dinheiro já devolvido por fora numa venda paga, em parte: só o resto vira crédito', async () => {
    const shop = await store({ paid: true });
    const held = (await refusal(shop.ask(3, { settledByHandCents: 10_000 }))).details.held!;
    expect(await shop.credits()).toBe(20_000);
    shop.release();
    await shop.issueHeld(held.requestId);
    expect(await shop.credits()).toBe(20_000);
  });

  it('a devolução com nota liberada também não abate de novo o que já foi acertado por fora', async () => {
    const shop = await store();
    await shop.fx.settle(shop.books, shop.installment, { principalCents: 30_000, discountCents: 30_000 });
    shop.release();
    expect(await refusal(shop.ask(3))).toMatchObject({ code: 'FISCAL_RETURN_HAND_SETTLEMENT_UNCONFIRMED' });
    await shop.ask(3, { settledByHandCents: 30_000 });
    expect(await shop.open()).toBe(70_000);
    await shop.ask(2, { settledByHandCents: 0 });
    expect(await shop.open()).toBe(50_000);
  });

  it.each([[30_001, 3], [-1, 3]])('valor acertado por fora fora do limite (%i) recusa', async (settledByHandCents, quantity) => {
    const shop = await store();
    expect(await refusal(shop.ask(quantity, { settledByHandCents }))).toMatchObject({ code: 'FISCAL_RETURN_HAND_SETTLEMENT_INVALID', statusCode: 400 });
    expect(await shop.open()).toBe(100_000);
  });
});

describe('devolução guardada: repetir, concorrer com o saldo e desfazer', () => {
  it('pedir de novo (mesma chave ou outra, no mesmo dia ou depois) devolve a mesma guardada e não lança nada', async () => {
    const shop = await store();
    const idempotencyKey = key();
    const first = (await refusal(shop.ask(3, { idempotencyKey }))).details.held!;
    const again = await refusal(shop.ask(3, { idempotencyKey }));
    expect(again.details.held!.requestId).toBe(first.requestId);
    expect(again.message).toContain('já estava guardada');
    expect((await refusal(shop.ask(3))).details.held!.requestId).toBe(first.requestId);
    shop.at('2027-01-20');
    expect((await refusal(shop.ask(3))).details.held!.requestId).toBe(first.requestId);
    expect(await shop.open()).toBe(70_000);
    expect([shop.h.returnsBackend.memory.holds().length, shop.h.returnsBackend.memory.requests().length, shop.tasks().length]).toEqual([1, 1, 1]);
  });

  it('a guardada consome o saldo da nota: não se devolve mais do que foi vendido', async () => {
    const shop = await store();
    await refusal(shop.ask(7));
    expect(await shop.balance()).toBe('3');
    expect(await refusal(shop.ask(4))).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
    expect(await shop.open()).toBe(30_000);
    shop.release();
    expect(await refusal(shop.ask(4))).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
  });

  it('devolução inteira pedida de novo: a recusa diz que ela já está guardada, e nada é lançado', async () => {
    const shop = await store();
    await refusal(shop.ask(10));
    expect(await refusal(shop.ask(10))).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL', message: expect.stringMatching(/já está guardada/u) });
    expect((await refusal(shop.ask(1))).message).not.toMatch(/já está guardada/u);
    expect(await shop.open()).toBe(0);
  });

  it('outra pessoa guarda enquanto o pedido está na tela: o saldo vale o do momento de gravar', async () => {
    const shop = await store();
    const { requests } = shop.h.returnsBackend;
    const lock = requests.lockOriginal.bind(requests);
    let first: Refusal | undefined;
    requests.lockOriginal = async (...args) => {
      requests.lockOriginal = lock;
      first = await refusal(shop.ask(7));
      return lock(...args);
    };
    expect(await refusal(shop.ask(4))).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
    expect(first!.details.held).toBeDefined();
  });

  it('desfazer devolve o dinheiro e o saldo, conclui a tarefa e não se repete; depois dá para pedir de novo', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    const undone = await shop.returns.undoHeld(shop.h.actor(), held.requestId, 'O cliente desistiu');
    expect(undone).toMatchObject({ waiting: false, undone: { reason: 'O cliente desistiu' }, missing: [] });
    expect([await shop.open(), await shop.balance()]).toEqual([100_000, '10']);
    expect(shop.tasks()).toMatchObject([{ data: { status: 'done' } }]);
    expect(await shop.returns.undoHeld(shop.h.actor(), held.requestId, 'De novo')).toEqual(undone);
    expect(await shop.open()).toBe(100_000);

    const second = (await refusal(shop.ask(3))).details.held!;
    expect(second.requestId).not.toBe(held.requestId);
    expect(await shop.open()).toBe(70_000);
    shop.release();
    expect(await refusal(shop.issueHeld(held.requestId))).toMatchObject({ code: 'FISCAL_RETURN_HOLD_UNDONE' });
    expect(await refusal(shop.h.issuance.issue(shop.h.actor(), { origin: { kind: 'devolucao', id: held.requestId }, type: 'nfe', establishmentId: shop.invoiced.document.establishmentId,
      previewHash: 'a'.repeat(64), idempotencyKey: key() }))).toMatchObject({ code: 'FISCAL_RETURN_HOLD_UNDONE' });
  });

  it('sem o financeiro ligado, nada é guardado: recusa em vez de dizer que o dinheiro entrou', async () => {
    const shop = await store();
    const seen = await shop.returns.preview(shop.h.actor(), shop.ref, { lines: shop.lines(3) });
    expect(await refusal(shop.withoutEffects().issue(shop.h.actor(), shop.ref, { lines: shop.lines(3), previewHash: seen.previewHash, idempotencyKey: key() })))
      .toMatchObject({ code: 'FISCAL_RETURN_EFFECTS_UNAVAILABLE', statusCode: 503 });
    expect(shop.h.returnsBackend.memory.requests()).toEqual([]);
  });

  it('em homologação a devolução fica guardada sem mexer no dinheiro nem perguntar de desconto', async () => {
    const shop = await store();
    await shop.fx.settle(shop.books, shop.installment, { principalCents: 30_000, discountCents: 30_000 });
    shop.environment('homologacao');
    shop.at('2027-03-01');
    expect((await shop.returns.preview(shop.h.actor(), shop.ref, { lines: shop.lines(3) })).handDiscountCents).toBeUndefined();
    const held = (await refusal(shop.ask(3))).details.held!;
    expect(held.done.join(' ')).toContain('nada entrou no financeiro');
    expect(await shop.open()).toBe(70_000);
  });

  it('com a nota emitida não se desfaz a guardada: cancela-se a nota', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    shop.release();
    await shop.issueHeld(held.requestId);
    expect(await refusal(shop.returns.undoHeld(shop.h.actor(), held.requestId, 'Engano'))).toMatchObject({ code: 'FISCAL_RETURN_HOLD_HAS_NOTE', statusCode: 409 });
    expect(await shop.open()).toBe(70_000);
  });

  it('"só os seus": a guardada de outra pessoa não existe para quem só vê as próprias', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    const other = { ...shop.h.actor(), actorId: 'vendedor-SINTETICO', ownOnly: true };
    for (const attempt of [shop.returns.previewHeld(other, held.requestId), shop.returns.undoHeld(other, held.requestId, 'Engano'),
      shop.returns.issueHeld(other, held.requestId, { previewHash: 'a'.repeat(64), idempotencyKey: key() })]) {
      expect(await refusal(attempt)).toMatchObject({ code: 'FISCAL_RETURN_HOLD_NOT_FOUND', statusCode: 404 });
    }
    expect(await shop.open()).toBe(70_000);
  });
});

describe('devolução guardada: a nota que sai depois', () => {
  it('ainda travada: emitir de novo só repete o que já foi feito', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    const sent = shop.h.provider.issued.length;
    expect(await refusal(shop.issueHeld(held.requestId))).toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', details: { held: { requestId: held.requestId, waiting: true } } });
    expect([shop.h.provider.issued.length, await shop.open()]).toEqual([sent, 70_000]);
  });

  it('nota recusada pela autoridade: a guardada continua esperando, e a tentativa seguinte não abate de novo', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    shop.release();
    shop.h.provider.issueScript = (_reference: string, type: Parameters<typeof rejectedOutcome>[0]) => rejectedOutcome(type);
    expect((await shop.issueHeld(held.requestId)).issued.document.status).toBe('rejeitada');
    expect((await shop.returns.related(shop.h.actor(), shop.ref.documentId)).items[0]!.held!.waiting).toBe(true);
    expect(await shop.balance()).toBe('7');
  });

  it('dinheiro que já entrou em produção não sai com nota de homologação', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    shop.environment('homologacao');
    expect(await refusal(shop.issueHeld(held.requestId))).toMatchObject({ code: 'FISCAL_RETURN_HOLD_ENVIRONMENT' });
  });

  it('nota com valor diferente do guardado: nada é lançado, e a diferença vira uma tarefa', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    const requests = shop.h.returnsBackend.requests;
    const findHold = requests.findHold.bind(requests);
    requests.findHold = async (...args) => { const hold = await findHold(...args); return hold && { ...hold, amountCents: 29_950 }; };
    shop.release();
    await shop.issueHeld(held.requestId);
    expect(await shop.open()).toBe(70_000);
    expect(shop.tasks().find((task) => task.data.type === 'devolucao_valor_diferente')!.data).toMatchObject({ status: 'open', heldCents: 29_950, noteCents: 30_000, title: expect.stringMatching(/R\$\s0,50/u) });
  });

  it('cancelar a nota depois desfaz o lançamento feito ao guardar, pela referência dele', async () => {
    const shop = await store();
    const held = (await refusal(shop.ask(3))).details.held!;
    shop.release();
    const { issued } = await shop.issueHeld(held.requestId);
    const { requests } = shop.h.returnsBackend;
    const { reference } = await returnMoneyReference(requests, undefined, SCOPE, held.requestId, '99999999-9999-4999-8999-999999999999');
    expect(reference, 'a tentativa seguinte também acha o lançamento').toBe(issued.document.id);
    const stock: unknown[] = [];
    const settlement = new SettlementLinkService<unknown>({ fiscal: {} as never, links: {} as never, finance: {} as never, calculations: {} as never,
      returns: { undoReturn: (tx, _scope, input) => shop.cancellations.undoReturn(tx, shop.books, input) }, stock: { undoReturn: async (_tx, _scope, input) => { stock.push(input); } },
      returnReference: async (tx, scope, note) => (await returnMoneyReference(requests, tx, scope, note.requestId, note.id)).reference });
    await settlement.onCancelled(undefined, SCOPE, { ...issued.document, environment: 'producao', cancelledAt: null } as never);
    expect([await shop.open(), stock.length]).toEqual([100_000, 1]);
  });

  it('a venda com devolução guardada não se cancela, e a mensagem manda desfazer a guardada', () => {
    expect(liveReturnMessage('guardada')).toBe(SALE_HAS_HELD_RETURN);
    expect(SALE_HAS_HELD_RETURN).toContain('Desfazer devolução guardada');
    expect(liveReturnMessage('autorizada')).not.toBe(SALE_HAS_HELD_RETURN);
  });
});
