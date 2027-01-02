import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { posTefRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-tef.js';
import {
  TEF_ERROR_CODES,
  TefError,
  TefSaleLinkError,
  TefService,
  TefSimulatorAdapter,
  cardFee,
  cardFeeCents,
  inMemoryTefBackend,
  linkTefToSale,
  lockApprovedTefForSale,
  providerAuthorizationKey,
} from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { InMemoryTefBackend, StartCardChargeInput, TefActorContext } from '../api/src/pos/tef/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-D4: serviço da maquininha/TEF (em memória + simulador local de verdade em 127.0.0.1) e as rotas no app de teste.
 * Pontos de dinheiro presos aqui: cobrança gravada ANTES de falar com a maquininha; aprovada na maquininha e queda antes de
 * gravar no DZ23 → reconciliação pela chave (uma cobrança só, nada sem registro); prazo esgotado → incerta com consulta antes
 * de qualquer nova tentativa; desfazimento idempotente; mesma chave com outro valor → 409; isolamento por empresa e terminal;
 * "só os seus" pelo dono do turno; taxa por bandeira em ppm calculada no servidor. O que depende do banco (RLS, gatilhos,
 * corrida de duas conexões, up → down → up) está em f5-transacoes-cartao.integration.test.ts. Dados SINTÉTICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const TERMINAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TERMINAL_2 = 'abababab-abab-4bab-8bab-abababababab';
const SHIFT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHIFT_OF_OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SHIFT_CLOSED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SHIFT_CLOSING = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const FOREIGN_SHIFT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const FOREIGN_TERMINAL = '12121212-1212-4212-8212-121212121212';
const SALE = '34343434-3434-4434-8434-343434343434';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
/** Dono do turno: um membro de teste (o operador de caixa é o vendedor no caixa, R-F5-06). */
const OPERATOR = 'vendedor-1';
const ENGLISH = /\b(the|is|was|not|already|required|invalid)\b/iu;
const PAN_LIKE = /[0-9]{13,}/u;
const T0 = new Date('2026-12-13T12:00:00.000Z');

let simulator: TefSimulator;
let clock = T0;
let keySeq = 0;

beforeAll(async () => {
  simulator = await startTefSimulator({ slowMs: 2_000 });
});

afterAll(async () => {
  await simulator.close();
});

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
  clock = T0;
});

const key = (label = 'k') => `chave-${label}-${String(++keySeq).padStart(6, '0')}-sintetica`;
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

function seed(backend: InMemoryTefBackend): void {
  backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
  backend.memory.addTerminal(SCOPE, { id: TERMINAL_2, code: 'CAIXA-3', active: true });
  backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: OPERATOR });
  backend.memory.addShift(SCOPE, { id: SHIFT_OF_OTHER, terminalId: TERMINAL_2, createdBy: 'operador-2' });
  backend.memory.addShift(SCOPE, { id: SHIFT_CLOSED, terminalId: TERMINAL, createdBy: OPERATOR, status: 'fechado' });
  backend.memory.addShift(SCOPE, { id: SHIFT_CLOSING, terminalId: TERMINAL, createdBy: OPERATOR, status: 'fechando' });
  backend.memory.addTerminal(OTHER, { id: FOREIGN_TERMINAL, code: 'CAIXA-9', active: true });
  backend.memory.addShift(OTHER, { id: FOREIGN_SHIFT, terminalId: FOREIGN_TERMINAL, createdBy: OPERATOR });
}

function setup(options: { provider?: 'simulador' | null; timeoutMs?: number } = {}) {
  const backend = inMemoryTefBackend({ now: () => clock });
  seed(backend);
  const provider = options.provider === null ? null : new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: options.timeoutMs ?? 1_500 });
  const service = new TefService({ backend, provider, now: () => clock });
  const events: AuditEvent[] = [];
  const ctx = (overrides: Partial<TefActorContext> = {}): TefActorContext => ({
    scope: SCOPE, actorId: OPERATOR, ownOnly: false, audit: async (event) => { events.push(event); }, ...overrides,
  });
  return { backend, service, events, ctx };
}

function charge(amountCents: number, overrides: Partial<StartCardChargeInput> = {}): StartCardChargeInput {
  return { terminalId: TERMINAL, shiftId: SHIFT, cartRef: `carrinho-${keySeq}-${amountCents}`, method: 'credito', installments: 2, amountCents, ...overrides };
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message: string };
  }
  throw new Error('esperava erro');
}

const authorizeRequests = (idempotencyKey: string) =>
  simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v1/authorizations'
    && (request.body as { idempotencyKey?: string }).idempotencyKey === idempotencyKey).length;

describe('F5-D4: serviço da maquininha (TEF)', () => {
  it('aprovada grava NSU, autorização e bandeira sem PAN, com a taxa contratada calculada no servidor', async () => {
    const { service, backend, ctx, events } = setup();
    backend.memory.setFeeConfig(SCOPE, { credito_parcelado: { '*': 35_900 }, credito: { '*': 29_900 }, debito: { VISA: 13_900, '*': 15_000 } });
    const result = await service.start(ctx(), charge(10_050), key());
    expect(result.replayed).toBe(false);
    expect(result.transaction).toMatchObject({ status: 'aprovada', amountCents: 10_050, method: 'credito', installments: 2, pendingOperation: null, provider: 'simulador' });
    expect(result.transaction.nsu).toMatch(/^[0-9]{9}$/u);
    expect(result.transaction.authorizationCode).toMatch(/^[A-Z0-9]{6}$/u);
    expect(result.transaction.brand).toMatch(/^(VISA|MASTERCARD|ELO)$/u);
    expect(result.transaction.cardLast4).toMatch(/^[0-9]{4}$/u);
    // crédito parcelado: 10.050 × 35.900 ÷ 1.000.000 = 360,795 → 361 centavos (NBR 5891).
    expect([result.transaction.feePpm, result.transaction.feeCents]).toEqual([35_900, 361]);
    expect(events.map((event) => event.action)).toEqual(['pos.tef.iniciada', 'pos.tef.aprovada']);
    const everything = JSON.stringify({ result, events, raw: backend.memory.all() });
    expect(everything).not.toMatch(PAN_LIKE);
    // Nem a chave do cliente nem a impressão do pedido vão para a resposta ou para a trilha.
    expect(JSON.stringify({ result, events })).not.toMatch(/chave-k-|requestFingerprint|idempotencyKey/u);
  });

  it('a cobrança é gravada pendente ANTES de falar com a maquininha (nunca há cobrança sem registro)', async () => {
    const { service, backend, ctx } = setup();
    let seenAtProvider: string | undefined;
    const original = TefSimulatorAdapter.prototype.authorize;
    vi.spyOn(TefSimulatorAdapter.prototype, 'authorize').mockImplementation(async function (this: TefSimulatorAdapter, input) {
      seenAtProvider = backend.memory.all().find((row) => providerAuthorizationKey(row.id) === input.idempotencyKey)?.status;
      return original.call(this, input);
    });
    await service.start(ctx(), charge(2_000), key());
    expect(seenAtProvider).toBe('pendente');
  });

  it('negada mostra o motivo em português e libera o carrinho para nova cobrança', async () => {
    const { service, ctx } = setup();
    const cartRef = 'carrinho-negado-01';
    const declined = await service.start(ctx(), charge(5_001, { cartRef, method: 'debito', installments: 1 }), key());
    expect(declined.transaction).toMatchObject({ status: 'negada', declineReason: 'Cartão recusado pelo emissor: saldo insuficiente.', nsu: null, feeCents: null });
    const retry = await service.start(ctx(), charge(5_000, { cartRef, method: 'debito', installments: 1 }), key());
    expect(retry.transaction.status).toBe('aprovada');
  });

  it('queda depois de enviar fica incerta e não cobra de novo: mesma chave devolve a incerta sem reenviar; outra chave no carrinho → 409', async () => {
    const { service, ctx, events } = setup();
    const cartRef = 'carrinho-incerto-03';
    const firstKey = key();
    const before = simulator.approvedCount();
    const uncertain = await service.start(ctx(), charge(9_903, { cartRef }), firstKey);
    expect(uncertain.transaction).toMatchObject({ status: 'incerta', pendingOperation: 'autorizacao', nsu: null, uncertainSince: T0.toISOString() });
    expect(uncertain.transaction.nextCheckAt).toBe(new Date(T0.getTime() + 60_000).toISOString());
    expect(events.at(-1)?.action).toBe('pos.tef.incerta');
    const replay = await service.start(ctx(), charge(9_903, { cartRef }), firstKey);
    expect(replay).toMatchObject({ replayed: true, transaction: { id: uncertain.transaction.id, status: 'incerta' } });
    expect(authorizeRequests(providerAuthorizationKey(uncertain.transaction.id))).toBe(1);
    const blocked = await errorOf(service.start(ctx(), charge(9_903, { cartRef }), key()));
    expect([blocked.statusCode, blocked.code]).toEqual([409, 'POS_TEF_CART_HAS_OPEN_TRANSACTION']);
    expect(simulator.approvedCount() - before).toBe(1);
  });

  it('reconsulta resolve a incerta (aprovada na maquininha) e libera o carrinho', async () => {
    const { service, ctx } = setup();
    const cartRef = 'carrinho-reconsulta-03';
    const uncertain = await service.start(ctx(), charge(19_903, { cartRef }), key());
    expect(uncertain.transaction.status).toBe('incerta');
    const checked = await service.check(ctx(), uncertain.transaction.id);
    expect(checked).toMatchObject({ checked: true, transaction: { status: 'aprovada', pendingOperation: null, nextCheckAt: null, uncertainSince: null } });
    expect(checked.transaction.nsu).toMatch(/^[0-9]{9}$/u);
    // Consultar uma resolvida não fala com a maquininha.
    expect((await service.check(ctx(), uncertain.transaction.id)).checked).toBe(false);
  });

  it('tempo esgotado → incerta (prazo da maquininha); a consulta acha a aprovada antes de qualquer nova tentativa', async () => {
    const { service, ctx } = setup({ timeoutMs: 250 });
    const uncertain = await service.start(ctx(), charge(31_204, { cartRef: 'carrinho-lento-04' }), key());
    expect(uncertain.transaction.status).toBe('incerta');
    expect((await service.check(ctx(), uncertain.transaction.id)).transaction.status).toBe('aprovada');
  });

  it('aprovada na maquininha e o DZ23 cai antes de gravar → fica pendente; a consulta pela chave reconcilia (uma cobrança só, nada sem registro)', async () => {
    const { service, backend, ctx } = setup();
    const idempotencyKey = key();
    const input = charge(45_000, { cartRef: 'carrinho-queda-banco' });
    const before = simulator.approvedCount();
    backend.failTransaction(Object.assign(new Error('conexão com o banco caiu'), { code: '57P01' }), 1);
    await expect(service.start(ctx(), input, idempotencyKey)).rejects.toThrow('conexão com o banco caiu');
    const [row] = backend.memory.all();
    expect(row).toMatchObject({ status: 'pendente', providerRef: null, nsu: null });
    expect(simulator.approvedCount() - before).toBe(1);
    // O operador reenvia (mesma chave): devolve a pendente SEM cobrar de novo.
    const replay = await service.start(ctx(), input, idempotencyKey);
    expect(replay).toMatchObject({ replayed: true, transaction: { id: row!.id, status: 'pendente' } });
    expect(authorizeRequests(providerAuthorizationKey(row!.id))).toBe(1);
    // A consulta pergunta à maquininha PELA CHAVE e grava a aprovada.
    const reconciled = await service.check(ctx(), row!.id);
    expect(reconciled.transaction).toMatchObject({ status: 'aprovada', amountCents: 45_000 });
    expect(simulator.approvedCount() - before).toBe(1);
  });

  it('nunca chegou à maquininha (o DZ23 caiu entre gravar e enviar): passada a janela, a consulta conclui "nada foi cobrado"', async () => {
    const { service, backend, ctx } = setup();
    vi.spyOn(TefSimulatorAdapter.prototype, 'authorize').mockRejectedValueOnce(new Error('processo morreu antes de enviar'));
    // Erro inesperado do adaptador é tratado como incerto (falha fechada): nunca como "nada foi cobrado".
    const uncertain = await service.start(ctx(), charge(1_000, { cartRef: 'carrinho-nao-enviado' }), key());
    expect(uncertain.transaction.status).toBe('incerta');
    // Dentro da janela, a maquininha não conhecer a chave não decide nada.
    expect((await service.check(ctx(), uncertain.transaction.id)).transaction.status).toBe('incerta');
    advance(2 * 60_000);
    const resolved = await service.check(ctx(), uncertain.transaction.id);
    expect(resolved.transaction).toMatchObject({ status: 'negada', declineReason: 'A cobrança não chegou à maquininha; nada foi cobrado. Faça uma nova cobrança.' });
    expect(backend.memory.raw(uncertain.transaction.id)?.providerRef).toBeNull();
  });

  it('mesma chave de autorização devolve a mesma transação; mesma chave com valor diferente → 409 POS_TEF_IDEMPOTENCY_CONFLICT', async () => {
    const { service, ctx } = setup();
    const idempotencyKey = key();
    const input = charge(7_500, { cartRef: 'carrinho-idem' });
    const first = await service.start(ctx(), input, idempotencyKey);
    const again = await service.start(ctx(), input, idempotencyKey);
    expect(again).toEqual({ replayed: true, transaction: first.transaction });
    expect(authorizeRequests(providerAuthorizationKey(first.transaction.id))).toBe(1);
    const conflict = await errorOf(service.start(ctx(), { ...input, amountCents: 7_501 }, idempotencyKey));
    expect([conflict.statusCode, conflict.code]).toEqual([409, 'POS_TEF_IDEMPOTENCY_CONFLICT']);
  });

  it('pendente na maquininha (cliente com o cartão): a consulta resolve na 2ª leitura', async () => {
    const { service, ctx } = setup();
    const pending = await service.start(ctx(), charge(12_302, { cartRef: 'carrinho-pendente' }), key());
    expect(pending.transaction).toMatchObject({ status: 'pendente', pendingOperation: 'autorizacao' });
    // 1ª consulta: a maquininha ainda espera (reagenda); 2ª: aprovada.
    expect((await service.check(ctx(), pending.transaction.id)).transaction).toMatchObject({ status: 'pendente', checkAttempts: 1 });
    expect((await service.check(ctx(), pending.transaction.id)).transaction.status).toBe('aprovada');
  });

  it('desfazimento idempotente: a mesma chave não estorna duas vezes; outra chave numa já desfeita devolve a desfeita', async () => {
    const { service, ctx, events } = setup();
    const approved = await service.start(ctx(), charge(6_000, { cartRef: 'carrinho-desfaz' }), key());
    const before = simulator.cancellationCount();
    const cancelKey = key('cancel');
    const cancelled = await service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: cancelKey });
    expect(cancelled).toMatchObject({ replayed: false, transaction: { status: 'cancelada', pendingOperation: null } });
    expect((await service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: cancelKey })).replayed).toBe(true);
    expect((await service.cancel(ctx(), approved.transaction.id, { reason: 'Outra tentativa de desfazer', idempotencyKey: key('cancel') })))
      .toMatchObject({ replayed: true, transaction: { status: 'cancelada' } });
    expect(simulator.cancellationCount() - before).toBe(1);
    expect(events.filter((event) => event.action === 'pos.tef.cancelada')).toHaveLength(1);
  });

  it('desfazer: recusado pela maquininha (final 05) → 422 e a cobrança continua aprovada; incerta → 409 (consulte antes)', async () => {
    const { service, ctx } = setup();
    const approved = await service.start(ctx(), charge(8_805, { cartRef: 'carrinho-recusa-desfazer' }), key());
    const refused = await errorOf(service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: key('cancel') }));
    expect([refused.statusCode, refused.code]).toEqual([422, 'POS_TEF_CANCEL_REFUSED']);
    expect((await service.get(SCOPE, approved.transaction.id, null))).toMatchObject({ status: 'aprovada', pendingOperation: null });
    const uncertain = await service.start(ctx(), charge(9_903, { cartRef: 'carrinho-incerto-desfazer' }), key());
    const blocked = await errorOf(service.cancel(ctx(), uncertain.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: key('cancel') }));
    expect([blocked.statusCode, blocked.code]).toEqual([409, 'POS_TEF_UNCERTAIN']);
  });

  it('cobrança de venda gravada não se desfaz por aqui (409 POS_TEF_LINKED_TO_SALE); D3 trava e liga só a aprovada correspondente', async () => {
    const { service, backend, ctx } = setup();
    const approved = await service.start(ctx(), charge(15_000, { cartRef: 'carrinho-venda', method: 'credito', installments: 3 }), key());
    const repository = backend.repository;
    const mismatch = await errorOf(lockApprovedTefForSale(repository, undefined, SCOPE, { transactionId: approved.transaction.id, shiftId: SHIFT, method: 'credito', installments: 3, amountCents: 14_999 }));
    expect(mismatch).toBeInstanceOf(TefSaleLinkError);
    expect([mismatch.statusCode, mismatch.code]).toEqual([422, 'POS_TEF_TRANSACTION_REQUIRED']);
    const locked = await lockApprovedTefForSale(repository, undefined, SCOPE, { transactionId: approved.transaction.id, shiftId: SHIFT, method: 'credito', installments: 3, amountCents: 15_000 });
    await linkTefToSale(repository, undefined, SCOPE, locked, SALE, OPERATOR);
    await expect(lockApprovedTefForSale(repository, undefined, SCOPE, { transactionId: approved.transaction.id, shiftId: SHIFT, method: 'credito', installments: 3, amountCents: 15_000 }))
      .rejects.toBeInstanceOf(TefSaleLinkError);
    const linked = await errorOf(service.cancel(ctx(), approved.transaction.id, { reason: 'Tentativa por fora da venda', idempotencyKey: key('cancel') }));
    expect([linked.statusCode, linked.code]).toEqual([409, 'POS_TEF_LINKED_TO_SALE']);
    const summary = await service.shiftSummary(undefined, SCOPE, SHIFT);
    expect(summary.approved.credito).toMatchObject({ count: 1, amountCents: 15_000 });
    expect(summary.approvedWithoutSale).toBe(0);
  });

  it('correção O8 (P-D7-b): resumo do turno para a tela — o dono do turno vê; turno alheio ("só os seus"), de outra empresa ou inexistente → 404 igual', async () => {
    const { service, backend, ctx } = setup();
    backend.memory.setFeeConfig(SCOPE, { credito: { '*': 20_000 } });
    await service.start(ctx(), charge(10_000, { cartRef: 'carrinho-resumo-1', method: 'credito', installments: 1 }), key());
    await service.start(ctx(), charge(2_550, { cartRef: 'carrinho-resumo-2', method: 'debito', installments: 1 }), key());
    const summary = await service.shiftSummaryFor(SCOPE, SHIFT, OPERATOR);
    expect(summary.approved.credito).toEqual({ count: 1, amountCents: 10_000, feeCents: 200 });
    expect(summary.approved.debito).toMatchObject({ count: 1, amountCents: 2_550 });
    expect(summary).toMatchObject({ open: { pendente: 0, incerta: 0, desfazendo: 0 }, approvedWithoutSale: 2 });
    expect(await service.shiftSummaryFor(SCOPE, SHIFT, null)).toEqual(summary);
    const foreign = await errorOf(service.shiftSummaryFor(SCOPE, SHIFT_OF_OTHER, OPERATOR));
    const otherCompany = await errorOf(service.shiftSummaryFor(SCOPE, FOREIGN_SHIFT, null));
    const unknown = await errorOf(service.shiftSummaryFor(SCOPE, UNKNOWN, null));
    for (const error of [foreign, otherCompany, unknown]) expect([error.statusCode, error.code, error.message]).toEqual([404, 'POS_TEF_SHIFT_NOT_FOUND', unknown.message]);
  });

  it('confirmação depois da venda: idempotente, grava confirmedAt uma vez', async () => {
    const { service, ctx, events } = setup();
    const approved = await service.start(ctx(), charge(2_500, { cartRef: 'carrinho-confirma' }), key());
    const audit = ctx().audit;
    const confirmed = await service.confirm(SCOPE, approved.transaction.id, OPERATOR, audit);
    expect(confirmed.confirmedAt).toBe(T0.toISOString());
    expect((await service.confirm(SCOPE, approved.transaction.id, OPERATOR, audit)).confirmedAt).toBe(T0.toISOString());
    expect(events.filter((event) => event.action === 'pos.tef.confirmada')).toHaveLength(1);
  });

  it('sem provedor ligado → 409 POS_TEF_NOT_CONNECTED ("Configure a maquininha"), nada gravado', async () => {
    const { service, backend, ctx } = setup({ provider: null });
    const error = await errorOf(service.start(ctx(), charge(1_000), key()));
    expect([error.statusCode, error.code]).toEqual([409, 'POS_TEF_NOT_CONNECTED']);
    expect(error.message).toMatch(/^Configure a maquininha/u);
    expect(error.message).toContain('aguardando credencial');
    expect(backend.memory.all()).toEqual([]);
    expect(service.connection()).toMatchObject({ provider: 'nenhum', connected: false });
  });

  it('turno fechado → 409 POS_SHIFT_CLOSED; em fechamento → 409 POS_SHIFT_CLOSING; turno de outro terminal → 422; nada fica gravado', async () => {
    const { service, backend, ctx } = setup();
    const closed = await errorOf(service.start(ctx(), charge(1_000, { shiftId: SHIFT_CLOSED }), key()));
    expect([closed.statusCode, closed.code]).toEqual([409, 'POS_SHIFT_CLOSED']);
    const closing = await errorOf(service.start(ctx(), charge(1_000, { shiftId: SHIFT_CLOSING }), key()));
    expect([closing.statusCode, closing.code]).toEqual([409, 'POS_SHIFT_CLOSING']);
    const mismatch = await errorOf(service.start(ctx(), charge(1_000, { terminalId: TERMINAL_2 }), key()));
    expect([mismatch.statusCode, mismatch.code]).toEqual([422, 'POS_TEF_TERMINAL_MISMATCH']);
    // A transação inteira é desfeita (a linha reivindicada some junto); no banco, o mesmo na integração.
    expect(backend.memory.all().filter((row) => row.shiftId === SHIFT_CLOSED || row.shiftId === SHIFT_CLOSING)).toEqual([]);
  });

  it('isolamento: turno e cobrança de outra empresa → 404 igual ao inexistente', async () => {
    const { service, ctx } = setup();
    const foreignShift = await errorOf(service.start(ctx(), charge(1_000, { shiftId: FOREIGN_SHIFT, terminalId: FOREIGN_TERMINAL }), key()));
    expect([foreignShift.statusCode, foreignShift.code]).toEqual([404, 'POS_TEF_SHIFT_NOT_FOUND']);
    const foreign = await service.start(ctx({ scope: OTHER }), charge(1_000, { shiftId: FOREIGN_SHIFT, terminalId: FOREIGN_TERMINAL }), key());
    const asOther = await errorOf(service.get(SCOPE, foreign.transaction.id, null));
    const unknown = await errorOf(service.get(SCOPE, UNKNOWN, null));
    expect([asOther.statusCode, asOther.code]).toEqual([404, 'POS_TEF_TRANSACTION_NOT_FOUND']);
    expect(asOther.message).toBe(unknown.message);
    expect(await service.list(SCOPE, { ownerId: null })).toEqual([]);
  });

  it('"só os seus" pelo dono do turno: turno alheio → 404, como inexistente; a lista vem só com os próprios', async () => {
    const { service, ctx } = setup();
    const own = await service.start(ctx({ ownOnly: true }), charge(1_000, { cartRef: 'carrinho-proprio' }), key());
    const denied = await errorOf(service.start(ctx({ ownOnly: true }), charge(1_000, { shiftId: SHIFT_OF_OTHER, terminalId: TERMINAL_2 }), key()));
    expect([denied.statusCode, denied.code]).toEqual([404, expect.stringMatching(/_NOT_FOUND$/u)]);
    const others = await service.start(ctx({ actorId: 'operador-2' }), charge(1_000, { shiftId: SHIFT_OF_OTHER, terminalId: TERMINAL_2, cartRef: 'carrinho-alheio' }), key());
    expect((await errorOf(service.get(SCOPE, others.transaction.id, OPERATOR))).code).toMatch(/_NOT_FOUND$/u);
    expect((await errorOf(service.check(ctx({ ownOnly: true }), others.transaction.id))).code).toMatch(/_NOT_FOUND$/u);
    expect((await service.list(SCOPE, { ownerId: OPERATOR })).map((item) => item.id)).toEqual([own.transaction.id]);
    expect((await service.list(SCOPE, { ownerId: null })).map((item) => item.id).sort()).toEqual([own.transaction.id, others.transaction.id].sort());
  });

  it('lista em ordem estável: duas cobranças no mesmo instante voltam sempre na mesma ordem (desempate por id)', async () => {
    const { service, ctx } = setup();
    const a = await service.start(ctx(), charge(1_000, { cartRef: 'carrinho-ordem-a' }), key());
    const b = await service.start(ctx(), charge(1_100, { cartRef: 'carrinho-ordem-b' }), key());
    const expected = [a.transaction.id, b.transaction.id].sort().reverse();
    for (let round = 0; round < 3; round += 1) expect((await service.list(SCOPE, { ownerId: null })).map((item) => item.id)).toEqual(expected);
  });

  it('validação: débito parcelado, valor fracionado, carrinho com número longo e chave curta → 422, sem falar com a maquininha', async () => {
    const { service, ctx } = setup();
    const before = simulator.requests.length;
    for (const input of [charge(1_000, { method: 'debito', installments: 2 }), charge(10.5), charge(0), charge(1_000, { cartRef: 'cartao-4111111111111111' })]) {
      expect((await errorOf(service.start(ctx(), input, key()))).code).toBe('POS_TEF_INVALID');
    }
    expect((await errorOf(service.start(ctx(), charge(1_000), 'curta'))).code).toBe('POS_TEF_INVALID');
    expect((await errorOf(service.cancel(ctx(), UNKNOWN, { reason: 'cartão 4111111111111111 do cliente', idempotencyKey: key() }))).code).toBe('POS_TEF_INVALID');
    expect(simulator.requests.length).toBe(before);
  });

  it('taxa por bandeira em ppm: busca forma → bandeira → *, parcelado cai no crédito, sem configuração → sem taxa', () => {
    const config = { debito: { VISA: 13_900, '*': 15_000 }, credito: { MASTERCARD: 28_000, '*': 29_900 } };
    expect(cardFee(config, { method: 'debito', installments: 1, brand: 'visa', amountCents: 10_000 })).toEqual({ ppm: 13_900, cents: 139 });
    expect(cardFee(config, { method: 'debito', installments: 1, brand: 'ELO', amountCents: 10_000 })).toEqual({ ppm: 15_000, cents: 150 });
    expect(cardFee(config, { method: 'credito', installments: 6, brand: 'MASTERCARD', amountCents: 333 })).toEqual({ ppm: 28_000, cents: 9 });
    expect(cardFee(null, { method: 'credito', installments: 1, brand: 'VISA', amountCents: 1_000 })).toBeNull();
    expect(cardFee({ debito: { '*': 2_000_000 } }, { method: 'debito', installments: 1, brand: null, amountCents: 1_000 })).toBeNull();
    // Meio centavo exato vai para o par (NBR 5891): 2.500 × 1.000 ÷ 10⁶ = 2,5 → 2; 3.500 → 3,5 → 4.
    expect([cardFeeCents(2_500, 1_000), cardFeeCents(3_500, 1_000)]).toEqual([2, 4]);
  });

  it('mensagens em português, com a próxima ação', () => {
    for (const code of TEF_ERROR_CODES) {
      const message = new TefError(code).message;
      expect(message, code).not.toMatch(ENGLISH);
      expect(message.length, code).toBeGreaterThan(30);
    }
    expect(new TefSaleLinkError().message).not.toMatch(ENGLISH);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas no app de teste (o app.ts registra o plugin desde a junção da onda 2; o teste passa as dependências pela opção `posTef`)
 * ---------------------------------------------------------------------------------------------- */

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function buildFixture(options: { access?: EffectiveAccess; provider?: 'simulador' | null } = {}) {
  const backend = inMemoryTefBackend({ now: () => clock });
  seed(backend);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    posTef: {
      backend, audit, requireModule: async () => undefined, now: () => clock,
      provider: options.provider === null ? null : new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 1_500 }),
    },
  });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.access) return options.access;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const OWNER_ACCESS: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

describe('F5-D4: rotas da maquininha (TEF)', () => {
  it('toda rota do plugin tem decisão no fragmento f5-pdv-tef e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(posTefRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/pos/v2/tef'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    // Correção O8 (P-D7-b): + GET /api/pos/v2/tef/shifts/:shiftId/summary.
    expect(declared).toHaveLength(7);
  });

  it('perfil sem caixa recebe 403 antes de ler o corpo (corpo inválido → 403, não 400) e nada chega à maquininha', async () => {
    const empty = await buildFixture({ access: EMPTY_ACCESS });
    const before = simulator.requests.length;
    const problems: string[] = [];
    for (const route of Object.keys(posTefRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path.replace(':id', UNKNOWN), method === 'GET' ? undefined : { numeroDoCartao: '4111111111111111' });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
    expect(simulator.requests.length).toBe(before);
    expect(empty.events).toEqual([]);
  });

  it('dono cobra (201), repete a chave (200, replayed), consulta e lista; campo de cartão no corpo → 400; outra empresa → 404', async () => {
    const { send, backend, events } = await buildFixture({ access: OWNER_ACCESS });
    const idempotencyKey = key();
    const body = { idempotencyKey, terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-rota-1', method: 'credito', installments: 2, amountCents: 4_990 };
    const created = await send('dono-1', 'POST', '/api/pos/v2/tef/transactions', body);
    expect(created.statusCode).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, transaction: { status: 'aprovada', amountCents: 4_990 } });
    const replay = await send('dono-1', 'POST', '/api/pos/v2/tef/transactions', body);
    expect([replay.statusCode, data(replay).replayed, data(replay).transaction.id]).toEqual([200, true, data(created).transaction.id]);
    expect((await send('dono-1', 'POST', '/api/pos/v2/tef/transactions', { ...body, idempotencyKey: key(), cardNumber: '4111111111111111' })).statusCode).toBe(400);
    const id = data(created).transaction.id as string;
    expect(data(await send('dono-1', 'GET', `/api/pos/v2/tef/transactions/${id}`)).transaction.id).toBe(id);
    expect(data(await send('dono-1', 'POST', `/api/pos/v2/tef/transactions/${id}/check`, {}))).toMatchObject({ checked: false, transaction: { status: 'aprovada' } });
    expect(data(await send('dono-1', 'GET', `/api/pos/v2/tef/transactions?shiftId=${SHIFT}`)).items.map((item: { id: string }) => item.id)).toEqual([id]);
    const cancelled = await send('dono-1', 'POST', `/api/pos/v2/tef/transactions/${id}/cancel`, { idempotencyKey: key('c'), reason: 'Cliente desistiu da compra' });
    expect([cancelled.statusCode, data(cancelled).transaction.status]).toEqual([200, 'cancelada']);
    expect(events.map((event) => event.action)).toEqual(['pos.tef.iniciada', 'pos.tef.aprovada', 'pos.tef.cancelamento_solicitado', 'pos.tef.cancelada']);

    const foreign = await new TefService({ backend, provider: new TefSimulatorAdapter({ baseUrl: simulator.url }), now: () => clock })
      .start({ scope: OTHER, actorId: OPERATOR, ownOnly: false, audit: async () => undefined }, charge(1_000, { shiftId: FOREIGN_SHIFT, terminalId: FOREIGN_TERMINAL }), key());
    const notFound = await send('dono-1', 'GET', `/api/pos/v2/tef/transactions/${foreign.transaction.id}`);
    const unknown = await send('dono-1', 'GET', `/api/pos/v2/tef/transactions/${UNKNOWN}`);
    expect([notFound.statusCode, errorCode(notFound.body)]).toEqual([404, 'POS_TEF_TRANSACTION_NOT_FOUND']);
    expect(JSON.parse(notFound.body).error.message).toBe(JSON.parse(unknown.body).error.message);
  });

  it('sem provedor: a tela vê "pronto, aguardando credencial" e cobrar → 409 POS_TEF_NOT_CONNECTED', async () => {
    const { send } = await buildFixture({ access: OWNER_ACCESS, provider: null });
    const connection = await send('dono-1', 'GET', '/api/pos/v2/tef/connection');
    expect(data(connection).connection).toMatchObject({ provider: 'nenhum', connected: false });
    expect(data(connection).connection.message).toMatch(/aguardando credencial/u);
    const refused = await send('dono-1', 'POST', '/api/pos/v2/tef/transactions', {
      idempotencyKey: key(), terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-sem-tef', method: 'debito', amountCents: 1_000,
    });
    expect([refused.statusCode, errorCode(refused.body)]).toEqual([409, 'POS_TEF_NOT_CONNECTED']);
  });

  it('operador "só os seus" cobra no próprio turno; no turno alheio → 404, como inexistente', async () => {
    const own: EffectiveAccess = {
      profileId: 'test:caixa', profileName: 'Caixa só os seus', isOwner: false,
      grants: [{ resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
    const { send } = await buildFixture({ access: own });
    const mine = await send(OPERATOR, 'POST', '/api/pos/v2/tef/transactions', {
      idempotencyKey: key(), terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-op-1', method: 'debito', amountCents: 2_000,
    });
    expect(mine.statusCode).toBe(201);
    const theirs = await send(OPERATOR, 'POST', '/api/pos/v2/tef/transactions', {
      idempotencyKey: key(), terminalId: TERMINAL_2, shiftId: SHIFT_OF_OTHER, cartRef: 'carrinho-op-2', method: 'debito', amountCents: 2_000,
    });
    expect([theirs.statusCode, errorCode(theirs.body)]).toEqual([404, expect.stringMatching(/_NOT_FOUND$/u)]);
  });
});
