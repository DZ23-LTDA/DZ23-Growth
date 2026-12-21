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

  it('o plugin da trilha liga a porta das contagens cegas no Postgres (postgresCompanyBlindCounts)', () => {
    const plugin = readFileSync(new URL('../api/src/plugins/audit-trail.ts', import.meta.url), 'utf8');
    expect(plugin).toMatch(/postgresCompanyBlindCounts\(/u);
    expect(plugin).toMatch(/new AuditViewAccess\([^)]*,/u);
  });
});
