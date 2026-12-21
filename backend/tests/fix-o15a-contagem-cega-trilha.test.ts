import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditViewAccess } from '../api/src/audit-trail/audit-access.js';
import {
  HIDE_ALL_AUDIT_BLIND_SCOPE, NO_AUDIT_BLIND_SCOPE, auditEventForBlindCount,
} from '../api/src/audit-trail/audit-visibility.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, runExpiryAlerts } from '../api/src/inventory/lots/index.js';
import { blindScopeOf } from '../api/src/plugins/inventory-blind-count.js';
import { handleExportAuditTrail, handleListAuditTrail, handleRecordHistory } from '../api/src/routes/audit-trail/audit-trail.handlers.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditTrailListedEvent } from '../api/src/audit-trail/index.js';
import type { AuditBlindScope } from '../api/src/audit-trail/audit-visibility.js';
import type { ExpiryAlertsRuntime } from '../api/src/inventory/lots/index.js';
import type { AuditTrailRouteDependencies } from '../api/src/routes/audit-trail/audit-trail.handlers.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/**
 * FIX-O15A (R4-B-04 da revisão independente 4 da F5-J3): o alerta de validade gravava na trilha "…, com N em estoque" e quem lê
 * a auditoria (Contador: `audit.view` + estoque inteiro, sem aprovar inventário) via o número durante a contagem cega.
 *   1. A rotina deixa de pôr a quantidade no TEXTO livre do resumo; ela fica só no campo estruturado (`after.onHandMilli`).
 *   2. Na LEITURA (lista, histórico do registro e CSV), para quem não aprova inventário, enquanto o produto do lote estiver em
 *      contagem cega ativa (em qualquer depósito da empresa: o saldo do lote é somado), o resumo sai sem a quantidade (inclusive
 *      nos registros ANTIGOS, que continuam legíveis) e `changes` sai sem `onHandMilli`, com `blindCount: true`. O dono e quem
 *      aprova veem tudo. Sem a porta das contagens (ou erro ao lê-las): tudo oculto para quem não aprova (falha fechada).
 * Dados SINTETICOS.
 */
const TENANT = 'tenant-o15a';
const COMPANY = 'company-o15a';
const P = '10000000-0000-4000-8000-0000000015a1';
const OTHER = '10000000-0000-4000-8000-0000000015a2';
const MAIN = '20000000-0000-4000-8000-0000000015a1';
const LOT = '30000000-0000-4000-8000-0000000015a1';

function accessFor(key: PresetProfileKey, grants?: AccessGrant[]): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: grants ?? preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const ACCESS: Record<string, EffectiveAccess> = {
  'u-dono': accessFor('dono'),
  // Contador (preset): auditoria ver, estoque ver (inteiro), sem aprovar inventário.
  'u-contador': accessFor('contador'),
  'u-aprovador': accessFor('somente_leitura', [
    { resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view', 'approve'], ownOnly: false },
  ]),
};

function request(actorId: string, query: Record<string, string> = {}): FastifyRequest {
  return {
    id: `req-${actorId}`, authenticated: true, actor: { id: actorId, tenantId: TENANT, companyId: COMPANY },
    membershipContext: { tenantId: TENANT, companyId: COMPANY }, query, params: {}, method: 'GET',
    log: { warn: () => undefined },
  } as unknown as FastifyRequest;
}

const OLD_SUMMARY = 'Alerta de validade: lote L-15A vence em 7 dia(s) (faixa de 7), com 12,000 em estoque.';
const OLD_SUMMARY_EXPIRED = 'Alerta de validade: lote L-15B venceu há 2 dia(s), com 1.234,500 em estoque.';
const NEW_SUMMARY = 'Alerta de validade: lote L-15C vence em 30 dia(s) (faixa de 30).';

function event(id: string, summary: string, productId: string | null, extra: Partial<AuditTrailListedEvent> = {}): AuditTrailListedEvent {
  const occurredAt = new Date(`2027-01-0${id.length % 9 || 1}T09:00:00.000Z`);
  return {
    id, tenantId: TENANT, companyId: COMPANY, actorId: 'sistema:alertas-validade', actorKind: 'system', action: 'inventory.lot.expiry_alerted',
    resource: 'inventory_lot_expiry_alerts', recordId: `alerta-${id}`, summary,
    changes: {
      lotId: [null, LOT], ...(productId === null ? {} : { productId: [null, productId] }), thresholdDays: [null, 7], expiresOn: [null, '2027-01-08'],
      onHandMilli: [null, 12_000], businessDate: [null, '2027-01-01'],
    },
    requestId: null, ipHash: null, occurredAt, cursor: { occurredAt: occurredAt.toISOString(), id },
    ...extra,
  } as unknown as AuditTrailListedEvent;
}

const EVENTS: AuditTrailListedEvent[] = [
  event('e1', OLD_SUMMARY, P),
  event('e2', OLD_SUMMARY_EXPIRED, OTHER),
  event('e3', NEW_SUMMARY, P),
  // Evento sem o produto (forma inesperada): falha fechada.
  event('e4', 'Alerta de validade: lote L-15D vence hoje (faixa de 0), com 5,000 em estoque.', null),
];

type Source = { calls: number; scope: AuditBlindScope | Error };

function dependencies(source: Source | null, events: AuditTrailListedEvent[] = EVENTS): AuditTrailRouteDependencies & { recorded: unknown[] } {
  const recorded: unknown[] = [];
  const blindSource = source === null ? undefined : async () => {
    source.calls += 1;
    if (source.scope instanceof Error) throw source.scope;
    return source.scope;
  };
  const access = new AuditViewAccess({ forRequest: async (req: FastifyRequest) => ACCESS[req.actor!.id]! }, blindSource);
  return {
    recorded,
    auditTrail: { record: async (_request: unknown, entry: unknown) => { recorded.push(entry); } } as unknown as AuditTrailRouteDependencies['auditTrail'],
    queryRepository: { list: async (_scope, _filters, after) => (after ? [] : events) },
    access,
    now: () => new Date('2027-01-10T12:00:00.000Z'),
    recordRepository: { listByRecord: async () => events },
    authorizeRecord: async (_request, resource, recordId) => ({ tenantId: TENANT, companyId: COMPANY, resource, id: recordId }),
    actorNames: async (ids) => new Map(ids.map((id) => [id, null])),
    anonymizedSubjects: async () => new Set<string>(),
  };
}

const counting = (productIds: string[] | null): Source => ({ calls: 0, scope: blindScopeOf([{ locationId: MAIN, productIds }]) });
type Item = { id: string; summary: string; changes: Record<string, [unknown, unknown]> | null; blindCount?: boolean };
async function list(actorId: string, source: Source | null): Promise<Item[]> {
  const response = await handleListAuditTrail(request(actorId), dependencies(source)) as unknown as { data: { items: Item[] } };
  return response.data.items;
}
const itemOf = (items: Item[], id: string) => items.find((item) => item.id === id)!;

describe('FIX-O15A (R4-B-04): a rotina não grava a quantidade no texto livre', () => {
  it('o resumo do alerta não tem "em estoque" nem número de quantidade; `after.onHandMilli` continua no campo estruturado', async () => {
    const ledgerRepository = new InMemoryStockLedgerRepository();
    const scope = { tenantId: TENANT, companyId: COMPANY };
    ledgerRepository.seedProduct(scope, { productId: P, name: 'Iogurte SINTETICO', tracksLots: true, tracksExpiry: true });
    ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2027-01-01' });
    const lots = new InMemoryLotRepository(ledgerRepository);
    const events: AuditEvent[] = [];
    const runtime: ExpiryAlertsRuntime<unknown> = {
      repository: lots, transaction: (_scope, work) => lots.transaction(work), audit: async (_scope, entry) => { events.push(entry); },
    };
    for (const [code, expiresOn, qty] of [['L-PERTO', '2027-01-05', 12_345], ['L-VENCIDO', '2026-12-30', 7_000]] as const) {
      await ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
        kind: 'entry', productId: P, locationId: MAIN, lotId: null, newLot: { code, expiresOn }, qtyMilli: qty, valueCents: qty,
        origin: { kind: 'estoque_manual', id: `o15a-${code}` }, effectKey: `teste-o15a:${code}`, reason: 'Entrada SINTETICO',
      }]));
    }
    await runExpiryAlerts(runtime, scope, '2027-01-01');
    expect(events).toHaveLength(2);
    for (const entry of events) {
      expect(entry.summary).not.toMatch(/em estoque/u);
      expect(entry.summary).not.toMatch(/12,345|7,000|12345|7000/u);
      expect(entry.after).toMatchObject({ productId: P, onHandMilli: expect.any(Number) });
    }
    expect(events.map((entry) => entry.summary).sort()).toEqual([
      'Alerta de validade: lote L-PERTO vence em 4 dia(s) (faixa de 7).',
      'Alerta de validade: lote L-VENCIDO venceu há 2 dia(s).',
    ]);
  });
});

describe('FIX-O15A (R4-B-04): leitura da trilha durante a contagem cega', () => {
  it('função pura: produto em contagem → resumo sem a quantidade (antigo continua legível), `changes` sem `onHandMilli`, `blindCount`', () => {
    const blind = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    const hidden = auditEventForBlindCount({ resource: 'inventory_lot_expiry_alerts', summary: OLD_SUMMARY, changes: EVENTS[0]!.changes }, blind);
    expect(hidden).toMatchObject({ summary: 'Alerta de validade: lote L-15A vence em 7 dia(s) (faixa de 7).', blindCount: true });
    expect(hidden.changes).not.toHaveProperty('onHandMilli');
    expect(hidden.changes).toMatchObject({ productId: [null, P], lotId: [null, LOT], thresholdDays: [null, 7] });
    // Produto fora da contagem: igual ao gravado.
    const other = { resource: 'inventory_lot_expiry_alerts', summary: OLD_SUMMARY_EXPIRED, changes: EVENTS[1]!.changes };
    expect(auditEventForBlindCount(other, blind)).toBe(other);
    // Sem contagem cega (ou quem aprova): igual ao gravado.
    expect(auditEventForBlindCount(other, NO_AUDIT_BLIND_SCOPE)).toBe(other);
    // Outro recurso: nunca mexe.
    const movement = { resource: 'inventory_stock_movements', summary: 'Entrada de 3,000', changes: { qtyMilli: [null, 3_000] as [unknown, unknown] } };
    expect(auditEventForBlindCount(movement, HIDE_ALL_AUDIT_BLIND_SCOPE)).toBe(movement);
    // Formato antigo do vencido (milhar com ponto).
    expect(auditEventForBlindCount(other, HIDE_ALL_AUDIT_BLIND_SCOPE).summary).toBe('Alerta de validade: lote L-15B venceu há 2 dia(s).');
  });

  it('Contador (audit.view + estoque inteiro, sem aprovar) com o produto em contagem cega: lista sem o número; o produto fora segue com ele', async () => {
    const source = counting([P]);
    const items = await list('u-contador', source);
    const e1 = itemOf(items, 'e1');
    expect(e1).toMatchObject({ summary: 'Alerta de validade: lote L-15A vence em 7 dia(s) (faixa de 7).', blindCount: true });
    expect(JSON.stringify(e1)).not.toMatch(/12,000|12000|em estoque/u);
    expect(itemOf(items, 'e3')).toMatchObject({ summary: NEW_SUMMARY, blindCount: true });
    expect(itemOf(items, 'e3').changes).not.toHaveProperty('onHandMilli');
    // Produto fora da contagem: sem corte.
    expect(itemOf(items, 'e2')).toMatchObject({ summary: OLD_SUMMARY_EXPIRED });
    expect(itemOf(items, 'e2').changes).toHaveProperty('onHandMilli');
    expect(itemOf(items, 'e2')).not.toHaveProperty('blindCount');
    // Evento sem produto: falha fechada.
    expect(itemOf(items, 'e4')).toMatchObject({ summary: 'Alerta de validade: lote L-15D vence hoje (faixa de 0).', blindCount: true });
    expect(source.calls).toBe(1);
  });

  it('depósito inteiro em contagem: todos os alertas saem sem a quantidade para o Contador', async () => {
    const items = await list('u-contador', counting(null));
    for (const item of items) {
      expect(item.summary, item.id).not.toMatch(/em estoque/u);
      expect(item.changes, item.id).not.toHaveProperty('onHandMilli');
      expect(item.blindCount, item.id).toBe(true);
    }
  });

  it('o dono e quem aprova inventário veem tudo como gravado e a porta nem é lida', async () => {
    for (const actor of ['u-dono', 'u-aprovador']) {
      const source = counting(null);
      const items = await list(actor, source);
      expect(itemOf(items, 'e1'), actor).toMatchObject({ summary: OLD_SUMMARY });
      expect(itemOf(items, 'e1').changes, actor).toHaveProperty('onHandMilli');
      expect(itemOf(items, 'e1'), actor).not.toHaveProperty('blindCount');
      expect(source.calls, actor).toBe(0);
    }
  });

  it('sem contagem cega ativa, o Contador vê o registro como gravado', async () => {
    const items = await list('u-contador', { calls: 0, scope: NO_AUDIT_BLIND_SCOPE });
    expect(itemOf(items, 'e1')).toMatchObject({ summary: OLD_SUMMARY });
    expect(itemOf(items, 'e1').changes).toHaveProperty('onHandMilli');
  });

  it('falha FECHADA: sem a porta das contagens ou com erro ao lê-las, o Contador não vê quantidade nenhuma', async () => {
    for (const source of [null, { calls: 0, scope: new Error('banco fora SINTETICO') }]) {
      const items = await list('u-contador', source);
      for (const item of items) {
        expect(item.summary, item.id).not.toMatch(/em estoque/u);
        expect(item.changes, item.id).not.toHaveProperty('onHandMilli');
      }
    }
  });

  it('página sem alerta de validade: a porta nem é lida', async () => {
    const source = counting(null);
    const other = event('m1', 'Entrada SINTETICO', P, { resource: 'inventory_stock_movements', action: 'inventory.movement.posted' } as Partial<AuditTrailListedEvent>);
    await handleListAuditTrail(request('u-contador'), dependencies(source, [other]));
    expect(source.calls).toBe(0);
  });

  it('histórico do registro e CSV também saem sem a quantidade para o Contador durante a contagem', async () => {
    const history = await handleRecordHistory(
      { ...request('u-contador'), params: { resource: 'inventory_lot_expiry_alerts', recordId: 'alerta-e1' } } as unknown as FastifyRequest,
      dependencies(counting([P])),
    ) as unknown as { data: { items: Item[] } };
    expect(itemOf(history.data.items, 'e1')).toMatchObject({ summary: 'Alerta de validade: lote L-15A vence em 7 dia(s) (faixa de 7).', blindCount: true });
    expect(itemOf(history.data.items, 'e1').changes).not.toHaveProperty('onHandMilli');

    let sent: unknown;
    const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
    await handleExportAuditTrail(request('u-contador', { from: '2027-01-01', to: '2027-01-10' }), reply, dependencies(counting([P])));
    let csv = '';
    for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
    expect(csv).toMatch(/lote L-15A vence em 7 dia\(s\) \(faixa de 7\)\./u);
    expect(csv).not.toMatch(/12,000 em estoque|5,000 em estoque/u);
    // Produto fora da contagem: segue como gravado.
    expect(csv).toMatch(/1\.234,500 em estoque/u);
  });

  it('FIX-O16A: a falha fechada também vale para a conferência de saldo (sem a porta ou com erro: nada de found/expected)', async () => {
    for (const source of [null, { calls: 0, scope: new Error('banco fora SINTETICO') }]) {
      const response = await handleListAuditTrail(request('u-contador'), dependencies(source, RECONCILIATION_EVENTS)) as unknown as { data: { items: Item[] } };
      for (const item of response.data.items) {
        expect(item.summary, item.id).not.toMatch(/diverge em|\d/u);
        for (const key of ['found', 'expected', 'difference']) expect(item.changes, item.id).not.toHaveProperty(key);
      }
    }
  });

  it('o plugin da trilha liga a porta das contagens cegas no Postgres (postgresCompanyBlindCounts)', () => {
    const plugin = readFileSync(new URL('../api/src/plugins/audit-trail.ts', import.meta.url), 'utf8');
    expect(plugin).toMatch(/postgresCompanyBlindCounts\(/u);
    expect(plugin).toMatch(/new AuditViewAccess\([^)]*,/u);
  });
});

/*
 * FIX-O16A (T-O15-01 da triagem O15, R5-B-01 da revisão independente 5): a conferência diária de saldo (`inventory_item_stock`,
 * `inventory.reconciliation.divergent`) gravava `found`/`expected`/`difference` (quantidade contada) e o resumo "diverge em N".
 * Na LEITURA, para quem não aprova inventário, com o produto em contagem cega em qualquer depósito da empresa (`hidesCompany`):
 * sem essas três chaves (também dentro de objeto), sem o "diverge em N" dos registros antigos, com `blindCount: true`. Os
 * níveis de valor (`*Cents`) e o produto fora da contagem saem como gravados. Dados SINTETICOS.
 */
const LEGACY_RECONCILIATION = 'Conferência do estoque: deposito_x_razao diverge em 37.000. Nada foi corrigido.';
const CLEAN_RECONCILIATION = 'Conferência do estoque: deposito_x_razao — a quantidade não bate. Nada foi corrigido.';
const NEW_RECONCILIATION = 'Conferência do estoque: empresa_x_depositos — a quantidade não bate. Nada foi corrigido.';
const VALUE_RECONCILIATION = 'Conferência do estoque: empresa_x_razao_valor — o valor do estoque não bate com o razão. Nada foi corrigido.';

function reconciliation(id: string, summary: string, after: Record<string, unknown>): AuditTrailListedEvent {
  const occurredAt = new Date(`2027-01-0${(id.length % 8) + 1}T10:00:00.000Z`);
  return {
    id, tenantId: TENANT, companyId: COMPANY, actorId: 'sistema:conferencia-estoque', actorKind: 'system', action: 'inventory.reconciliation.divergent',
    resource: 'inventory_item_stock', recordId: typeof after.productId === 'string' ? after.productId : 'sem-produto', summary,
    changes: Object.fromEntries(Object.entries(after).map(([key, value]) => [key, [null, value]])),
    requestId: null, ipHash: null, occurredAt, cursor: { occurredAt: occurredAt.toISOString(), id },
  } as unknown as AuditTrailListedEvent;
}

const RECONCILIATION_EVENTS: AuditTrailListedEvent[] = [
  // Registro ANTIGO, com o número no resumo.
  reconciliation('r1', LEGACY_RECONCILIATION, { level: 'deposito_x_razao', productId: P, locationId: MAIN, lotId: null, found: '37.000', expected: '0.000', difference: '37.000' }),
  // Registro novo (sem número no resumo), nível da empresa: o pior caso.
  reconciliation('r2', NEW_RECONCILIATION, { level: 'empresa_x_depositos', productId: P, found: '40.000', expected: '3.000', difference: '37.000' }),
  // Nível de VALOR: centavos em `*Cents` (o corte de custo cuida); a contagem cega não mexe.
  reconciliation('r3', VALUE_RECONCILIATION, { level: 'empresa_x_razao_valor', productId: P, foundCents: '500', expectedCents: '400', differenceCents: '100' }),
  // Produto fora da contagem: como gravado.
  reconciliation('r4', 'Conferência do estoque: deposito_x_razao diverge em 1.234,500. Nada foi corrigido.',
    { level: 'deposito_x_razao', productId: OTHER, locationId: MAIN, lotId: null, found: '1234.500', expected: '0.000', difference: '1234.500' }),
  // Sem o produto (forma inesperada): falha fechada. Diferença negativa no resumo antigo.
  reconciliation('r5', 'Conferência do estoque: unidade_x_depositos diverge em -1.000. Nada foi corrigido.',
    { level: 'unidade_x_depositos', found: '0.000', expected: '1.000', difference: '-1.000' }),
  // Valor aninhado (forma futura): também sai.
  reconciliation('r6', NEW_RECONCILIATION, { level: 'empresa_x_depositos', productId: P, detalhe: { found: '40.000', expected: '3.000', difference: '37.000', foundCents: '1' } }),
];

describe('FIX-O16A (T-O15-01): conferência de saldo na trilha durante a contagem cega', () => {
  const listAs = async (actorId: string, source: Source | null) =>
    ((await handleListAuditTrail(request(actorId), dependencies(source, RECONCILIATION_EVENTS))) as unknown as { data: { items: Item[] } }).data.items;
  const QTY_KEYS = ['found', 'expected', 'difference'];

  it('função pura: produto em contagem → sem found/expected/difference, resumo antigo sem "diverge em N", `blindCount`', () => {
    const blind = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    const legacy = auditEventForBlindCount({ resource: 'inventory_item_stock', summary: LEGACY_RECONCILIATION, changes: RECONCILIATION_EVENTS[0]!.changes }, blind);
    expect(legacy).toMatchObject({ summary: CLEAN_RECONCILIATION, blindCount: true });
    for (const key of QTY_KEYS) expect(legacy.changes).not.toHaveProperty(key);
    expect(legacy.changes).toMatchObject({ level: [null, 'deposito_x_razao'], productId: [null, P], locationId: [null, MAIN] });
    // Valor (`*Cents`): a contagem cega não mexe.
    const value = { resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION, changes: RECONCILIATION_EVENTS[2]!.changes };
    expect(auditEventForBlindCount(value, blind)).toBe(value);
    // Produto fora da contagem e recorte inativo: o mesmo objeto.
    const other = { resource: 'inventory_item_stock', summary: RECONCILIATION_EVENTS[3]!.summary, changes: RECONCILIATION_EVENTS[3]!.changes };
    expect(auditEventForBlindCount(other, blind)).toBe(other);
    const mine = { resource: 'inventory_item_stock', summary: LEGACY_RECONCILIATION, changes: RECONCILIATION_EVENTS[0]!.changes };
    expect(auditEventForBlindCount(mine, NO_AUDIT_BLIND_SCOPE)).toBe(mine);
    // Falha fechada: milhar e sinal também saem.
    expect(auditEventForBlindCount(other, HIDE_ALL_AUDIT_BLIND_SCOPE).summary).toBe(CLEAN_RECONCILIATION);
    expect(auditEventForBlindCount({ ...other, summary: RECONCILIATION_EVENTS[4]!.summary }, HIDE_ALL_AUDIT_BLIND_SCOPE).summary)
      .toBe('Conferência do estoque: unidade_x_depositos — a quantidade não bate. Nada foi corrigido.');
  });

  it('Contador com o produto em contagem cega: lista sem a quantidade; valor e produto fora da contagem como gravados', async () => {
    const source = counting([P]);
    const items = await listAs('u-contador', source);
    for (const id of ['r1', 'r2', 'r6']) {
      const item = itemOf(items, id);
      expect(item.blindCount, id).toBe(true);
      expect(item.summary, id).not.toMatch(/\d|diverge em/u);
      expect(JSON.stringify(item.changes), id).not.toMatch(/"(?:found|expected|difference)"|37\.000|40\.000|3\.000/u);
    }
    expect(itemOf(items, 'r1').summary).toBe(CLEAN_RECONCILIATION);
    expect(itemOf(items, 'r2').summary).toBe(NEW_RECONCILIATION);
    expect(itemOf(items, 'r1').changes).toMatchObject({ productId: [null, P], level: [null, 'deposito_x_razao'] });
    // Valor: sem `blindCount`, resumo como gravado.
    expect(itemOf(items, 'r3')).toMatchObject({ summary: VALUE_RECONCILIATION });
    expect(itemOf(items, 'r3')).not.toHaveProperty('blindCount');
    // Produto fora da contagem: tudo como gravado.
    expect(itemOf(items, 'r4')).toMatchObject({ summary: RECONCILIATION_EVENTS[3]!.summary });
    expect(itemOf(items, 'r4').changes).toMatchObject({ found: [null, '1234.500'], expected: [null, '0.000'], difference: [null, '1234.500'] });
    expect(itemOf(items, 'r4')).not.toHaveProperty('blindCount');
    // Sem produto: falha fechada.
    expect(itemOf(items, 'r5')).toMatchObject({ summary: 'Conferência do estoque: unidade_x_depositos — a quantidade não bate. Nada foi corrigido.', blindCount: true });
    for (const key of QTY_KEYS) expect(itemOf(items, 'r5').changes).not.toHaveProperty(key);
    expect(source.calls).toBe(1);
  });

  it('o dono e quem aprova inventário veem found/expected/difference e o resumo como gravados; a porta nem é lida', async () => {
    for (const actor of ['u-dono', 'u-aprovador']) {
      const source = counting(null);
      const items = await listAs(actor, source);
      expect(itemOf(items, 'r1'), actor).toMatchObject({ summary: LEGACY_RECONCILIATION });
      expect(itemOf(items, 'r1').changes, actor).toMatchObject({ found: [null, '37.000'], expected: [null, '0.000'], difference: [null, '37.000'] });
      expect(itemOf(items, 'r1'), actor).not.toHaveProperty('blindCount');
      expect(source.calls, actor).toBe(0);
    }
  });

  it('sem contagem cega ativa, o Contador vê a conferência como gravada', async () => {
    const items = await listAs('u-contador', { calls: 0, scope: NO_AUDIT_BLIND_SCOPE });
    expect(itemOf(items, 'r1')).toMatchObject({ summary: LEGACY_RECONCILIATION });
    expect(itemOf(items, 'r1').changes).toHaveProperty('found');
  });

  it('histórico do registro (recordId = produto) e CSV também saem sem a quantidade para o Contador', async () => {
    const history = await handleRecordHistory(
      { ...request('u-contador'), params: { resource: 'inventory_item_stock', recordId: P } } as unknown as FastifyRequest,
      dependencies(counting([P]), RECONCILIATION_EVENTS),
    ) as unknown as { data: { items: Item[] } };
    expect(itemOf(history.data.items, 'r1')).toMatchObject({ summary: CLEAN_RECONCILIATION, blindCount: true });
    for (const key of QTY_KEYS) expect(itemOf(history.data.items, 'r1').changes).not.toHaveProperty(key);

    let sent: unknown;
    const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
    await handleExportAuditTrail(request('u-contador', { from: '2027-01-01', to: '2027-01-10' }), reply, dependencies(counting([P]), RECONCILIATION_EVENTS));
    let csv = '';
    for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
    expect(csv).toContain(CLEAN_RECONCILIATION);
    expect(csv).not.toMatch(/diverge em 37\.000|diverge em -1\.000/u);
    // Produto fora da contagem: segue como gravado.
    expect(csv).toMatch(/diverge em 1\.234,500/u);
  });
});

/*
 * FIX-O17A (T-O16-01 da triagem O16, R6-B-01 da revisão independente 6): o nível `saldo_zero_com_valor` da conferência de saldo
 * só nasce quando a quantidade da EMPRESA do produto é zero. O nome do nível no resumo e em `changes.level` dizia ao Contador
 * "o sistema diz zero" enquanto ele conta o produto às cegas. Na LEITURA, para quem não aprova inventário, com o produto em
 * contagem (ou na falha fechada): resumo neutro, `changes.level` = `valor_oculto` e `blindCount: true`. Os `*Cents` seguem
 * com o corte de custo (a contagem cega não mexe neles). Dono e quem aprova veem o nível original; produto fora da contagem e
 * `empresa_x_razao_valor` saem como gravados. Dados SINTETICOS.
 */
const ZERO_LEVEL = 'saldo_zero_com_valor';
const ZERO_SUMMARY = `Conferência do estoque: ${ZERO_LEVEL} — o valor do estoque não bate com o razão. Nada foi corrigido.`;
const ZERO_NEUTRAL_SUMMARY = 'Conferência do estoque: o valor do estoque não bate com o razão (detalhe oculto durante a contagem cega). Nada foi corrigido.';
const ZERO_NEUTRAL_LEVEL = 'valor_oculto';

const ZERO_EVENTS: AuditTrailListedEvent[] = [
  // Produto em contagem: o nível revela "quantidade zero".
  reconciliation('z1', ZERO_SUMMARY, { level: ZERO_LEVEL, productId: P, foundCents: '1250', expectedCents: '0', differenceCents: '1250' }),
  // Produto fora da contagem: como gravado.
  reconciliation('z2', ZERO_SUMMARY, { level: ZERO_LEVEL, productId: OTHER, foundCents: '800', expectedCents: '0', differenceCents: '800' }),
  // Nível de valor que não revela quantidade: como gravado.
  reconciliation('z3', VALUE_RECONCILIATION, { level: 'empresa_x_razao_valor', productId: P, foundCents: '500', expectedCents: '400', differenceCents: '100' }),
];

describe('FIX-O17A (T-O16-01): nível saldo_zero_com_valor na trilha durante a contagem cega', () => {
  const listZero = async (actorId: string, source: Source | null) =>
    ((await handleListAuditTrail(request(actorId), dependencies(source, ZERO_EVENTS))) as unknown as { data: { items: Item[] } }).data.items;
  const expectZeroHidden = (item: Item, label: string) => {
    expect(item.summary, label).toBe(ZERO_NEUTRAL_SUMMARY);
    expect(item.blindCount, label).toBe(true);
    expect(item.changes?.level, label).toEqual([null, ZERO_NEUTRAL_LEVEL]);
    expect(JSON.stringify(item), label).not.toMatch(/saldo_zero/u);
  };

  it('função pura: produto em contagem → resumo neutro, `changes.level` neutro (depois ou antes), `blindCount`; `*Cents` intactos', () => {
    const blind = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    const zero = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: ZERO_EVENTS[0]!.changes };
    const hidden = auditEventForBlindCount(zero, blind);
    expect(hidden).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, blindCount: true });
    expect(hidden.changes).toMatchObject({ level: [null, ZERO_NEUTRAL_LEVEL], productId: [null, P], foundCents: [null, '1250'], differenceCents: [null, '1250'] });
    // Nível só no lado "antes".
    const before = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: { level: [ZERO_LEVEL, null] as [unknown, unknown], productId: [P, null] as [unknown, unknown] } };
    expect(auditEventForBlindCount(before, blind)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, changes: { level: [ZERO_NEUTRAL_LEVEL, null] }, blindCount: true });
    // Só o resumo com o nome (sem `changes.level`): também sai neutro.
    const summaryOnly = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: { productId: [null, P] as [unknown, unknown] } };
    expect(auditEventForBlindCount(summaryOnly, blind)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, blindCount: true });
    // Falha fechada: mesmo com o produto fora do recorte.
    const other = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: ZERO_EVENTS[1]!.changes };
    expect(auditEventForBlindCount(other, HIDE_ALL_AUDIT_BLIND_SCOPE)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, changes: { level: [null, ZERO_NEUTRAL_LEVEL] }, blindCount: true });
    // Produto fora da contagem, recorte inativo e `empresa_x_razao_valor`: o mesmo objeto.
    expect(auditEventForBlindCount(other, blind)).toBe(other);
    expect(auditEventForBlindCount(zero, NO_AUDIT_BLIND_SCOPE)).toBe(zero);
    const value = { resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION, changes: ZERO_EVENTS[2]!.changes };
    expect(auditEventForBlindCount(value, blind)).toBe(value);
    expect(auditEventForBlindCount(value, HIDE_ALL_AUDIT_BLIND_SCOPE)).toBe(value);
  });

  it('Contador com o produto em contagem: lista sem o nome do nível; produto fora e empresa_x_razao_valor como gravados', async () => {
    const source = counting([P]);
    const items = await listZero('u-contador', source);
    expectZeroHidden(itemOf(items, 'z1'), 'z1');
    expect(itemOf(items, 'z2')).toMatchObject({ summary: ZERO_SUMMARY });
    expect(itemOf(items, 'z2').changes).toMatchObject({ level: [null, ZERO_LEVEL] });
    expect(itemOf(items, 'z2')).not.toHaveProperty('blindCount');
    expect(itemOf(items, 'z3')).toMatchObject({ summary: VALUE_RECONCILIATION });
    expect(itemOf(items, 'z3').changes).toMatchObject({ level: [null, 'empresa_x_razao_valor'] });
    expect(itemOf(items, 'z3')).not.toHaveProperty('blindCount');
    expect(source.calls).toBe(1);
  });

  it('histórico do registro e CSV também saem sem o nome do nível para o Contador', async () => {
    const history = await handleRecordHistory(
      { ...request('u-contador'), params: { resource: 'inventory_item_stock', recordId: P } } as unknown as FastifyRequest,
      dependencies(counting([P]), ZERO_EVENTS),
    ) as unknown as { data: { items: Item[] } };
    expectZeroHidden(itemOf(history.data.items, 'z1'), 'histórico');

    let sent: unknown;
    const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
    await handleExportAuditTrail(request('u-contador', { from: '2027-01-01', to: '2027-01-10' }), reply, dependencies(counting([P]), [ZERO_EVENTS[0]!]));
    let csv = '';
    for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
    expect(csv).toContain(ZERO_NEUTRAL_SUMMARY);
    expect(csv).not.toMatch(/saldo_zero/u);
  });

  it('falha FECHADA: sem a porta das contagens ou com erro ao lê-las, nenhum saldo_zero_com_valor chega ao Contador (e a leitura segue)', async () => {
    for (const source of [null, { calls: 0, scope: new Error('banco fora SINTETICO') }]) {
      const items = await listZero('u-contador', source);
      expect(items).toHaveLength(3);
      expectZeroHidden(itemOf(items, 'z1'), 'z1');
      expectZeroHidden(itemOf(items, 'z2'), 'z2');
      expect(itemOf(items, 'z3')).toMatchObject({ summary: VALUE_RECONCILIATION });
    }
  });

  it('o dono e quem aprova inventário veem o nível original; a porta nem é lida', async () => {
    for (const actor of ['u-dono', 'u-aprovador']) {
      const source = counting(null);
      const items = await listZero(actor, source);
      expect(itemOf(items, 'z1'), actor).toMatchObject({ summary: ZERO_SUMMARY });
      expect(itemOf(items, 'z1').changes, actor).toMatchObject({ level: [null, ZERO_LEVEL] });
      expect(itemOf(items, 'z1'), actor).not.toHaveProperty('blindCount');
      expect(source.calls, actor).toBe(0);
    }
  });
});
