import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { InMemoryInventoryHoldRepository, inMemoryHoldBackend } from '../api/src/inventory/reservations/index.js';
import { inMemoryTransferBackend } from '../api/src/inventory/transfers/index.js';
import { inMemoryInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O13B (R2-M-02, REVISAO-INDEPENDENTE-2): a contagem cega também vale nas rotas de ESCRITA e de PRÉVIA do estoque.
 * Enquanto a contagem cega do depósito estiver ativa, quem conta e NÃO aprova inventário não descobre o saldo esperado:
 *   (a) prévia da transferência sem o disponível na origem (nem "suficiente", nem o estimado que o deduziria);
 *   (b) o 409 INVENTORY_INSUFFICIENT_STOCK do movimento manual, da reserva, do bloqueio, da transferência e da produção
 *       mantém o código, mas a mensagem é genérica e os detalhes não trazem o disponível;
 *   (c) o 201 do movimento manual sem o saldo resultante;
 *   (d) prévia da produção sem o disponível do componente em contagem.
 * Quem aprova (e o dono) vê tudo; o produto fora da contagem segue igual. Sem a porta das contagens cegas, quem não aprova
 * recebe tudo oculto (falha fechada, como na FIX-O12B). Dados SINTETICOS.
 * FIX-O14B (R3-B-03, Ruling R-O14B-01): a escrita no MESMO depósito da contagem passou a ser recusada antes de tentar (409
 * INVENTORY_COUNT_IN_PROGRESS, coberto em `fix-o14b-contagem-cega-recusa.test.ts`). O recorte desta correção continua valendo
 * quando o produto está em contagem em OUTRO depósito (a quantidade da EMPRESA some): os casos abaixo contam no OUTRO.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const P = '10000000-0000-4000-8000-000000013b01'; // em contagem cega no PRINCIPAL
const Q = '10000000-0000-4000-8000-000000013b02'; // fora da contagem
const BOLO = '10000000-0000-4000-8000-000000013b03';
const MAIN = '20000000-0000-4000-8000-000000013b01';
const BACK = '20000000-0000-4000-8000-000000013b02';
const OTHER = '20000000-0000-4000-8000-000000013b03'; // FIX-O14B: contagem em outro depósito (some a quantidade da empresa)
const KEY = (label: string) => `chave-o13b-${label}-0123456789`;
type Blind = Array<{ locationId: string; productIds: string[] | null }>;

const grant = (actions: Array<'view' | 'create' | 'edit' | 'delete' | 'approve'>): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque', isOwner: false, grants: [{ resource: 'inventory', actions, ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER: EffectiveAccess = { profileId: 'test:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(blind: Blind, options: { withoutPort?: boolean } = {}) {
  const memory = new InMemoryStockLedgerRepository({ now: () => '2026-12-13T12:00:00.000Z' });
  const holdsMemory = new InMemoryInventoryHoldRepository();
  for (const repository of [memory, holdsMemory]) {
    for (const [productId, name] of [[P, 'Leite'], [Q, 'Queijo'], [BOLO, 'Bolo']] as const) repository.seedProduct(scope, { productId, name: `${name} SINTETICO` });
    repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
    repository.seedLocation(scope, { id: OTHER, code: 'OUTRO' });
  }
  holdsMemory.seedOnHand(scope, { locationId: MAIN, productId: P, lotId: null }, 37_000);
  holdsMemory.seedOnHand(scope, { locationId: MAIN, productId: Q, lotId: null }, 5_000);
  const v2 = inMemoryInventoryV2Backend(memory);
  const transfers = inMemoryTransferBackend(memory);
  const production = inMemoryProductionBackend(memory, () => '2026-12-13');
  const holds = inMemoryHoldBackend(holdsMemory);
  await transfers.transaction(scope, (tx) => transfers.ledger.post(tx, scope, 'semeio', [[P, 37_000], [Q, 5_000]].map(([productId, qtyMilli]) => ({
    kind: 'purchase_receipt' as const, productId: productId as string, locationId: MAIN, lotId: null, qtyMilli: qtyMilli as number, valueCents: 37_000,
    origin: { kind: 'teste', id: `o13b-${productId as string}` }, effectKey: `o13b:semeio:${productId as string}`, reason: 'Compra SINTETICO',
  }))));
  const blindCounts = async () => blind;
  for (const backend of [v2, transfers, production, holds]) {
    if (options.withoutPort) Reflect.deleteProperty(backend, 'blindCounts');
    else Object.assign(backend, { blindCounts });
  }
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    inventoryV2: { backend: v2, audit }, inventoryTransfers: { backend: transfers, audit }, inventoryProduction: { backend: production, audit },
    inventoryReservations: { backend: holds, audit },
  });
  await context.app.ready();
  // Quem conta: ver, criar, editar e excluir, sem aprovar (como o Estoquista pronto). Quem aprova inventário e o dono veem tudo.
  const accessOf: Partial<Record<string, EffectiveAccess>> = {
    'atendente-1': grant(['view', 'create', 'edit', 'delete']), 'admin-1': grant(['view', 'create', 'edit', 'delete', 'approve']), 'dono-1': OWNER,
  };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send };
}

type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };
const OUTPUT = (productId: string, qtyMilli: number, label: string) => ({ idempotencyKey: KEY(label), kind: 'output', productId, locationId: MAIN, qtyMilli, reason: 'Saída SINTETICO' });

/** O 409 de quem conta: o mesmo código, mensagem genérica e nenhum número do saldo (37 un. de P no PRINCIPAL). */
function expectBlindShortage(body: ErrorBody, code = 'INVENTORY_INSUFFICIENT_STOCK') {
  expect(body.error.code).toBe(code);
  expect(body.error.details?.availableQtyMilli).toBeUndefined();
  expect(body.error.details?.expiredQtyMilli).toBeUndefined();
  expect(body.error.details?.blindCount).toBe(true);
  expect(body.error.message).toMatch(/contagem cega/u);
  expect(body.error.message).not.toMatch(/37/u);
  expect(JSON.stringify(body.error)).not.toMatch(/37000|37,0|37\.0/u);
}

describe('FIX-O13B (R2-M-02): contagem cega nas escritas e prévias do estoque', () => {
  it('(b)+(c) movimento manual: quem conta não lê o disponível no 409 nem o saldo resultante no 201; fora da contagem segue igual', async () => {
    const { send } = await buildFixture([{ locationId: OTHER, productIds: [P] }]);
    const refused = await send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(P, 999_999_000, 'mov-p-grande'));
    expect(refused.statusCode, refused.body).toBe(409);
    expectBlindShortage(refused.json() as ErrorBody);

    const posted = await send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(P, 1_000, 'mov-p-1'));
    expect(posted.statusCode, posted.body).toBe(201);
    const movement = (posted.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]!;
    expect(movement).toMatchObject({ blindCount: true, productId: P, qtyMilli: 1_000 });
    for (const field of ['resultingCompanyQtyMilli', 'lowStock', 'resultingValueCents']) expect(movement[field], field).toBeUndefined();
    // FIX-O14B: o depósito do movimento não está em contagem — o saldo dele continua; no depósito em contagem, a escrita é recusada.
    expect(movement.resultingLocationOnHandMilli).toBe(36_000);
    const counted = await send('atendente-1', 'POST', '/api/inventory/v2/movements', { ...OUTPUT(P, 1_000, 'mov-p-outro'), locationId: OTHER });
    expect(counted.statusCode, counted.body).toBe(409);
    expect((counted.json() as ErrorBody).error.code).toBe('INVENTORY_COUNT_IN_PROGRESS');

    // Produto fora da contagem: o número continua (409 com o disponível; 201 com o saldo).
    const otherRefused = await send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(Q, 999_999_000, 'mov-q-grande'));
    expect(otherRefused.statusCode).toBe(409);
    expect((otherRefused.json() as ErrorBody).error.details?.availableQtyMilli).toBe(5_000);
    const other = await send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(Q, 1_000, 'mov-q-1'));
    expect((other.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ resultingCompanyQtyMilli: 4_000, resultingLocationOnHandMilli: 4_000 });
  });

  it('quem aprova inventário e o dono continuam lendo o disponível e o saldo durante a contagem', async () => {
    const { send } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    for (const actor of ['admin-1', 'dono-1'] as const) {
      const refused = await send(actor, 'POST', '/api/inventory/v2/movements', OUTPUT(P, 999_999_000, `mov-${actor}-grande`));
      expect(refused.statusCode).toBe(409);
      expect((refused.json() as ErrorBody).error.details?.availableQtyMilli).toBeGreaterThan(0);
      const posted = await send(actor, 'POST', '/api/inventory/v2/movements', OUTPUT(P, 1_000, `mov-${actor}-1`));
      expect(posted.statusCode).toBe(201);
      const movement = (posted.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]!;
      expect(typeof movement.resultingCompanyQtyMilli).toBe('number');
      expect(movement.blindCount).toBeUndefined();
    }
  });

  it('(b) reserva e bloqueio: o 409 de quem conta vem sem o disponível; o outro produto mostra', async () => {
    const { send } = await buildFixture([{ locationId: OTHER, productIds: [P] }]);
    const reserve = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', { idempotencyKey: KEY('res-p'), productId: P, locationId: MAIN, qtyMilli: 999_999_000, reason: 'Separado SINTETICO' });
    expect(reserve.statusCode, reserve.body).toBe(409);
    expectBlindShortage(reserve.json() as ErrorBody);
    const block = await send('atendente-1', 'POST', '/api/inventory/v2/blocks', { idempotencyKey: KEY('blq-p'), productId: P, locationId: MAIN, qtyMilli: 999_999_000, reason: 'Avaria SINTETICO' });
    expect(block.statusCode, block.body).toBe(409);
    expectBlindShortage(block.json() as ErrorBody);
    const other = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', { idempotencyKey: KEY('res-q'), productId: Q, locationId: MAIN, qtyMilli: 999_999_000, reason: 'Separado SINTETICO' });
    expect(other.statusCode).toBe(409);
    expect((other.json() as ErrorBody).error.details?.availableQtyMilli).toBe(5_000);
    const approver = await send('admin-1', 'POST', '/api/inventory/v2/blocks', { idempotencyKey: KEY('blq-admin'), productId: P, locationId: MAIN, qtyMilli: 999_999_000, reason: 'Avaria SINTETICO' });
    expect((approver.json() as ErrorBody).error.details?.availableQtyMilli).toBe(37_000);
  });

  it('(a) prévia da transferência: a linha em contagem vem sem disponível, "suficiente" e estimado; a outra linha segue; quem aprova vê', async () => {
    const { send } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    const created = await send('atendente-1', 'POST', '/api/inventory/v2/transfers', {
      idempotencyKey: KEY('transf'), fromLocationId: MAIN, toLocationId: BACK, items: [{ productId: P, qtyMilli: 1_000 }, { productId: Q, qtyMilli: 1_000 }],
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { data: { transfer: { id: string } } }).data.transfer.id;
    const preview = await send('atendente-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`);
    expect(preview.statusCode, preview.body).toBe(200);
    const data = (preview.json() as { data: Record<string, unknown> & { lines: Array<Record<string, unknown>> } }).data;
    expect(data.blindCountActive).toBe(true);
    const lineP = data.lines.find((line) => line.productId === P)!;
    expect(lineP).toMatchObject({ blindCount: true, qtyMilli: 1_000 });
    for (const field of ['availableQtyMilli', 'sufficient', 'estimatedValueCents']) expect(lineP[field], field).toBeUndefined();
    expect(data.estimatedValueCents).toBeUndefined();
    expect(typeof data.previewHash).toBe('string');
    expect(data.lines.find((line) => line.productId === Q)).toMatchObject({ availableQtyMilli: 5_000, sufficient: true });

    const seen = (await send('admin-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: Record<string, unknown> & { lines: Array<Record<string, unknown>> } };
    expect(seen.data.lines.find((line) => line.productId === P)).toMatchObject({ availableQtyMilli: 37_000, sufficient: true });
    expect(seen.data.blindCountActive).toBeUndefined();
  });

  it('(b) transferência e produção concluídas sem saldo: o 409 de quem conta não traz o disponível', async () => {
    const { send } = await buildFixture([{ locationId: OTHER, productIds: [P] }]);
    const created = await send('atendente-1', 'POST', '/api/inventory/v2/transfers', { idempotencyKey: KEY('transf-grande'), fromLocationId: MAIN, toLocationId: BACK, items: [{ productId: P, qtyMilli: 999_999_000 }] });
    const id = (created.json() as { data: { transfer: { id: string } } }).data.transfer.id;
    const hash = ((await send('atendente-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: { previewHash: string } }).data.previewHash;
    const completed = await send('atendente-1', 'POST', `/api/inventory/v2/transfers/${id}/complete`, { idempotencyKey: KEY('transf-concluir'), previewHash: hash });
    expect(completed.statusCode, completed.body).toBe(409);
    expectBlindShortage(completed.json() as ErrorBody);

    const bom = await send('admin-1', 'POST', '/api/inventory/v2/boms', { idempotencyKey: KEY('ficha-grande'), productId: BOLO, validFrom: '2026-12-13', items: [{ productId: P, quantity: '1000' }] });
    expect(bom.statusCode, bom.body).toBe(201);
    const order = await send('atendente-1', 'POST', '/api/inventory/v2/production-orders', { idempotencyKey: KEY('ordem-grande'), productId: BOLO, locationId: MAIN, qtyMilli: 1_000 });
    expect(order.statusCode, order.body).toBe(201);
    const orderId = (order.json() as { data: { order: { id: string } } }).data.order.id;
    const orderHash = ((await send('atendente-1', 'GET', `/api/inventory/v2/production-orders/${orderId}/preview`)).json() as { data: { previewHash: string } }).data.previewHash;
    const produced = await send('atendente-1', 'POST', `/api/inventory/v2/production-orders/${orderId}/complete`, { idempotencyKey: KEY('ordem-concluir'), previewHash: orderHash, extraCostCents: 0 });
    expect(produced.statusCode, produced.body).toBe(409);
    expectBlindShortage(produced.json() as ErrorBody);
  });

  it('(d) prévia da produção: o componente em contagem vem sem disponível e estimado; o "suficiente" geral some; o outro componente segue', async () => {
    const { send } = await buildFixture([{ locationId: MAIN, productIds: [P] }]);
    const bom = await send('admin-1', 'POST', '/api/inventory/v2/boms', { idempotencyKey: KEY('ficha'), productId: BOLO, validFrom: '2026-12-13', items: [{ productId: P, quantity: '0.2500' }, { productId: Q, quantity: '1' }] });
    expect(bom.statusCode, bom.body).toBe(201);
    const order = await send('atendente-1', 'POST', '/api/inventory/v2/production-orders', { idempotencyKey: KEY('ordem'), productId: BOLO, locationId: MAIN, qtyMilli: 2_000 });
    const orderId = (order.json() as { data: { order: { id: string } } }).data.order.id;
    const preview = await send('atendente-1', 'GET', `/api/inventory/v2/production-orders/${orderId}/preview`);
    expect(preview.statusCode, preview.body).toBe(200);
    const data = (preview.json() as { data: Record<string, unknown> & { lines: Array<Record<string, unknown>> } }).data;
    expect(data.blindCountActive).toBe(true);
    const lineP = data.lines.find((line) => line.productId === P)!;
    expect(lineP).toMatchObject({ blindCount: true, qtyMilli: 500 });
    for (const field of ['availableQtyMilli', 'sufficient', 'estimatedValueCents']) expect(lineP[field], field).toBeUndefined();
    for (const field of ['sufficient', 'estimatedConsumedValueCents', 'estimatedOutputValueCents']) expect(data[field], field).toBeUndefined();
    expect(data.lines.find((line) => line.productId === Q)).toMatchObject({ availableQtyMilli: 5_000, sufficient: true });

    const seen = (await send('admin-1', 'GET', `/api/inventory/v2/production-orders/${orderId}/preview`)).json() as { data: Record<string, unknown> & { lines: Array<Record<string, unknown>> } };
    expect(seen.data).toMatchObject({ sufficient: true });
    expect(seen.data.lines.find((line) => line.productId === P)).toMatchObject({ availableQtyMilli: 37_000, sufficient: true });
  });

  it('contagem do depósito inteiro esconde todos os produtos dele; sem contagem, nada muda', async () => {
    // FIX-O14B: depósito inteiro em contagem em OUTRO depósito — a quantidade da empresa de todo produto some no 409.
    const whole = await buildFixture([{ locationId: OTHER, productIds: null }]);
    const refused = await whole.send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(Q, 999_999_000, 'mov-inteiro'));
    expectBlindShortage(refused.json() as ErrorBody);

    const none = await buildFixture([]);
    const plain = await none.send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(P, 999_999_000, 'mov-sem-contagem'));
    expect((plain.json() as ErrorBody).error.details?.availableQtyMilli).toBe(37_000);
    const posted = await none.send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(P, 1_000, 'mov-sem-contagem-1'));
    expect((posted.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ resultingCompanyQtyMilli: 36_000 });
  });

  it('falha fechada (como a FIX-O12B): backend sem a porta das contagens cegas esconde de quem não aprova; quem aprova vê', async () => {
    const { send } = await buildFixture([], { withoutPort: true });
    // FIX-O14B: sem a porta, tudo conta como em contagem — a escrita de quem não aprova é recusada antes de tentar.
    const refused = await send('atendente-1', 'POST', '/api/inventory/v2/movements', OUTPUT(Q, 999_999_000, 'mov-sem-porta'));
    expect((refused.json() as ErrorBody).error.code).toBe('INVENTORY_COUNT_IN_PROGRESS');
    expect(refused.body).not.toMatch(/availableQtyMilli/u);
    const reserve = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', { idempotencyKey: KEY('res-sem-porta'), productId: P, locationId: MAIN, qtyMilli: 999_999_000, reason: 'Separado SINTETICO' });
    expect((reserve.json() as ErrorBody).error.code).toBe('INVENTORY_COUNT_IN_PROGRESS');
    const created = await send('atendente-1', 'POST', '/api/inventory/v2/transfers', { idempotencyKey: KEY('transf-sem-porta'), fromLocationId: MAIN, toLocationId: BACK, items: [{ productId: Q, qtyMilli: 1_000 }] });
    const id = (created.json() as { data: { transfer: { id: string } } }).data.transfer.id;
    const hidden = (await send('atendente-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: { lines: Array<Record<string, unknown>> } };
    expect(hidden.data.lines[0]!.availableQtyMilli).toBeUndefined();
    const seen = (await send('admin-1', 'GET', `/api/inventory/v2/transfers/${id}/preview`)).json() as { data: { lines: Array<Record<string, unknown>> } };
    expect(seen.data.lines[0]!.availableQtyMilli).toBe(5_000);
  });
});
