import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cardReconciliationRouteAccess } from '../api/src/access-control/route-inventory/f5-conciliacao-cartoes.js';
import {
  CARD_RECON_ERROR_CODES,
  CardReconError,
  CardReconciliationService,
  inMemoryCardReconBackend,
} from '../api/src/card-reconciliation/index.js';
import { ledgerCardFinance } from '../api/src/card-reconciliation/card-finance.js';
import { runReadOnly } from '../api/src/database/read-only.js';
import { registerCardReconciliationRoutes } from '../api/src/plugins/card-reconciliation.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { CardReconActorContext, InMemoryCardReconBackend } from '../api/src/card-reconciliation/index.js';
import type { CardReconciliationPluginDependencies } from '../api/src/plugins/card-reconciliation.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-D5: serviço da conciliação de cartões em memória (mesmas regras do banco: chave e conteúdo únicos, um casamento ativo por
 * linha e por parcela, unidade pela venda) e as rotas no app de teste. O que depende do Postgres (RLS, gatilhos, corrida de
 * duas conexões, financeiro de verdade, up → down → up) está em f5-conciliacao-cartoes.integration.test.ts. Dados SINTÉTICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNIT = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const OTHER_UNIT = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const BANK = 'b0000000-0000-4000-8000-0000000000b1';
const CARD_ACCOUNT = 'c0000000-0000-4000-8000-000000000001';
const SALE = (n: number) => `5a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const ENGLISH = /\b(the|is|was|not|already|required|invalid)\b/iu;
const FEES = { debito: { VISA: 13_900, '*': 15_000 }, credito: { '*': 29_900 }, credito_parcelado: { '*': 34_900 } };
const NOW = new Date('2026-12-16T12:00:00.000Z');
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/adquirente/${name}`, import.meta.url)));
let keySeq = 0;
const key = (label = 'k') => `chave-${label}-${String(++keySeq).padStart(6, '0')}-sintetica`;

/** As vendas do PDV que os arquivos sintéticos descrevem (dia 10/12/2026, meio-dia em Brasília). */
function seed(backend: InMemoryCardReconBackend): void {
  const memory = backend.memory;
  memory.seedUnits(SCOPE, [UNIT, OTHER_UNIT]);
  memory.seedFeeConfig(SCOPE, FEES);
  const at = '2026-12-10T15:00:00.000Z';
  const pay = (n: number, overrides: Record<string, unknown>) => memory.seedPayment(SCOPE, {
    saleId: SALE(n), paymentIndex: 0, businessUnitId: null, createdAt: at, status: 'concluida', method: 'debito', installments: 1, amountCents: 0, legacy: false, ...overrides,
  });
  const tef = (n: number, method: 'debito' | 'credito', amountCents: number, nsu: string, authorizationCode: string, brand: string) =>
    memory.seedCardTransaction(SCOPE, { id: `7ef00000-0000-4000-8000-${String(n).padStart(12, '0')}`, saleId: SALE(n), method, amountCents, nsu, authorizationCode, brand });
  pay(1, { amountCents: 10_000, businessUnitId: UNIT });
  tef(1, 'debito', 10_000, '000111', 'A11111', 'VISA');
  pay(2, { method: 'credito', installments: 3, amountCents: 10_001 });
  tef(2, 'credito', 10_001, '000222', 'B22222', 'MASTERCARD');
  // Rota antiga: o PDV gravou 52,60 e a maquininha cobrou 52,61 (o ajuste de 1 centavo, ADR-0008 §9).
  pay(3, { method: 'credito', amountCents: 5_260, legacy: true });
  // Venda em cartão sem linha do adquirente (pendência depois do prazo).
  pay(4, { amountCents: 4_500, createdAt: '2026-12-01T15:00:00.000Z' });
  pay(5, { amountCents: 20_000 });
  tef(5, 'debito', 20_000, '000444', 'D44444', 'VISA');
  pay(6, { amountCents: 3_000 });
  tef(6, 'debito', 3_000, '000555', 'E55555', 'VISA');
}

function setup(options: { units?: string[] } = {}) {
  const backend = inMemoryCardReconBackend({ now: () => NOW, cardAccountId: CARD_ACCOUNT, accounts: [BANK] });
  seed(backend);
  const events: AuditEvent[] = [];
  const service = new CardReconciliationService(backend, { now: () => NOW });
  const ctx = (overrides: Partial<CardReconActorContext> = {}): CardReconActorContext => ({
    scope: { ...SCOPE, businessUnitIds: options.units ?? [UNIT, OTHER_UNIT] }, actorId: 'financeiro-1', bankAccountIds: 'all',
    audit: async (event) => { events.push(event); }, ...overrides,
  });
  return { backend, service, ctx, events };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return 'NO_ERROR';
}

describe('F5-D5: importar o arquivo do adquirente', () => {
  it('importa o arquivo sintético em centavos e casa: NSU/autorização, parcelado, 1 centavo da rota antiga e sem par', async () => {
    const { service, ctx, backend, events } = setup();
    const result = await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    expect(result.replayed).toBe(false);
    expect(result.summary).toEqual({ lines: 6, conciliado: 5, divergente: 0, semPar: 1, aguardando: 0, confirmados: 0 });
    const rows = backend.memory.rows(SCOPE);
    expect(rows.lines.map((line) => [line.nsu, line.installmentNumber, line.grossCents, line.netCents])).toEqual([
      ['000111', 1, 10_000, 9_861], ['000222', 1, 3_335, 3_219], ['000222', 2, 3_333, 3_217], ['000222', 3, 3_333, 3_217], ['000333', 1, 5_261, 5_104], ['000999', 1, 7_700, 7_593],
    ]);
    const byNsu = (nsu: string, n = 1) => rows.matches.find((match) => rows.lines.find((line) => line.id === match.lineId)?.nsu === nsu && match.installmentNumber === n)!;
    expect(byNsu('000111')).toMatchObject({ rule: 'nsu_autorizacao', state: 'conciliado', saleId: SALE(1), businessUnitId: UNIT, cardTransactionId: '7ef00000-0000-4000-8000-000000000001' });
    expect([1, 2, 3].map((n) => byNsu('000222', n).expectedGrossCents)).toEqual([3_335, 3_333, 3_333]);
    expect(byNsu('000333')).toMatchObject({ rule: 'valor_data', state: 'conciliado', legacyRounding: true, reasons: ['arredondamento_rota_antiga'], differenceCents: 1 });
    expect(byNsu('000999')).toMatchObject({ rule: 'sem_par', state: 'sem_par', saleId: null, reasons: ['nenhuma_venda'] });
    expect(events.map((event) => event.action)).toEqual(['card_reconciliation.file.imported', 'card_reconciliation.matched']);
    expect(JSON.stringify(events)).not.toMatch(/[0-9]{13,}/u);
  });

  it('o mesmo arquivo duas vezes = uma importação: mesma chave → replayed; outra chave → 409; mesma chave com outro arquivo → 409', async () => {
    const { service, ctx, backend } = setup();
    const idempotencyKey = key();
    const input = { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') };
    const first = await service.importFile(ctx(), input, idempotencyKey);
    const replay = await service.importFile(ctx(), input, idempotencyKey);
    expect([replay.replayed, replay.file.id, replay.summary]).toEqual([true, first.file.id, first.summary]);
    const again = await service.importFile(ctx(), input, key()).catch((error: CardReconError) => error);
    expect([(again as CardReconError).code, (again as CardReconError).statusCode, (again as CardReconError).details]).toEqual(['CARD_FILE_ALREADY_IMPORTED', 409, { fileId: first.file.id }]);
    expect(await codeOf(service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv') }, idempotencyKey)))
      .toBe('CARD_RECONCILIATION_IDEMPOTENCY_CONFLICT');
    // Em corrida (as duas ao mesmo tempo, chaves diferentes): uma entra, a outra 409.
    const race = await Promise.allSettled([
      service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv') }, key()),
      service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv') }, key()),
    ]);
    expect(race.map((item) => (item.status === 'fulfilled' ? 'ok' : (item.reason as CardReconError).code)).sort()).toEqual(['CARD_FILE_ALREADY_IMPORTED', 'ok']);
    const rows = backend.memory.rows(SCOPE);
    expect([rows.files.length, rows.lines.length]).toEqual([2, 9]);
  });

  it('arquivo com algo que parece número de cartão em qualquer campo → 422 e NADA gravado (nem arquivo, nem linha, nem trilha)', async () => {
    const { service, ctx, backend, events } = setup();
    const text = readFileSync(new URL('./fixtures/adquirente/vendas-dia.SINTETICO.csv', import.meta.url), 'utf8').replace('EC-SINTETICO-01;2026-12-10;000999', 'EC-SINTETICO-01;2026-12-10;4111111111111111');
    const error = await service.importFile(ctx(), { fileName: 'vendas.csv', bytes: new TextEncoder().encode(text) }, key()).catch((caught: CardReconError) => caught);
    expect([(error as CardReconError).code, (error as CardReconError).statusCode]).toEqual(['CARD_FILE_CONTAINS_CARD_NUMBER', 422]);
    expect(JSON.stringify({ message: (error as CardReconError).message, details: (error as CardReconError).details })).not.toContain('4111');
    expect(backend.memory.rows(SCOPE)).toEqual({ files: [], lines: [], matches: [] });
    expect(events).toEqual([]);
  });

  it('linha repetida em outro arquivo (extrato que se sobrepõe) é ignorada e contada; conta de depósito fora do escopo → 404', async () => {
    const { service, ctx } = setup();
    await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    const text = readFileSync(new URL('./fixtures/adquirente/vendas-dia.SINTETICO.csv', import.meta.url), 'utf8');
    const overlapping = `${text}venda;12ABC345SINT20;EC-SINTETICO-01;2026-12-10;000888;Y88888;VISA;debito;1;1;10.00;0.14;0.00;9.86;2026-12-11;;\n`;
    const second = await service.importFile(ctx(), { fileName: 'sobreposto.SINTETICO.csv', bytes: new TextEncoder().encode(overlapping) }, key());
    expect([second.duplicateLines, second.summary.lines]).toEqual([6, 1]);
    expect(await codeOf(service.importFile(ctx({ bankAccountIds: [CARD_ACCOUNT] }), { fileName: 'x.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: BANK }, key())))
      .toBe('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');
    expect(await codeOf(service.importFile(ctx(), { fileName: 'x.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: UNKNOWN }, key())))
      .toBe('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');
  });
});

describe('F5-D5: confirmar no financeiro, desfazer e pendências', () => {
  async function liquidation() {
    const fixtureState = setup();
    const { service, ctx, backend } = fixtureState;
    await service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: BANK }, key());
    const rows = backend.memory.rows(SCOPE);
    const id = (nsu: string) => rows.matches.find((match) => rows.lines.find((line) => line.id === match.lineId)?.nsu === nsu)!.id;
    return { ...fixtureState, id };
  }

  it('confirmar baixa o recebível UMA vez: taxa (MDR + antecipação, + o centavo da rota antiga) e líquido para a conta do depósito', async () => {
    const { service, ctx, backend, id, events } = await liquidation();
    const ids = [id('000111'), id('000222'), id('000333')];
    const preview = await service.confirmPreview(ctx(), ids);
    const byId = new Map(preview.items.map((item) => [item.matchId, item]));
    expect(byId.get(id('000111'))).toMatchObject({ recordedCents: 10_000, netCents: 9_861, expenseCents: 139, cardAccountId: CARD_ACCOUNT, bankAccountId: BANK, paidOn: '2026-12-11' });
    expect(byId.get(id('000222'))).toMatchObject({ recordedCents: 3_335, mdrFeeCents: 116, advanceFeeCents: 50, netCents: 3_169, expenseCents: 166 });
    // Rota antiga: o PDV registrou 52,60; o adquirente cobrou 52,61 e pagou 51,04 → despesa 156 (= MDR 157 − o centavo): a conta de cartões zera.
    expect(byId.get(id('000333'))).toMatchObject({ recordedCents: 5_260, grossCents: 5_261, netCents: 5_104, expenseCents: 156 });
    expect(preview.totals).toEqual({ netCents: 9_861 + 3_169 + 5_104, expenseCents: 139 + 166 + 156 });
    const done = await service.confirm(ctx(), { matchIds: ids, previewHash: preview.previewHash });
    expect(done.replayed).toBe(false);
    expect(done.items.every((item) => item.confirmedAt !== null && item.confirmedBy === 'financeiro-1')).toBe(true);
    expect([...backend.money.applied.values()].map((effect) => [effect.expenseCents, effect.netCents, effect.cardAccountId, effect.bankAccountId]).sort())
      .toEqual([[139, 9_861, CARD_ACCOUNT, BANK], [156, 5_104, CARD_ACCOUNT, BANK], [166, 3_169, CARD_ACCOUNT, BANK]].sort());
    // De novo (clique duplo): devolve o mesmo, nada novo no financeiro.
    const again = await service.confirm(ctx(), { matchIds: ids, previewHash: preview.previewHash });
    expect([again.replayed, backend.money.applied.size]).toEqual([true, 3]);
    expect(events.filter((event) => event.action === 'card_reconciliation.confirmed')).toHaveLength(3);
  });

  it('prévia velha → 409; venda capturada, sem par e chargeback não dão baixa; divergente só com "aceitar a divergência"', async () => {
    const { service, ctx, id, backend } = await liquidation();
    const preview = await service.confirmPreview(ctx(), [id('000111')]);
    expect(await codeOf(service.confirm(ctx(), { matchIds: [id('000111')], previewHash: 'f'.repeat(64) }))).toBe('CARD_RECONCILIATION_PREVIEW_STALE');
    expect(backend.money.applied.size).toBe(0);
    expect((await service.confirm(ctx(), { matchIds: [id('000111')], previewHash: preview.previewHash })).replayed).toBe(false);

    await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    await service.importFile(ctx(), { fileName: 'arquivo-com-divergencia.SINTETICO.csv', bytes: fixture('arquivo-com-divergencia.SINTETICO.csv') }, key());
    const rows = backend.memory.rows(SCOPE);
    const match = (nsu: string, kind: string) => rows.matches.find((row) => row.kind === kind && rows.lines.find((line) => line.id === row.lineId)?.nsu === nsu)!;
    expect(match('000444', 'liquidacao')).toMatchObject({ state: 'divergente', reasons: ['taxa_acima_contratada'], contractedFeeCents: 278, feeDifferenceCents: 222 });
    expect(match('000555', 'cancelamento')).toMatchObject({ state: 'divergente', reasons: ['cancelado_no_adquirente'] });
    expect(match('000111', 'chargeback')).toMatchObject({ state: 'divergente', reasons: ['chargeback'] });
    for (const [nsu, kind] of [['000111', 'venda'], ['000999', 'venda'], ['000111', 'chargeback'], ['000555', 'cancelamento']] as const) {
      expect(await codeOf(service.confirmPreview(ctx(), [match(nsu, kind).id])), `${nsu} ${kind}`).toBe('CARD_RECONCILIATION_NOT_CONFIRMABLE');
    }
    const divergent = await service.confirmPreview(ctx(), [match('000444', 'liquidacao').id]);
    expect(await codeOf(service.confirm(ctx(), { matchIds: [match('000444', 'liquidacao').id], previewHash: divergent.previewHash })))
      .toBe('CARD_RECONCILIATION_DIVERGENCE_NOT_ACCEPTED');
    const accepted = await service.confirm(ctx(), { matchIds: [match('000444', 'liquidacao').id], previewHash: divergent.previewHash, acceptDivergence: true });
    expect(accepted.items[0]).toMatchObject({ expenseCents: 500, state: 'divergente' });
  });

  it('desfazer: exige motivo sem número de cartão; estorna o financeiro; o par desfeito não volta sozinho; desfeito não muda mais', async () => {
    const { service, ctx, id, backend, events } = await liquidation();
    const target = id('000111');
    const preview = await service.confirmPreview(ctx(), [target]);
    await service.confirm(ctx(), { matchIds: [target], previewHash: preview.previewHash });
    expect(await codeOf(service.undo(ctx(), target, { reason: 'curto' }))).toBe('CARD_RECONCILIATION_UNDO_REASON_REQUIRED');
    expect(await codeOf(service.undo(ctx(), target, { reason: 'Cartão 4111 1111 1111 1111 errado' }))).toBe('CARD_RECONCILIATION_UNDO_REASON_REQUIRED');
    const undone = await service.undo(ctx(), target, { reason: 'Casamento feito com a venda errada.' });
    expect(undone.match).toMatchObject({ undoneBy: 'financeiro-1', undoReason: 'Casamento feito com a venda errada.' });
    expect(backend.money.reversed).toEqual([{ matchId: target, reason: 'Casamento feito com a venda errada.' }]);
    expect((await service.undo(ctx(), target, { reason: 'Casamento feito com a venda errada.' })).replayed).toBe(true);
    expect(await codeOf(service.undo(ctx(), target, { reason: 'Outro motivo qualquer aqui.' }))).toBe('CARD_RECONCILIATION_ALREADY_UNDONE');
    expect(await codeOf(service.confirmPreview(ctx(), [target]))).toBe('CARD_RECONCILIATION_ALREADY_UNDONE');
    // Casar de novo: a linha volta, mas o par desfeito não → sem par.
    const fileId = backend.memory.rows(SCOPE).lines.find((line) => line.nsu === '000111')!.fileId;
    await service.match(ctx(), fileId);
    const rows = backend.memory.rows(SCOPE);
    const active = rows.matches.filter((match) => match.undoneAt === null && rows.lines.find((line) => line.id === match.lineId)?.nsu === '000111');
    expect(active.map((match) => [match.state, match.saleId])).toEqual([['sem_par', null]]);
    expect(events.map((event) => event.action)).toContain('card_reconciliation.undone');
  });

  it('baixa da taxa já ligada ao extrato (conciliação bancária da F3) → desfazer recusa 409 e nada muda', async () => {
    const { service, ctx, id, backend } = await liquidation();
    const target = id('000222');
    const preview = await service.confirmPreview(ctx(), [target]);
    await service.confirm(ctx(), { matchIds: [target], previewHash: preview.previewHash });
    backend.money.reconciledSettlements.add(backend.money.applied.get(target)!.feeSettlementId!);
    expect(await codeOf(service.undo(ctx(), target, { reason: 'Conferência mostrou erro de valor.' }))).toBe('CARD_RECONCILIATION_BANK_RECONCILED');
    expect(backend.memory.rows(SCOPE).matches.find((match) => match.id === target)!.undoneAt).toBeNull();
  });

  it('linha sem venda vira pendência ("sem par") e casa quando a venda aparece depois; venda em cartão sem linha após o prazo → pendência', async () => {
    const { service, ctx, backend } = setup();
    const imported = await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    let pending = await service.pending(ctx(), { days: 3 });
    expect(pending).toMatchObject({ asOf: '2026-12-16', cutoffDate: '2026-12-13' });
    expect(pending.unmatchedLines.map((item) => item.line.nsu)).toEqual(['000999']);
    // Venda 4 (01/12, débito) e 5 e 6 (10/12, sem linha de venda no arquivo); 1, 2 e 3 casaram.
    expect(pending.salesWithoutLine.map((sale) => [sale.saleId, sale.saleDate, sale.amountCents])).toEqual([
      [SALE(4), '2026-12-01', 4_500], [SALE(5), '2026-12-10', 20_000], [SALE(6), '2026-12-10', 3_000],
    ]);
    // Prazo de 7 dias: 10/12 ainda está dentro (corte 09/12); 01/12 não.
    expect((await service.pending(ctx(), { days: 7 })).salesWithoutLine.map((sale) => sale.saleId)).toEqual([SALE(4)]);
    // A venda do NSU 000999 chega depois (sem TEF, mesmo dia e valor): casar de novo tira a linha do "sem par".
    backend.memory.seedPayment(SCOPE, { saleId: SALE(9), paymentIndex: 0, businessUnitId: null, createdAt: '2026-12-10T18:00:00.000Z', status: 'concluida', method: 'debito',
      installments: 1, amountCents: 7_700, legacy: false });
    const rematched = await service.match(ctx(), imported.file.id);
    expect(rematched.summary).toMatchObject({ conciliado: 6, semPar: 0 });
    pending = await service.pending(ctx(), { days: 3 });
    expect(pending.unmatchedLines).toEqual([]);
    expect(await codeOf(service.pending(ctx(), { days: 0 }))).toBe('CARD_RECONCILIATION_INVALID');
  });

  it('unidade: quem não alcança a unidade da venda não vê o casamento (404 igual ao inexistente); sem unidade vê só o que não tem unidade', async () => {
    const { service, ctx, backend } = setup();
    await service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv') }, key());
    const rows = backend.memory.rows(SCOPE);
    const unitMatch = rows.matches.find((match) => match.businessUnitId === UNIT)!;
    const noUnit = ctx({ scope: { ...SCOPE, businessUnitIds: [] } });
    const hidden = await service.getMatch(noUnit, unitMatch.id).catch((error: CardReconError) => error);
    const unknown = await service.getMatch(noUnit, UNKNOWN).catch((error: CardReconError) => error);
    expect([(hidden as CardReconError).code, (hidden as CardReconError).message]).toEqual([(unknown as CardReconError).code, (unknown as CardReconError).message]);
    expect(await codeOf(service.confirmPreview(noUnit, [unitMatch.id]))).toBe('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    expect(await codeOf(service.undo(noUnit, unitMatch.id, { reason: 'Tentativa de quem não alcança.' }))).toBe('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    const listed = await service.listMatches(noUnit, {});
    expect(listed.items.map((item) => item.id)).not.toContain(unitMatch.id);
    expect(listed.items.length).toBe(rows.matches.length - 1);
    // Outra empresa: nada.
    const other = ctx({ scope: { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2', businessUnitIds: [UNIT] } });
    expect(await codeOf(service.getMatch(other, unitMatch.id))).toBe('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    expect(await codeOf(service.getFile(other, rows.files[0]!.id))).toBe('CARD_FILE_NOT_FOUND');
  });

  it('lista em ordem estável (mesmo instante: desempate pelo id) e paginada por cursor', async () => {
    const { service, ctx } = setup();
    await service.importFile(ctx(), { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') }, key());
    const all = (await service.listMatches(ctx(), { limit: 200 })).items.map((item) => item.id);
    expect(all).toEqual([...all].sort().reverse());
    const first = await service.listMatches(ctx(), { limit: 4 });
    const second = await service.listMatches(ctx(), { limit: 4, cursor: first.nextCursor! });
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(all);
    expect(await codeOf(service.listMatches(ctx(), { cursor: 'nao-e-cursor' }))).toBe('CARD_RECONCILIATION_INVALID');
  });

  it('mensagens em português, com a próxima ação', () => {
    for (const code of CARD_RECON_ERROR_CODES) {
      const message = new CardReconError(code).message;
      expect(message, code).not.toMatch(ENGLISH);
      expect(message.length, code).toBeGreaterThan(30);
    }
  });
});

describe('FIX-O5 (lote C): transação em memória, replay que casa e pendências cortadas', () => {
  it('D-02: transação que falha depois do financeiro desfaz também o financeiro em memória; a confirmação seguinte grava de novo', async () => {
    const { service, ctx, backend } = setup();
    await service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: BANK }, key());
    const rows = backend.memory.rows(SCOPE);
    const target = rows.matches.find((match) => rows.lines.find((line) => line.id === match.lineId)?.nsu === '000111')!.id;
    const preview = await service.confirmPreview(ctx(), [target]);
    // A trilha falha DEPOIS do lançamento no financeiro: a transação inteira é desfeita.
    const failing = ctx({ audit: async (event) => { if (event.action === 'card_reconciliation.confirmed') throw new Error('trilha fora do ar (sintético)'); } });
    expect(await codeOf(service.confirm(failing, { matchIds: [target], previewHash: preview.previewHash }))).not.toBe('NO_ERROR');
    expect(backend.money.applied.size).toBe(0);
    expect(backend.money.reversed).toEqual([]);
    expect(backend.memory.rows(SCOPE).matches.find((match) => match.id === target)!.confirmedAt).toBeNull();
    const done = await service.confirm(ctx(), { matchIds: [target], previewHash: preview.previewHash });
    expect([done.replayed, backend.money.applied.size]).toEqual([false, 1]);
  });

  it('D-02: desfazer que falha depois do estorno não deixa o estorno registrado em memória', async () => {
    const { service, ctx, backend } = setup();
    await service.importFile(ctx(), { fileName: 'liquidacao-d30.SINTETICO.csv', bytes: fixture('liquidacao-d30.SINTETICO.csv'), bankAccountId: BANK }, key());
    const rows = backend.memory.rows(SCOPE);
    const target = rows.matches.find((match) => rows.lines.find((line) => line.id === match.lineId)?.nsu === '000111')!.id;
    const preview = await service.confirmPreview(ctx(), [target]);
    await service.confirm(ctx(), { matchIds: [target], previewHash: preview.previewHash });
    const failing = ctx({ audit: async (event) => { if (event.action === 'card_reconciliation.undone') throw new Error('trilha fora do ar (sintético)'); } });
    expect(await codeOf(service.undo(failing, target, { reason: 'Conferência mostrou erro na venda.' }))).not.toBe('NO_ERROR');
    expect(backend.money.reversed).toEqual([]);
    expect(backend.money.applied.size).toBe(1);
  });

  it('D-13: casamento que falhou na 1ª importação roda no replay da mesma chave (replayed, linhas casadas, nenhuma duplicada)', async () => {
    const { service, ctx, backend } = setup();
    const idempotencyKey = key();
    const input = { fileName: 'vendas-dia.SINTETICO.csv', bytes: fixture('vendas-dia.SINTETICO.csv') };
    vi.spyOn(backend.memory, 'cardPayments').mockRejectedValueOnce(new Error('conexão caiu (sintético)'));
    expect(await codeOf(service.importFile(ctx(), input, idempotencyKey))).not.toBe('NO_ERROR');
    // Arquivo e linhas ficaram gravados (transação própria); nenhuma linha casada.
    expect([backend.memory.rows(SCOPE).files.length, backend.memory.rows(SCOPE).matches.length]).toEqual([1, 0]);
    const replay = await service.importFile(ctx(), input, idempotencyKey);
    expect([replay.replayed, replay.duplicateLines]).toEqual([true, 0]);
    expect(replay.summary).toEqual({ lines: 6, conciliado: 5, divergente: 0, semPar: 1, aguardando: 0, confirmados: 0 });
    // Replay de novo: casar é idempotente (nada novo).
    const again = await service.importFile(ctx(), input, idempotencyKey);
    expect(again.summary).toEqual(replay.summary);
    expect(backend.memory.rows(SCOPE).matches.length).toBe(6);
  });

  it('D-19: pendências avisam quando a lista foi cortada (501 vendas → 500 e truncada; 500 exatas → não truncada)', async () => {
    const seedMore = (backend: InMemoryCardReconBackend, count: number) => {
      for (let n = 0; n < count; n += 1) {
        backend.memory.seedPayment(SCOPE, { saleId: `5a1e0001-0000-4000-8000-${String(n).padStart(12, '0')}`, paymentIndex: 0, businessUnitId: null,
          createdAt: '2026-12-02T15:00:00.000Z', status: 'concluida', method: 'debito', installments: 1, amountCents: 1_000 + n, legacy: false });
      }
    };
    // O seed já tem 6 pagamentos em cartão sem linha (nada importado).
    const over = setup();
    seedMore(over.backend, 495);
    const cut = await over.service.pending(over.ctx(), { days: 3 });
    expect([cut.salesWithoutLine.length, cut.salesWithoutLineTruncated, cut.unmatchedLinesTruncated]).toEqual([500, true, false]);
    const exact = setup();
    seedMore(exact.backend, 494);
    const full = await exact.service.pending(exact.ctx(), { days: 3 });
    expect([full.salesWithoutLine.length, full.salesWithoutLineTruncated]).toEqual([500, false]);
  });

  it('D-19: mais de 200 linhas sem par → 200 na lista e unmatchedLinesTruncated', async () => {
    const { service, ctx } = setup();
    const header = readFileSync(new URL('./fixtures/adquirente/vendas-dia.SINTETICO.csv', import.meta.url), 'utf8').split('\n')[0];
    const body = (count: number) => Array.from({ length: count }, (_, n) =>
      `venda;12ABC345SINT20;EC-SINTETICO-01;2026-12-10;7${String(n).padStart(5, '0')};Z${String(n).padStart(5, '0')};VISA;debito;1;1;1.00;0.00;0.00;1.00;2026-12-11;;`).join('\n');
    await service.importFile(ctx(), { fileName: 'sem-par.SINTETICO.csv', bytes: new TextEncoder().encode(`${header}\n${body(201)}\n`) }, key());
    const pending = await service.pending(ctx(), { days: 3 });
    expect([pending.unmatchedLines.length, pending.unmatchedLinesTruncated]).toEqual([200, true]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas no app de teste. Antes da junção o plugin é registrado aqui; depois, o app.ts registra com a opção
 * `cardReconciliation` (as mesmas dependências).
 * ---------------------------------------------------------------------------------------------- */

const OWNER_ACCESS: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(access: EffectiveAccess) {
  const backend = inMemoryCardReconBackend({ now: () => NOW, cardAccountId: CARD_ACCOUNT, accounts: [BANK] });
  seed(backend);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const deps: CardReconciliationPluginDependencies = { backend, audit, now: () => NOW, ownerBusinessUnitIds: async () => [UNIT, OTHER_UNIT] };
  const options = { ...accessTestMemberData(), cardReconciliation: deps };
  const context = await buildTestApp({}, options);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/card-reconciliation/files' })) await registerCardReconciliationRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => access);
  fixtures.push({ close: () => context.close() });
  const send = (method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, 'dono-1', { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const base64 = (name: string) => Buffer.from(fixture(name)).toString('base64');

describe('F5-D5: rotas da conciliação de cartões', () => {
  it('toda rota do plugin tem decisão no fragmento f5-conciliacao-cartoes e vice-versa', async () => {
    const { app } = await buildFixture(OWNER_ACCESS);
    const declared = Object.keys(cardReconciliationRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/card-reconciliation'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(10);
  });

  it('perfil sem conciliação recebe 403 antes de ler o corpo (corpo inválido → 403, não 400) e nada é gravado', async () => {
    const { send, backend, events } = await buildFixture(EMPTY_ACCESS);
    const problems: string[] = [];
    for (const route of Object.keys(cardReconciliationRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send(method, path.replace(':id', UNKNOWN), method === 'GET' ? undefined : { numeroDoCartao: '4111111111111111' });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
    expect(backend.memory.rows(SCOPE)).toEqual({ files: [], lines: [], matches: [] });
    expect(events).toEqual([]);
  });

  it('dono importa (201), repete a chave (200, replayed), o mesmo arquivo com outra chave → 409; confere, confirma e desfaz; campo desconhecido → 400', async () => {
    const { send, events } = await buildFixture(OWNER_ACCESS);
    const body = { idempotencyKey: key(), fileName: 'liquidacao-d30.SINTETICO.csv', contentBase64: base64('liquidacao-d30.SINTETICO.csv'), bankAccountId: BANK };
    const created = await send('POST', '/api/card-reconciliation/files', body);
    expect(created.statusCode).toBe(201);
    expect(data(created).summary).toMatchObject({ lines: 3, conciliado: 3 });
    const replay = await send('POST', '/api/card-reconciliation/files', body);
    expect([replay.statusCode, data(replay).replayed]).toEqual([200, true]);
    const duplicate = await send('POST', '/api/card-reconciliation/files', { ...body, idempotencyKey: key() });
    expect([duplicate.statusCode, errorCode(duplicate.body)]).toEqual([409, 'CARD_FILE_ALREADY_IMPORTED']);
    expect((await send('POST', '/api/card-reconciliation/files', { ...body, idempotencyKey: key(), cardNumber: '4111111111111111' })).statusCode).toBe(400);
    const fileId = data(created).file.id as string;
    expect(data(await send('GET', `/api/card-reconciliation/files/${fileId}`)).file.id).toBe(fileId);
    const matches = data(await send('GET', `/api/card-reconciliation/matches?fileId=${fileId}&kind=liquidacao`)).items as Array<{ id: string }>;
    expect(matches).toHaveLength(3);
    const preview = data(await send('POST', '/api/card-reconciliation/confirm-preview', { matchIds: [matches[0]!.id] })).preview;
    const confirmed = await send('POST', '/api/card-reconciliation/confirm', { matchIds: [matches[0]!.id], previewHash: preview.previewHash });
    expect([confirmed.statusCode, data(confirmed).replayed]).toEqual([200, false]);
    const undone = await send('POST', `/api/card-reconciliation/matches/${matches[0]!.id}/undo`, { reason: 'Conferência mostrou erro na venda.' });
    expect([undone.statusCode, data(undone).match.undoneBy]).toEqual([200, 'dono-1']);
    expect(data(await send('GET', '/api/card-reconciliation/pending?days=3')).cutoffDate).toBe('2026-12-13');
    expect(events.map((event) => event.action)).toEqual(['card_reconciliation.file.imported', 'card_reconciliation.matched', 'card_reconciliation.confirmed',
      'card_reconciliation.undone']);
    const unknown = await send('GET', `/api/card-reconciliation/matches/${UNKNOWN}`);
    expect([unknown.statusCode, errorCode(unknown.body)]).toEqual([404, 'CARD_RECONCILIATION_MATCH_NOT_FOUND']);
  });

  it('arquivo com número de cartão pela rota: 422 sem ecoar o valor; nada gravado', async () => {
    const { send, backend } = await buildFixture(OWNER_ACCESS);
    const text = readFileSync(new URL('./fixtures/adquirente/vendas-dia.SINTETICO.csv', import.meta.url), 'utf8').replace(';1111\n', ';1111\nvenda;12ABC345SINT20;EC-SINTETICO-01;2026-12-10;5555555555554444;X1;VISA;debito;1;1;1.00;0.00;0.00;1.00;2026-12-11;;\n');
    const response = await send('POST', '/api/card-reconciliation/files', { idempotencyKey: key(), fileName: 'x.csv', contentBase64: Buffer.from(text).toString('base64') });
    expect([response.statusCode, errorCode(response.body)]).toEqual([422, 'CARD_FILE_CONTAINS_CARD_NUMBER']);
    expect(response.body).not.toContain('5555555555554444');
    expect(backend.memory.rows(SCOPE).files).toEqual([]);
  });

  it('desfazer exige conciliação: aprovar (perfil só com criar → 403 antes do corpo)', async () => {
    const creator: EffectiveAccess = { profileId: 'test:conc', profileName: 'Concilia', isOwner: false,
      grants: [{ resource: 'reconciliation', actions: ['view', 'create'] }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const { send } = await buildFixture(creator);
    const response = await send('POST', `/api/card-reconciliation/matches/${UNKNOWN}/undo`, { reason: 'x' });
    expect([response.statusCode, errorCode(response.body)?.startsWith('ACCESS_')]).toEqual([403, true]);
    // Quem tem criar e não é dono: sem unidade na sessão (lista vazia), o casamento da venda de unidade não aparece.
    const created = await send('POST', '/api/card-reconciliation/files', { idempotencyKey: key(), fileName: 'l.csv', contentBase64: base64('liquidacao-d30.SINTETICO.csv') });
    expect(created.statusCode).toBe(201);
    const listed = data(await send('GET', '/api/card-reconciliation/matches')).items as Array<{ businessUnitId: string | null }>;
    expect(listed.every((item) => item.businessUnitId === null)).toBe(true);
    expect(listed).toHaveLength(2);
  });

  it('FIX-O10C 1B-B-05: aceitar a divergência exige conciliação: aprovar (só criar → 403 antes do serviço); sem aceitar, criar basta', async () => {
    const grants = (actions: Array<'view' | 'create' | 'approve'>): EffectiveAccess => ({ profileId: 'test:conc', profileName: 'Concilia', isOwner: false,
      grants: [{ resource: 'reconciliation', actions }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    const body = { matchIds: [UNKNOWN], previewHash: 'a'.repeat(64) };
    const creator = await buildFixture(grants(['view', 'create']));
    const refused = await creator.send('POST', '/api/card-reconciliation/confirm', { ...body, acceptDivergence: true });
    expect([refused.statusCode, errorCode(refused.body)?.startsWith('ACCESS_')]).toEqual([403, true]);
    // Sem aceitar divergência, a mesma pessoa chega ao serviço (o casamento inexistente responde como inexistente, não 403).
    const plain = await creator.send('POST', '/api/card-reconciliation/confirm', body);
    // JUNCAO-O11 (triagem O10, T10-1): o código de domínio exato (antes `not.toBe(403)` aceitava até 500).
    expect([plain.statusCode, errorCode(plain.body)]).toEqual([404, 'CARD_RECONCILIATION_MATCH_NOT_FOUND']);
    const approver = await buildFixture(grants(['view', 'create', 'approve']));
    const allowed = await approver.send('POST', '/api/card-reconciliation/confirm', { ...body, acceptDivergence: true });
    expect([allowed.statusCode, errorCode(allowed.body)]).toEqual([404, 'CARD_RECONCILIATION_MATCH_NOT_FOUND']);
    expect(creator.events).toEqual([]);
  });

  it('FIX-O5 F-02: perfil que não é dono e vem SEM escopos não enxerga conta nenhuma (falha fechado): prévia → 404 como inexistente', async () => {
    const malformed = { profileId: 'test:sem-escopo', profileName: 'Sem escopo', isOwner: false,
      grants: [{ resource: 'reconciliation', actions: ['view', 'create'] }] } as unknown as EffectiveAccess;
    const { send } = await buildFixture(malformed);
    const created = await send('POST', '/api/card-reconciliation/files', { idempotencyKey: key(), fileName: 'l.csv', contentBase64: base64('liquidacao-d30.SINTETICO.csv') });
    expect(created.statusCode).toBe(201);
    const listed = data(await send('GET', '/api/card-reconciliation/matches?kind=liquidacao')).items as Array<{ id: string; state: string }>;
    const target = listed.find((item) => item.state !== 'sem_par')!;
    const preview = await send('POST', '/api/card-reconciliation/confirm-preview', { matchIds: [target.id] });
    expect([preview.statusCode, errorCode(preview.body)]).toEqual([404, 'CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND']);
  });
});

describe('F7-FIX-SEG-2 (SEG2-2): a prévia da baixa pedida por uma IA', () => {
  it('não cria os padrões do financeiro: usa a conta que existe, ou pede para abrir a tela; a tela continua criando', async () => {
    const accounts: Array<{ id: string; isDefault: boolean; active: boolean }> = [];
    let created = 0;
    const deps = {
      setup: { listBankAccounts: async () => [...accounts], getSettings: async () => ({ posCardAccountId: null }) },
      provision: async () => { created += 1; accounts.push({ id: CARD_ACCOUNT, isDefault: true, active: true }); },
    } as unknown as Parameters<typeof ledgerCardFinance<null>>[0];
    const ask = () => ledgerCardFinance<null>(deps).cardAccountId(null, SCOPE);
    await expect(runReadOnly('estrito', ask)).rejects.toMatchObject({ code: 'FUNCTION_NEEDS_SCREEN', statusCode: 409 });
    expect(created).toBe(0);
    expect([await ask(), created]).toEqual([CARD_ACCOUNT, 1]);
    expect([await runReadOnly('estrito', ask), created]).toEqual([CARD_ACCOUNT, 1]);
  });
});
