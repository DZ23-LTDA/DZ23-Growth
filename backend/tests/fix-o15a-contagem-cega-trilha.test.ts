import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditViewAccess } from '../api/src/audit-trail/audit-access.js';
import {
  HIDE_ALL_AUDIT_BLIND_SCOPE, NO_AUDIT_BLIND_SCOPE, auditEventForBlindCount,
} from '../api/src/audit-trail/audit-visibility.js';
import { canViewInventoryCost } from '../api/src/inventory/ledger/cost-visibility.js';
import { InMemoryStockLedgerRepository, StockLedgerService, reconcileCompanyInventory } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, runExpiryAlerts } from '../api/src/inventory/lots/index.js';
import { blindScopeOf } from '../api/src/plugins/inventory-blind-count.js';
import { handleExportAuditTrail, handleListAuditTrail, handleRecordHistory } from '../api/src/routes/audit-trail/audit-trail.handlers.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditTrailListedEvent } from '../api/src/audit-trail/index.js';
import type { AuditBlindScope } from '../api/src/audit-trail/audit-visibility.js';
import type { ReconciliationSnapshot } from '../api/src/inventory/ledger/stock-reconciliation.job.js';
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
  // FIX-O18B: aprova inventário E vê custo (`inventory.edit`, R-F5-08).
  'u-aprovador-custo': accessFor('somente_leitura', [
    { resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view', 'edit', 'approve'], ownOnly: false },
  ]),
  // FIX-O18B: vê auditoria e estoque inteiro, mas não vê custo (R-F5-08) nem aprova inventário.
  'u-sem-custo': accessFor('somente_leitura', [
    { resource: 'audit', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions: ['view'], ownOnly: false },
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
    teamChatOrigins: async () => new Set<string>(),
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
 * sem essas três chaves (também dentro de objeto), sem o "diverge em N" dos registros antigos, com `blindCount: true`. O
 * produto fora da contagem sai como gravado. Os níveis de VALOR do produto em contagem: ver o bloco FIX-O18B (T-O17-02/03),
 * no fim. Dados SINTETICOS.
 */
const LEGACY_RECONCILIATION = 'Conferência do estoque: deposito_x_razao diverge em 37.000. Nada foi corrigido.';
const CLEAN_RECONCILIATION = 'Conferência do estoque: deposito_x_razao — a quantidade não bate. Nada foi corrigido.';
const NEW_RECONCILIATION = 'Conferência do estoque: empresa_x_depositos — a quantidade não bate. Nada foi corrigido.';
const VALUE_RECONCILIATION = 'Conferência do estoque: empresa_x_razao_valor — o valor do estoque não bate com o razão. Nada foi corrigido.';
/** O resumo e o nível neutros de TODO nível de valor do produto em contagem (FIX-O17A + FIX-O18B). */
const VALUE_NEUTRAL_SUMMARY = 'Conferência do estoque: o valor do estoque não bate com o razão (detalhe oculto durante a contagem cega). Nada foi corrigido.';
const VALUE_NEUTRAL_LEVEL = 'valor_oculto';
const CENTS_KEYS = ['foundCents', 'expectedCents', 'differenceCents'];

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
    // Valor do produto em contagem (FIX-O18B, T-O17-02/03): resumo e nível neutros, sem `*Cents`, `blindCount`.
    const value = { resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION, changes: RECONCILIATION_EVENTS[2]!.changes };
    const valueHidden = auditEventForBlindCount(value, blind);
    expect(valueHidden).toMatchObject({ summary: VALUE_NEUTRAL_SUMMARY, changes: { level: [null, VALUE_NEUTRAL_LEVEL] }, blindCount: true });
    for (const key of CENTS_KEYS) expect(valueHidden.changes).not.toHaveProperty(key);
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
    // Valor do produto em contagem (FIX-O18B): resumo neutro, sem `*Cents`, `blindCount`.
    expect(itemOf(items, 'r3')).toMatchObject({ summary: VALUE_NEUTRAL_SUMMARY, blindCount: true });
    expect(JSON.stringify(itemOf(items, 'r3'))).not.toMatch(/Cents|empresa_x_razao_valor/u);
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
 * contagem (ou na falha fechada): resumo neutro, `changes.level` = `valor_oculto` e `blindCount: true`. Dono e quem aprova veem
 * o nível original; produto fora da contagem sai como gravado. FIX-O18B (T-O17-02/03): `empresa_x_razao_valor` do produto em
 * contagem passou a sair IGUAL (antes saía como gravado, e a diferença entre os dois jeitos dizia "zero"); os `*Cents` dos
 * dois saem cortados. Dados SINTETICOS.
 */
const ZERO_LEVEL = 'saldo_zero_com_valor';
const ZERO_SUMMARY = `Conferência do estoque: ${ZERO_LEVEL} — o valor do estoque não bate com o razão. Nada foi corrigido.`;
const ZERO_NEUTRAL_SUMMARY = VALUE_NEUTRAL_SUMMARY;
const ZERO_NEUTRAL_LEVEL = VALUE_NEUTRAL_LEVEL;

const ZERO_EVENTS: AuditTrailListedEvent[] = [
  // Produto em contagem: o nível revela "quantidade zero".
  reconciliation('z1', ZERO_SUMMARY, { level: ZERO_LEVEL, productId: P, foundCents: '1250', expectedCents: '0', differenceCents: '1250' }),
  // Produto fora da contagem: como gravado.
  reconciliation('z2', ZERO_SUMMARY, { level: ZERO_LEVEL, productId: OTHER, foundCents: '800', expectedCents: '0', differenceCents: '800' }),
  // Outro nível de valor do produto em contagem: FIX-O18B, sai igual ao z1.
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

  it('função pura: produto em contagem → resumo neutro, `changes.level` neutro (depois ou antes), `blindCount`; sem `*Cents` (FIX-O18B)', () => {
    const blind = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    const zero = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: ZERO_EVENTS[0]!.changes };
    const hidden = auditEventForBlindCount(zero, blind);
    expect(hidden).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, blindCount: true });
    expect(hidden.changes).toEqual({ level: [null, ZERO_NEUTRAL_LEVEL], productId: [null, P] });
    // Nível só no lado "antes".
    const before = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: { level: [ZERO_LEVEL, null] as [unknown, unknown], productId: [P, null] as [unknown, unknown] } };
    expect(auditEventForBlindCount(before, blind)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, changes: { level: [ZERO_NEUTRAL_LEVEL, null] }, blindCount: true });
    // Só o resumo com o nome (sem `changes.level`): também sai neutro.
    const summaryOnly = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: { productId: [null, P] as [unknown, unknown] } };
    expect(auditEventForBlindCount(summaryOnly, blind)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, blindCount: true });
    // Falha fechada: mesmo com o produto fora do recorte.
    const other = { resource: 'inventory_item_stock', summary: ZERO_SUMMARY, changes: ZERO_EVENTS[1]!.changes };
    expect(auditEventForBlindCount(other, HIDE_ALL_AUDIT_BLIND_SCOPE)).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, changes: { level: [null, ZERO_NEUTRAL_LEVEL] }, blindCount: true });
    // Produto fora da contagem e recorte inativo: o mesmo objeto.
    expect(auditEventForBlindCount(other, blind)).toBe(other);
    expect(auditEventForBlindCount(zero, NO_AUDIT_BLIND_SCOPE)).toBe(zero);
    // FIX-O18B (T-O17-02): `empresa_x_razao_valor` do produto em contagem sai IGUAL ao `saldo_zero_com_valor` (e na falha fechada).
    const value = { resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION, changes: ZERO_EVENTS[2]!.changes };
    for (const scope of [blind, HIDE_ALL_AUDIT_BLIND_SCOPE]) {
      const valueHidden = auditEventForBlindCount(value, scope);
      const zeroHidden = auditEventForBlindCount(zero, scope);
      expect(valueHidden).toEqual(zeroHidden);
      expect(valueHidden).toMatchObject({ summary: ZERO_NEUTRAL_SUMMARY, changes: { level: [null, ZERO_NEUTRAL_LEVEL], productId: [null, P] }, blindCount: true });
    }
    expect(auditEventForBlindCount(value, NO_AUDIT_BLIND_SCOPE)).toBe(value);
  });

  it('Contador com o produto em contagem: lista sem o nome do nível; os dois níveis de valor iguais; produto fora como gravado', async () => {
    const source = counting([P]);
    const items = await listZero('u-contador', source);
    expectZeroHidden(itemOf(items, 'z1'), 'z1');
    expectZeroHidden(itemOf(items, 'z3'), 'z3');
    expect(itemOf(items, 'z2')).toMatchObject({ summary: ZERO_SUMMARY });
    expect(itemOf(items, 'z2').changes).toMatchObject({ level: [null, ZERO_LEVEL] });
    expect(itemOf(items, 'z2')).not.toHaveProperty('blindCount');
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
      expectZeroHidden(itemOf(items, 'z3'), 'z3');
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

/*
 * FIX-O18B (T-O17-02 e T-O17-03 da triagem O17, R7-B-01 e R7-B-02 da revisão independente 7). Com o produto em contagem (ou na
 * falha fechada), para quem não aprova inventário:
 *   - T-O17-02: os DOIS níveis de valor (`empresa_x_razao_valor` e `saldo_zero_com_valor`) saem iguais — o mesmo resumo neutro,
 *     o mesmo `changes.level` neutro, as mesmas chaves e `blindCount: true`. Antes só o `saldo_zero_com_valor` mudava, e a
 *     diferença entre "neutro" e "como gravado" dizia ao Contador que a quantidade da empresa era zero.
 *   - T-O17-03: `foundCents`, `expectedCents` e `differenceCents` saem cortados MESMO para quem vê custo (o valor em estoque da
 *     empresa dividido pelo custo das entradas dá a quantidade contada às cegas; as outras telas já escondem esse valor:
 *     `plugins/inventory-v2.ts` e `inventory/analytics/analytics.service.ts`).
 * Dono e aprovador veem tudo como gravado; produto fora da contagem sai como gravado para quem vê custo e sem `*Cents` para
 * quem não vê (corte de custo de sempre). Dados SINTETICOS.
 */
describe('FIX-O18B (T-O17-02/03): níveis de valor da conferência iguais e sem *Cents durante a contagem cega', () => {
  const listValue = async (actorId: string, source: Source | null) =>
    ((await handleListAuditTrail(request(actorId), dependencies(source, ZERO_EVENTS))) as unknown as { data: { items: Item[] } }).data.items;
  /** O que sai de um item oculto, sem o id e a data (que são do registro, não do nível). */
  const shapeOf = (item: Item) => ({ summary: item.summary, changes: item.changes, blindCount: item.blindCount });
  const expectNoCents = (item: Item, label: string) => {
    for (const key of CENTS_KEYS) expect(item.changes, `${label} ${key}`).not.toHaveProperty(key);
    expect(JSON.stringify(item), label).not.toMatch(/Cents|1250|"500"|"400"|"100"/u);
  };

  it('o Contador vê custo (R-F5-08): sem isso o teste não provaria nada', () => {
    expect(canViewInventoryCost(ACCESS['u-contador'])).toBe(true);
    expect(canViewInventoryCost(ACCESS['u-sem-custo'])).toBe(false);
  });

  it('lista: z1 e z3 (produto em contagem) saem iguais e sem *Cents para o Contador; z2 (fora) sai como gravado, com *Cents', async () => {
    const items = await listValue('u-contador', counting([P]));
    expect(shapeOf(itemOf(items, 'z3'))).toEqual(shapeOf(itemOf(items, 'z1')));
    expect(shapeOf(itemOf(items, 'z1'))).toEqual({
      summary: VALUE_NEUTRAL_SUMMARY, changes: { level: [null, VALUE_NEUTRAL_LEVEL], productId: [null, P] }, blindCount: true,
    });
    expectNoCents(itemOf(items, 'z1'), 'z1');
    expectNoCents(itemOf(items, 'z3'), 'z3');
    expect(itemOf(items, 'z2').changes).toMatchObject({ foundCents: [null, '800'], expectedCents: [null, '0'], differenceCents: [null, '800'] });
    expect(itemOf(items, 'z2')).not.toHaveProperty('blindCount');
  });

  it('histórico do registro: z1 e z3 iguais e sem *Cents; CSV: o mesmo resumo neutro nas duas linhas', async () => {
    const history = await handleRecordHistory(
      { ...request('u-contador'), params: { resource: 'inventory_item_stock', recordId: P } } as unknown as FastifyRequest,
      dependencies(counting([P]), ZERO_EVENTS),
    ) as unknown as { data: { items: Item[] } };
    expect(shapeOf(itemOf(history.data.items, 'z3'))).toEqual(shapeOf(itemOf(history.data.items, 'z1')));
    expectNoCents(itemOf(history.data.items, 'z1'), 'histórico z1');
    expectNoCents(itemOf(history.data.items, 'z3'), 'histórico z3');

    let sent: unknown;
    const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
    await handleExportAuditTrail(request('u-contador', { from: '2027-01-01', to: '2027-01-10' }), reply,
      dependencies(counting([P]), [ZERO_EVENTS[0]!, ZERO_EVENTS[2]!]));
    let csv = '';
    for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
    expect(csv.split(VALUE_NEUTRAL_SUMMARY)).toHaveLength(3);
    expect(csv).not.toMatch(/saldo_zero|empresa_x_razao_valor/u);
  });

  it('falha FECHADA (sem a porta e com erro): os três saem iguais e sem *Cents; a leitura segue', async () => {
    for (const source of [null, { calls: 0, scope: new Error('banco fora SINTETICO') }]) {
      const items = await listValue('u-contador', source);
      expect(items).toHaveLength(3);
      for (const id of ['z1', 'z2', 'z3']) expectNoCents(itemOf(items, id), id);
      expect(shapeOf(itemOf(items, 'z3'))).toEqual(shapeOf(itemOf(items, 'z1')));
      expect(itemOf(items, 'z2')).toMatchObject({ summary: VALUE_NEUTRAL_SUMMARY, blindCount: true });
    }
  });

  it('o dono e quem aprova inventário (e vê custo) veem os dois níveis e os *Cents como gravados; a porta nem é lida', async () => {
    for (const actor of ['u-dono', 'u-aprovador-custo']) {
      const source = counting(null);
      const items = await listValue(actor, source);
      expect(itemOf(items, 'z1').changes, actor).toMatchObject({ level: [null, ZERO_LEVEL], foundCents: [null, '1250'], expectedCents: [null, '0'] });
      expect(itemOf(items, 'z3'), actor).toMatchObject({ summary: VALUE_RECONCILIATION });
      expect(itemOf(items, 'z3').changes, actor).toMatchObject({ level: [null, 'empresa_x_razao_valor'], foundCents: [null, '500'], differenceCents: [null, '100'] });
      expect(itemOf(items, 'z3'), actor).not.toHaveProperty('blindCount');
      expect(source.calls, actor).toBe(0);
    }
    // Quem aprova mas não vê custo: os níveis como gravados; os *Cents saem só pelo corte de custo de sempre.
    const items = await listValue('u-aprovador', counting(null));
    expect(itemOf(items, 'z3')).toMatchObject({ summary: VALUE_RECONCILIATION, changes: { level: [null, 'empresa_x_razao_valor'] } });
    expect(itemOf(items, 'z3')).not.toHaveProperty('blindCount');
  });

  it('quem não vê custo segue sem *Cents também no produto fora da contagem (corte de custo de sempre)', async () => {
    const items = await listValue('u-sem-custo', counting([P]));
    expect(itemOf(items, 'z2').changes).toMatchObject({ level: [null, ZERO_LEVEL] });
    for (const id of ['z1', 'z2', 'z3']) expectNoCents(itemOf(items, id), id);
  });
});

/*
 * FIX-O19A (T-O18-04 da triagem O18, R8-B-01 da revisão independente 8): a conferência diária gravava DOIS eventos de valor para o
 * mesmo produto na mesma rodada (`empresa_x_razao_valor` e `saldo_zero_com_valor`) — e isso só acontece com a quantidade da
 * empresa igual a zero. Mesmo com os dois níveis iguais na leitura (FIX-O18B), o NÚMERO de linhas "valor_oculto" (lista,
 * histórico e CSV) dizia "zero" a quem conta às cegas. Agora a rotina grava no máximo UM evento de valor por produto e por rodada
 * (os níveis e os valores de cada um ficam em `after` para o dono e o aprovador) e a leitura corta a lista de níveis: o evento
 * único sai com a mesma forma de qualquer outro evento de valor. Dados SINTETICOS.
 */
const Q = OTHER;
/** P: quantidade 0, valor 1.250, razão 0 (dois níveis de valor). Q: quantidade 5, valor 900, razão 800 (um nível). */
const TWO_LEVEL_SNAPSHOT: ReconciliationSnapshot = {
  company: [{ productId: P, qtyMilli: 0, valueCents: 1_250 }, { productId: Q, qtyMilli: 5_000, valueCents: 900 }],
  units: [],
  balances: [{ locationId: MAIN, businessUnitId: null, productId: Q, lotId: null, onHandMilli: 5_000, reservedMilli: 0, blockedMilli: 0 }],
  ledgerByProduct: [{ productId: P, qtyMilli: 0, valueCents: 0 }, { productId: Q, qtyMilli: 5_000, valueCents: 800 }],
  ledgerByBalance: [{ locationId: MAIN, productId: Q, lotId: null, qtyMilli: 5_000 }],
  activeReservations: [],
  openBlocks: [],
};

/** Roda a conferência REAL e devolve o que ela gravou na trilha, já na forma que a leitura recebe. */
async function recordedByReconciliation(): Promise<{ events: AuditTrailListedEvent[]; levels: string[] }> {
  const events: AuditTrailListedEvent[] = [];
  const report = await reconcileCompanyInventory({ snapshot: async () => TWO_LEVEL_SNAPSHOT }, async (_scope, entry) => {
    events.push(reconciliation(`v${events.length + 1}`, entry.summary, entry.after ?? {}));
  }, { tenantId: TENANT, companyId: COMPANY });
  return { events, levels: report.divergences.map((divergence) => `${divergence.productId === P ? 'P' : 'Q'}:${divergence.level}`) };
}

describe('FIX-O19A (T-O18-04): um só evento de valor por produto e por rodada na conferência', () => {
  const ofProduct = (items: Item[], productId: string) => items.filter((item) => {
    const pair = item.changes?.productId;
    return Array.isArray(pair) && pair[1] === productId;
  });
  /** O que sai de um evento oculto, sem o produto, o id e a data (que são do registro, não do nível). */
  const blindShape = (item: Item) => ({
    summary: item.summary, blindCount: item.blindCount,
    changes: Object.fromEntries(Object.entries(item.changes ?? {}).filter(([key]) => key !== 'productId')),
    keys: Object.keys(item.changes ?? {}).sort(),
  });
  const listRecorded = async (actorId: string, source: Source | null, events: AuditTrailListedEvent[]) =>
    ((await handleListAuditTrail(request(actorId), dependencies(source, events))) as unknown as { data: { items: Item[] } }).data.items;

  it('a rotina grava um evento para P (dois níveis) e um para Q (um nível); o relatório segue com os três níveis', async () => {
    const { events, levels } = await recordedByReconciliation();
    expect(levels).toEqual(['P:empresa_x_razao_valor', 'P:saldo_zero_com_valor', 'Q:empresa_x_razao_valor']);
    expect(events).toHaveLength(2);
    expect(events.map((item) => item.recordId)).toEqual([P, Q]);
  });

  it('Contador com P e Q em contagem: exatamente UM `valor_oculto` por produto, com a mesma forma (lista)', async () => {
    const { events } = await recordedByReconciliation();
    const items = await listRecorded('u-contador', counting([P, Q]), events);
    const p = ofProduct(items, P);
    const q = ofProduct(items, Q);
    expect(p).toHaveLength(1);
    expect(q).toHaveLength(1);
    expect(blindShape(p[0]!)).toEqual(blindShape(q[0]!));
    expect(blindShape(p[0]!)).toEqual({
      summary: VALUE_NEUTRAL_SUMMARY, blindCount: true, changes: { level: [null, VALUE_NEUTRAL_LEVEL] }, keys: ['level', 'productId'],
    });
    expect(JSON.stringify(items)).not.toMatch(/Cents|saldo_zero|empresa_x_razao_valor|1250|"900"|"800"/u);
  });

  it('histórico do registro e CSV: uma linha por produto, mesma forma', async () => {
    const { events } = await recordedByReconciliation();
    const historyOf = async (productId: string) => ((await handleRecordHistory(
      { ...request('u-contador'), params: { resource: 'inventory_item_stock', recordId: productId } } as unknown as FastifyRequest,
      dependencies(counting([P, Q]), events.filter((item) => item.recordId === productId)),
    )) as unknown as { data: { items: Item[] } }).data.items;
    const historyP = await historyOf(P);
    const historyQ = await historyOf(Q);
    expect(historyP).toHaveLength(1);
    expect(historyQ).toHaveLength(1);
    expect(blindShape(historyP[0]!)).toEqual(blindShape(historyQ[0]!));

    let sent: unknown;
    const reply = { header() { return reply; }, send(body: unknown) { sent = body; return reply; } } as unknown as FastifyReply;
    await handleExportAuditTrail(request('u-contador', { from: '2027-01-01', to: '2027-01-10' }), reply, dependencies(counting([P, Q]), events));
    let csv = '';
    for await (const chunk of sent as AsyncIterable<string>) csv += chunk;
    // Duas linhas neutras: uma de P e uma de Q (antes eram três: duas de P).
    expect(csv.split(VALUE_NEUTRAL_SUMMARY)).toHaveLength(3);
    expect(csv).not.toMatch(/saldo_zero|empresa_x_razao_valor/u);
  });

  it('falha FECHADA (sem a porta e com erro): uma linha por produto, mesma forma', async () => {
    const { events } = await recordedByReconciliation();
    for (const source of [null, { calls: 0, scope: new Error('banco fora SINTETICO') }]) {
      const items = await listRecorded('u-contador', source, events);
      expect(ofProduct(items, P)).toHaveLength(1);
      expect(ofProduct(items, Q)).toHaveLength(1);
      expect(blindShape(ofProduct(items, P)[0]!)).toEqual(blindShape(ofProduct(items, Q)[0]!));
    }
  });

  it('o dono e quem aprova (e vê custo) veem os dois níveis de P e os valores de cada um; a porta nem é lida', async () => {
    const { events } = await recordedByReconciliation();
    for (const actor of ['u-dono', 'u-aprovador-custo']) {
      const source = counting(null);
      const items = await listRecorded(actor, source, events);
      const [p] = ofProduct(items, P);
      expect(p, actor).not.toHaveProperty('blindCount');
      expect(p!.changes, actor).toMatchObject({
        level: [null, 'empresa_x_razao_valor'], foundCents: [null, '1250'], expectedCents: [null, '0'], differenceCents: [null, '1250'],
        valueLevels: [null, ['empresa_x_razao_valor', 'saldo_zero_com_valor']],
        valueByLevel: [null, [
          { level: 'empresa_x_razao_valor', foundCents: '1250', expectedCents: '0', differenceCents: '1250' },
          { level: 'saldo_zero_com_valor', foundCents: '1250', expectedCents: '0', differenceCents: '1250' },
        ]],
      });
      expect(source.calls, actor).toBe(0);
    }
  });

  it('produto fora da contagem sai como gravado (com os dois níveis)', async () => {
    const { events } = await recordedByReconciliation();
    const items = await listRecorded('u-contador', counting([Q]), events);
    const [p] = ofProduct(items, P);
    expect(p).not.toHaveProperty('blindCount');
    expect(p!.changes).toMatchObject({ valueLevels: [null, ['empresa_x_razao_valor', 'saldo_zero_com_valor']] });
  });

  it('leitura: uma lista de níveis em qualquer chave nunca sai com tamanho diferente (vira um só texto neutro ou some)', () => {
    const blind = blindScopeOf([{ locationId: MAIN, productIds: [P] }]);
    const withList = (level: unknown) => ({
      resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION,
      changes: {
        level: [null, level] as [unknown, unknown], productId: [null, P] as [unknown, unknown],
        valueLevels: [null, ['empresa_x_razao_valor', 'saldo_zero_com_valor']] as [unknown, unknown],
        valueByLevel: [null, [{ level: 'empresa_x_razao_valor', foundCents: '1' }, { level: 'saldo_zero_com_valor', foundCents: '1' }]] as [unknown, unknown],
      },
    });
    const single = auditEventForBlindCount({ resource: 'inventory_item_stock', summary: VALUE_RECONCILIATION, changes: ZERO_EVENTS[2]!.changes }, blind);
    for (const level of ['empresa_x_razao_valor', ['empresa_x_razao_valor', 'saldo_zero_com_valor'], ['saldo_zero_com_valor']]) {
      for (const scope of [blind, HIDE_ALL_AUDIT_BLIND_SCOPE]) {
        expect(auditEventForBlindCount(withList(level), scope), JSON.stringify(level)).toEqual(single);
      }
    }
  });
});
