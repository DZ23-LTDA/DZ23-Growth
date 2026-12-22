import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { InMemoryInventoryHoldRepository, inMemoryHoldBackend } from '../api/src/inventory/reservations/index.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { APPROVER, BUYER, P, accessWith } from './helpers/purchase-fixtures.js';
import { returnFixture } from './helpers/purchase-return-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { PurchaseBlindCountsReader } from '../api/src/purchases/purchase-blind-count.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O15B (REVISAO-INDEPENDENTE-4 da F5-J3). Rotas reais no app de teste, em memória. Dados SINTETICOS.
 *   R4-B-01 — reserva, bloqueio e movimento manual feitos ANTES da contagem cega e repetidos DURANTE ela com a mesma chave
 *     (resposta perdida) devolvem o gravado (200 `replayed`), não o 409 INVENTORY_COUNT_IN_PROGRESS; a resposta repetida do
 *     movimento sai sem os saldos resultantes. Chave nova → 409 da contagem; mesma chave com outro corpo → 409 de chave reusada.
 *   R4-B-02 (Ruling R-O15B-01) — a devolução de compra é escrita manual de estoque: com contagem cega do produto no depósito do
 *     recebimento, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS antes de tentar (nada no razão, nada
 *     gravado); quem aprova inventário e o dono devolvem; depósito sem contagem segue. Hipótese (c) confirmada e fechada: com o
 *     produto em contagem em qualquer depósito, a devolução (201, repetição, GET, lista) sai sem o valor para quem não aprova.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const PRODUCT = '10000000-0000-4000-8000-000000015b01';
const MAIN = '20000000-0000-4000-8000-000000015b01';
const KEY = (label: string) => `chave-o15b-${label}-0123456789`;
type Blind = Array<{ locationId: string; productIds: string[] | null }>;
type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };

const grant = (actions: Array<'view' | 'create' | 'edit' | 'delete' | 'approve'>): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque', isOwner: false, grants: [{ resource: 'inventory', actions, ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

/** Estoque em memória com a contagem cega TROCÁVEL no meio do teste (`blind` é lido a cada pedido). */
async function buildInventory() {
  const blind: Blind = [];
  const memory = new InMemoryStockLedgerRepository({ now: () => '2026-12-21T12:00:00.000Z' });
  const holdsMemory = new InMemoryInventoryHoldRepository();
  for (const repository of [memory, holdsMemory]) {
    repository.seedProduct(scope, { productId: PRODUCT, name: 'Leite SINTETICO' });
    repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  }
  holdsMemory.seedOnHand(scope, { locationId: MAIN, productId: PRODUCT, lotId: null }, 37_000);
  const v2 = inMemoryInventoryV2Backend(memory);
  const holds = inMemoryHoldBackend(holdsMemory);
  await v2.transaction(scope, (tx) => v2.service.post(tx, scope, 'semeio', [{
    kind: 'purchase_receipt', productId: PRODUCT, locationId: MAIN, lotId: null, qtyMilli: 37_000, valueCents: 37_000,
    origin: { kind: 'teste', id: 'o15b-semeio' }, effectKey: 'o15b:semeio', reason: 'Compra SINTETICO',
  }]));
  const blindCounts = async () => blind;
  for (const backend of [v2, holds]) Object.assign(backend, { blindCounts });
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, { ...accessTestMemberData(), inventoryV2: { backend: v2, audit }, inventoryReservations: { backend: holds, audit } });
  await context.app.ready();
  const accessOf: Partial<Record<string, EffectiveAccess>> = { 'atendente-1': grant(['view', 'create', 'edit', 'delete']), 'admin-1': grant(['view', 'create', 'edit', 'delete', 'approve']) };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const openCount = () => { blind.push({ locationId: MAIN, productIds: [PRODUCT] }); };
  return { send, openCount };
}

function expectCountInProgress(response: { statusCode: number; body: string }, locationId = MAIN, productIds = [PRODUCT]) {
  expect(response.statusCode, response.body).toBe(409);
  const body = JSON.parse(response.body) as ErrorBody;
  expect(body.error.code).toBe('INVENTORY_COUNT_IN_PROGRESS');
  expect(body.error.details).toEqual({ locationId, productIds, blindCount: true });
  return body.error;
}

const reserve = (qtyMilli: number, label: string) => ({ idempotencyKey: KEY(label), productId: PRODUCT, locationId: MAIN, qtyMilli, reason: 'Separado SINTETICO' });
const output = (qtyMilli: number, label: string) => ({ idempotencyKey: KEY(label), kind: 'output', productId: PRODUCT, locationId: MAIN, qtyMilli, reason: 'Saída SINTETICO' });

describe('FIX-O15B R4-B-01: repetição idempotente de escrita feita ANTES da contagem cega', () => {
  it('reserva: repetir durante a contagem devolve a mesma (200 replayed); chave nova → 409 da contagem; mesma chave com outro corpo → 409 de chave reusada', async () => {
    const { send, openCount } = await buildInventory();
    const first = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(1_000, 'res'));
    expect(first.statusCode, first.body).toBe(201);
    const reservationId = (first.json() as { data: { reservation: { id: string } } }).data.reservation.id;
    openCount();
    const again = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(1_000, 'res'));
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toMatchObject({ data: { replayed: true, reservation: { id: reservationId, qtyMilli: 1_000 } } });
    expect(again.body).not.toMatch(/37000|36000|availableQtyMilli/u);
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(1_000, 'res-nova')));
    const reused = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserve(2_000, 'res'));
    expect([reused.statusCode, (reused.json() as ErrorBody).error.code]).toEqual([409, 'INVENTORY_IDEMPOTENCY_CONFLICT']);
    const listed = await send('admin-1', 'GET', `/api/inventory/v2/reservations?productId=${PRODUCT}`);
    expect((listed.json() as { data: { total: number } }).data.total).toBe(1);
  });

  it('bloqueio: repetir durante a contagem devolve o mesmo (200 replayed); chave nova → 409 da contagem; outro corpo → 409 de chave reusada', async () => {
    const { send, openCount } = await buildInventory();
    const first = await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(1_000, 'blq'));
    expect(first.statusCode, first.body).toBe(201);
    const blockId = (first.json() as { data: { block: { id: string } } }).data.block.id;
    openCount();
    const again = await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(1_000, 'blq'));
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toMatchObject({ data: { replayed: true, block: { id: blockId, qtyMilli: 1_000 } } });
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(1_000, 'blq-nova')));
    const reused = await send('atendente-1', 'POST', '/api/inventory/v2/blocks', reserve(3_000, 'blq'));
    expect([reused.statusCode, (reused.json() as ErrorBody).error.code]).toEqual([409, 'INVENTORY_IDEMPOTENCY_CONFLICT']);
    const listed = await send('admin-1', 'GET', `/api/inventory/v2/blocks?productId=${PRODUCT}`);
    expect((listed.json() as { data: { total: number } }).data.total).toBe(1);
  });

  it('movimento manual: repetir durante a contagem devolve o gravado (200 replayed) SEM os saldos resultantes; chave nova → 409 da contagem', async () => {
    const { send, openCount } = await buildInventory();
    const first = await send('atendente-1', 'POST', '/api/inventory/v2/movements', output(1_000, 'mov'));
    expect(first.statusCode, first.body).toBe(201);
    const posted = (first.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]!;
    expect(posted).toMatchObject({ qtyMilli: 1_000, resultingLocationOnHandMilli: 36_000 });
    openCount();
    const again = await send('atendente-1', 'POST', '/api/inventory/v2/movements', output(1_000, 'mov'));
    expect(again.statusCode, again.body).toBe(200);
    const data = (again.json() as { data: { replayed: boolean; blindCountActive?: boolean; movements: Array<Record<string, unknown>> } }).data;
    expect(data).toMatchObject({ replayed: true, blindCountActive: true });
    expect(data.movements[0]).toMatchObject({ id: posted.id, qtyMilli: 1_000, blindCount: true });
    for (const field of ['resultingLocationOnHandMilli', 'resultingCompanyQtyMilli', 'resultingValueCents', 'lowStock']) expect(data.movements[0]![field], field).toBeUndefined();
    expect(again.body).not.toMatch(/36000|37000/u);
    expectCountInProgress(await send('atendente-1', 'POST', '/api/inventory/v2/movements', output(1_000, 'mov-nova')));
    // Quem aprova continua lançando e lendo o saldo.
    const approver = await send('admin-1', 'POST', '/api/inventory/v2/movements', output(1_000, 'mov-admin'));
    expect(approver.statusCode, approver.body).toBe(201);
    expect((approver.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ resultingLocationOnHandMilli: 35_000 });
  });
});

/* ------------------------------------------------------------------------------------------------
 * R4-B-02 — devolução de compra
 * ---------------------------------------------------------------------------------------------- */

const inventoryApprove: EffectiveAccess['grants'][number] = { resource: 'inventory', actions: ['view', 'approve'], ownOnly: false };
const RETURN_ACCESS: Record<string, EffectiveAccess> = {
  // Financeiro (presets: compras ver/aprovar, estoque só ver): devolve e vê custo, mas NÃO aprova inventário.
  'financeiro-1': APPROVER,
  'admin-1': accessWith(['view', 'approve'], { extra: [inventoryApprove] }),
  'dono-1': OWNER,
  'atendente-1': BUYER,
};

async function buildReturns() {
  const f = returnFixture();
  let blind: Blind = [];
  const reader: PurchaseBlindCountsReader<unknown> = async () => blind;
  f.backend.blindCounts = reader;
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), purchaseReturns: { backend: f.returnsBackend, audit, now: f.now } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => RETURN_ACCESS[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const receipt = await f.receipt([{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }]);
  const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
  const previewHash = async () => (JSON.parse((await send('admin-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines })).body) as { data: { previewHash: string } }).data.previewHash;
  const confirm = async (actor: string, key: string) => send(actor, 'POST', '/api/purchases/returns', { receiptId: receipt.id, lines, previewHash: await previewHash(), idempotencyKey: KEY(key) });
  const setBlind = (counts: Blind) => { blind = counts; };
  return { f, send, receipt, confirm, setBlind, events };
}

const data = (response: { body: string }) => (JSON.parse(response.body) as { data: Record<string, unknown> }).data;
const VALUE_FIELDS = ['valueCents', 'costDifferenceCents', 'abatedCents', 'supplierCreditCents'] as const;

describe('FIX-O15B R4-B-02 (Ruling R-O15B-01): devolução de compra durante a contagem cega', () => {
  it('produto em contagem cega no depósito do recebimento: o Financeiro (não aprova inventário) recebe 409 INVENTORY_COUNT_IN_PROGRESS antes de tentar; nada gravado', async () => {
    const { send, confirm, setBlind, events, receipt } = await buildReturns();
    setBlind([{ locationId: P.location, productIds: [P.productA] }]);
    const error = expectCountInProgress(await confirm('financeiro-1', 'fin'), P.location, [P.productA]);
    expect(error.message).toMatch(/contagem cega/u);
    expect(error.message).toMatch(/devolução/u);
    expect(error.message).toMatch(/quem aprova o inventário/u);
    expect(JSON.stringify(error)).not.toMatch(/10000|9000|12000|availableQtyMilli/u);
    expect(events.map((event) => event.action)).not.toContain('purchases.return.confirm');
    expect(data(await send('admin-1', 'GET', `/api/purchases/returns?receiptId=${receipt.id}`))).toMatchObject({ total: 0 });
  });

  it('quem aprova inventário e o dono devolvem durante a contagem (com o valor); depósito sem contagem segue para o Financeiro', async () => {
    const { confirm, setBlind } = await buildReturns();
    setBlind([{ locationId: P.location, productIds: [P.productA] }]);
    for (const actor of ['admin-1', 'dono-1']) {
      const done = await confirm(actor, `ok-${actor}`);
      expect(done.statusCode, done.body).toBe(201);
      expect(data(done).purchaseReturn).toMatchObject({ status: 'confirmada', valueCents: 1200 });
    }
    // Contagem só de OUTRO produto no depósito do recebimento: a devolução do Financeiro passa, com o valor.
    setBlind([{ locationId: P.location, productIds: [P.productB] }]);
    const other = await confirm('financeiro-1', 'fin-outro-produto');
    expect(other.statusCode, other.body).toBe(201);
    expect(data(other).purchaseReturn).toMatchObject({ valueCents: 1200 });
  });

  it('T-O15-03: ator fora do mapa de acesso falha fechado (sem permissão, 403), nunca vira aprovador por padrão', async () => {
    const { send, receipt } = await buildReturns();
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const unmapped = await send('contador-1', 'POST', '/api/purchases/returns', { receiptId: receipt.id, lines, previewHash: 'a'.repeat(64), idempotencyKey: KEY('fora-do-mapa') });
    expect(unmapped.statusCode, unmapped.body).toBe(403);
  });
  it('403 e 404 continuam antes do 409: quem não aprova compras recebe 403; recebimento inexistente recebe 404', async () => {
    const { send, setBlind, receipt } = await buildReturns();
    setBlind([{ locationId: P.location, productIds: null }]);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const denied = await send('atendente-1', 'POST', '/api/purchases/returns', { receiptId: receipt.id, lines, previewHash: 'a'.repeat(64), idempotencyKey: KEY('negado') });
    expect(denied.statusCode).toBe(403);
    const missing = await send('financeiro-1', 'POST', '/api/purchases/returns', { receiptId: '00000000-0000-4000-8000-00000000dead', lines, previewHash: 'a'.repeat(64), idempotencyKey: KEY('sumido') });
    expect([missing.statusCode, (JSON.parse(missing.body) as ErrorBody).error.code]).toEqual([404, 'PURCHASE_RETURN_RECEIPT_NOT_FOUND']);
  });

  it('repetição (mesma chave) de devolução feita ANTES da contagem: 200 com a gravada, sem o valor; chave nova → 409 da contagem', async () => {
    const { send, setBlind, receipt } = await buildReturns();
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const preview = data(await send('financeiro-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines })) as { previewHash: string };
    const body = { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: KEY('antes') };
    const first = await send('financeiro-1', 'POST', '/api/purchases/returns', body);
    expect(first.statusCode, first.body).toBe(201);
    expect(data(first).purchaseReturn).toMatchObject({ valueCents: 1200 });
    const id = (data(first).purchaseReturn as { id: string }).id;
    setBlind([{ locationId: P.location, productIds: [P.productA] }]);
    const again = await send('financeiro-1', 'POST', '/api/purchases/returns', body);
    expect(again.statusCode, again.body).toBe(200);
    expect(data(again)).toMatchObject({ replayed: true, purchaseReturn: { id, blindCount: true } });
    for (const field of VALUE_FIELDS) expect((data(again).purchaseReturn as Record<string, unknown>)[field], field).toBeUndefined();
    const nextPreview = data(await send('admin-1', 'POST', '/api/purchases/returns/preview', { receiptId: receipt.id, lines })) as { previewHash: string };
    expectCountInProgress(await send('financeiro-1', 'POST', '/api/purchases/returns', { ...body, previewHash: nextPreview.previewHash, idempotencyKey: KEY('depois') }), P.location, [P.productA]);
  });

  it('hipótese (c): produto em contagem em OUTRO depósito — a devolução passa, mas 201, GET e lista saem sem o valor para o Financeiro; quem aprova vê', async () => {
    const { send, confirm, setBlind, receipt } = await buildReturns();
    setBlind([{ locationId: P.unitLocation, productIds: [P.productA] }]);
    const created = await confirm('financeiro-1', 'outro-deposito');
    expect(created.statusCode, created.body).toBe(201);
    const shown = data(created).purchaseReturn as Record<string, unknown> & { id: string; lines: Array<Record<string, unknown>> };
    expect(shown).toMatchObject({ status: 'confirmada', blindCount: true, lines: [{ qtyMilli: 1_000, blindCount: true }] });
    for (const field of VALUE_FIELDS) expect(shown[field], field).toBeUndefined();
    expect(shown.lines[0]!.valueCents).toBeUndefined();
    expect(shown.lines[0]!.costDifferenceCents).toBeUndefined();
    expect(created.body).not.toMatch(/1200/u);
    const fetched = data(await send('financeiro-1', 'GET', `/api/purchases/returns/${shown.id}`)).purchaseReturn as Record<string, unknown>;
    expect(fetched).toMatchObject({ blindCount: true });
    expect(fetched.valueCents).toBeUndefined();
    const listed = data(await send('financeiro-1', 'GET', `/api/purchases/returns?receiptId=${receipt.id}`)) as { items: Array<Record<string, unknown>> };
    expect(listed.items[0]).toMatchObject({ id: shown.id, blindCount: true });
    expect(listed.items[0]!.valueCents).toBeUndefined();
    // Quem aprova inventário vê o valor; terminada a contagem, o Financeiro também.
    expect(data(await send('admin-1', 'GET', `/api/purchases/returns/${shown.id}`)).purchaseReturn).toMatchObject({ valueCents: 1200 });
    setBlind([]);
    const after = data(await send('financeiro-1', 'GET', `/api/purchases/returns/${shown.id}`)).purchaseReturn as Record<string, unknown>;
    expect(after).toMatchObject({ valueCents: 1200 });
    expect(after.blindCount).toBeUndefined();
  });
});
