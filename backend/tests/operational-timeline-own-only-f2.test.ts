import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { crmOpportunities, crmStageHistory } from '../api/src/crm/crm.schema.js';
import { finAllocations, finDocuments, finInstallments } from '../api/src/finance/ledger/ledger.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { workspaceActivityEvents } from '../api/src/operational-intelligence/operational-intelligence.schema.js';
import { salesDocumentEvents, salesDocuments } from '../api/src/sales/sales.schema.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { SQL } from 'drizzle-orm';

/*
 * F2-H6 (backlog herdado da F1): a linha do tempo não sabia o dono nem a direção do financeiro. O
 * retrato gravado pelo gatilho `record_workspace_activity` guarda só nome, título, número e status;
 * sem dono, o vendedor "só os seus" não via nem os próprios negócios, e sem direção o perfil só
 * "a receber" não via nenhum título. Agora:
 *   - cada evento carrega `ownerId` (e `direction` quando é do financeiro), lidos do registro de
 *     origem (workspace_records, sales_documents, crm_opportunities), não do retrato;
 *   - vendedor "só os seus" vê os próprios eventos de negócio (vendas e oportunidades do domínio
 *     novo e negócios antigos) e nenhum de colega;
 *   - perfil só "a receber" vê os eventos de recebíveis e não os de pagáveis;
 *   - registro de origem que sumiu: volta ao retrato (sem dono nem direção) e falha fechada.
 * F2-I2: os negócios ANTIGOS (workspace_records 'deals') saíram da linha do tempo; os eventos deles
 * continuam na semente só para provar que não aparecem para ninguém (nem para o dono).
 * F3-C4: o evento do título antigo decide pela PARCELA do razão (mesmo id do registro antigo, C3): direção
 * do título, dono e conta esperada da parcela e centros do rateio — nunca pelo JSON de workspace_records.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const seller = 'vendedor-1';
const colleague = 'vendedor-2';

const DEAL_MINE = '11111111-1111-4111-8111-111111111111';
const DEAL_THEIRS = '22222222-2222-4222-8222-222222222222';
const DEAL_GONE = '33333333-3333-4333-8333-333333333333';
const TITLE_RECEIVABLE = '44444444-4444-4444-8444-444444444444';
const TITLE_PAYABLE = '55555555-5555-4555-8555-555555555555';
const SALE_MINE = '66666666-6666-4666-8666-666666666666';
const SALE_THEIRS = '77777777-7777-4777-8777-777777777777';
const OPPORTUNITY_MINE = '88888888-8888-4888-8888-888888888888';
const OPPORTUNITY_THEIRS = '99999999-9999-4999-8999-999999999999';
const TITLE_GONE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOCUMENT_RECEIVABLE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DOCUMENT_PAYABLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const receivablesOnly: EffectiveAccess = {
  profileId: 'p', profileName: 'Só a receber', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }],
};

type Captured = { table: unknown; condition?: unknown };

/** Banco falso: devolve as linhas da tabela; o serviço tem de filtrar o que pediu (como no Postgres). */
function fakeDatabase(rows: Map<unknown, Array<Record<string, unknown>>>, captured: Captured[] = []): DatabaseService {
  const transaction = {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          captured.push({ table, condition });
          return { orderBy: () => ({ limit: () => ({ execute: async () => rows.get(table) ?? [] }) }) };
        },
      }),
    }),
  };
  return { withTenantScope: async (_scope: unknown, callback: (tx: unknown) => unknown) => callback(transaction) } as unknown as DatabaseService;
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 10, minute));
// Retrato como o gatilho grava de verdade: sem ownerId e sem direction.
const activity = (id: string, resource: string, recordId: string, title: string, minute: number, actorId = 'dono-1') => ({
  id, resource, recordId, action: 'updated', snapshot: { title, status: 'aberto' }, actorId, occurredAt: at(minute),
});

const rows = new Map<unknown, Array<Record<string, unknown>>>([
  [workspaceActivityEvents, [
    activity('a1', 'deals', DEAL_MINE, 'Meu negócio antigo', 1, seller),
    activity('a2', 'deals', DEAL_THEIRS, 'Negócio do colega', 2, colleague),
    activity('a3', 'deals', DEAL_GONE, 'Negócio apagado de vez', 3, seller),
    activity('a4', 'finance', TITLE_RECEIVABLE, 'Parcela 1 da venda 12', 4),
    activity('a5', 'finance', TITLE_PAYABLE, 'Aluguel de dezembro', 5),
  ]],
  [workspaceRecords, [
    { id: DEAL_MINE, resource: 'deals', data: { title: 'Meu negócio antigo', ownerId: seller } },
    { id: DEAL_THEIRS, resource: 'deals', data: { title: 'Negócio do colega', ownerId: colleague } },
    // F3-C4: o JSON antigo dos títulos (que diria o contrário) não é lido.
    { id: TITLE_RECEIVABLE, resource: 'finance', data: { direction: 'pagar', ownerId: colleague } },
    { id: TITLE_PAYABLE, resource: 'finance', data: { direction: 'receber', ownerId: seller } },
  ]],
  [finInstallments, [
    { id: TITLE_RECEIVABLE, documentId: DOCUMENT_RECEIVABLE, ownerId: seller, expectedBankAccountId: null },
    { id: TITLE_PAYABLE, documentId: DOCUMENT_PAYABLE, ownerId: 'dono-1', expectedBankAccountId: null },
  ]],
  [finDocuments, [{ id: DOCUMENT_RECEIVABLE, direction: 'receber' }, { id: DOCUMENT_PAYABLE, direction: 'pagar' }]],
  [finAllocations, [{ documentId: DOCUMENT_RECEIVABLE, costCenterId: null }, { documentId: DOCUMENT_PAYABLE, costCenterId: null }]],
  [salesDocumentEvents, [
    { id: 'e1', documentId: SALE_MINE, fromStatus: null, toStatus: 'confirmada', createdBy: seller, createdAt: at(6) },
    { id: 'e2', documentId: SALE_THEIRS, fromStatus: null, toStatus: 'confirmada', createdBy: colleague, createdAt: at(7) },
  ]],
  [salesDocuments, [
    { id: SALE_MINE, kind: 'venda', number: 12, status: 'confirmada', ownerId: seller },
    { id: SALE_THEIRS, kind: 'venda', number: 13, status: 'confirmada', ownerId: colleague },
  ]],
  [crmStageHistory, [
    { id: 'h1', opportunityId: OPPORTUNITY_MINE, toStatus: 'aberta', createdBy: seller, createdAt: at(8) },
    { id: 'h2', opportunityId: OPPORTUNITY_THEIRS, toStatus: 'ganha', createdBy: colleague, createdAt: at(9) },
  ]],
  [crmOpportunities, [
    { id: OPPORTUNITY_MINE, title: 'Minha oportunidade', ownerId: seller, status: 'aberta', deletedAt: null },
    { id: OPPORTUNITY_THEIRS, title: 'Oportunidade do colega', ownerId: colleague, status: 'ganha', deletedAt: null },
  ]],
]);

describe('F2-H6: linha do tempo respeita "só os seus" e a direção do financeiro', () => {
  it('vendedor "só os seus": vê as próprias vendas e oportunidades, com ownerId; nada de colega nem negócio antigo', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor(seller, presetAccess('vendedor')));
    // F3-A1: o vendedor vê contas a receber "só as suas" — a parcela da própria venda aparece; a conta a
    // pagar e o que é de colega, não.
    expect(events.map((event) => [event.resource, event.recordId])).toEqual([
      ['opportunities', OPPORTUNITY_MINE],
      ['sales', SALE_MINE],
      ['finance', TITLE_RECEIVABLE],
    ]);
    expect(events.map((event) => event.recordId)).not.toContain(TITLE_PAYABLE);
    expect(JSON.stringify(events)).not.toMatch(/negócio antigo|deals/u);
    for (const event of events) expect(event.ownerId).toBe(seller);
    expect(events.find((event) => event.resource === 'sales')).toEqual(expect.objectContaining({
      id: 'sales:e1', title: 'Venda nº 12', status: 'confirmada', actorId: seller,
    }));
    expect(events.find((event) => event.resource === 'opportunities')).toEqual(expect.objectContaining({
      id: 'opportunity:h1', title: 'Minha oportunidade', status: 'aberta',
    }));
    expect(JSON.stringify(events)).not.toMatch(/colega|vendedor-2|Aluguel|apagado/u);
  });

  it('perfil só "a receber": vê o recebível com direction e ownerId; não vê pagável, venda nem negócio', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(rows, captured));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor('financeiro-1', receivablesOnly));
    expect(events).toEqual([expect.objectContaining({
      resource: 'finance', recordId: TITLE_RECEIVABLE, direction: 'receber', ownerId: seller, title: 'Parcela 1 da venda 12',
    })]);
    expect(JSON.stringify(events)).not.toMatch(/Aluguel|pagar/u);
    // Sem ver vendas, as consultas do domínio de vendas e do funil nem rodam.
    expect(captured.some(({ table }) => table === salesDocumentEvents || table === crmStageHistory)).toBe(false);
  });

  it('financeiro com as duas direções vê os dois títulos, cada um com a sua direção', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, { resource: 'finance' }, operationalVisibilityFor('financeiro-1', presetAccess('financeiro')));
    expect(events.map((event) => [event.recordId, event.direction])).toEqual([[TITLE_PAYABLE, 'pagar'], [TITLE_RECEIVABLE, 'receber']]);
  });

  it('o dono vê tudo do domínio novo e do financeiro (negócio antigo não) e cada evento diz o dono', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor('dono-1', presetAccess('dono')));
    expect(events).toHaveLength(6);
    const owners = Object.fromEntries(events.map((event) => [event.recordId, event.ownerId]));
    expect(owners).toEqual({
      [OPPORTUNITY_THEIRS]: colleague, [OPPORTUNITY_MINE]: seller, [SALE_THEIRS]: colleague, [SALE_MINE]: seller,
      [TITLE_PAYABLE]: 'dono-1', [TITLE_RECEIVABLE]: seller,
    });
  });

  it('registro de origem apagado de vez: volta ao retrato e quem não vê as duas direções não vê (falha fechada)', async () => {
    // O banco falso não aplica o WHERE: só o evento do registro filtrado (o Postgres faz isso na integração).
    // F2-I2: o exemplo era um negócio antigo; agora é um título do financeiro que sumiu (retrato sem direção).
    const only = new Map(rows);
    only.set(workspaceActivityEvents, [activity('a9', 'finance', TITLE_GONE, 'Título apagado de vez', 9)]);
    const service = new OperationalIntelligenceService(fakeDatabase(only));
    const events = await service.timeline(scope, 100, { resource: 'finance', recordId: TITLE_GONE }, operationalVisibilityFor('financeiro-1', receivablesOnly));
    expect(events).toEqual([]);
    // O dono vê o evento, sem dono conhecido.
    const forOwner = await service.timeline(scope, 100, { resource: 'finance', recordId: TITLE_GONE }, operationalVisibilityFor('dono-1', presetAccess('dono')));
    expect(forOwner.map((event) => [event.recordId, event.ownerId])).toEqual([[TITLE_GONE, undefined]]);
  });

  it('filtrar pela venda do colega não devolve nada (sem oráculo); pela própria, só os eventos dela', async () => {
    // O banco falso não aplica o WHERE: cada consulta recebe só as linhas do registro filtrado.
    const filtered = (documentId: string | null, opportunityId: string | null) => {
      const only = new Map(rows);
      only.set(salesDocumentEvents, rows.get(salesDocumentEvents)!.filter((row) => row.documentId === documentId));
      only.set(crmStageHistory, rows.get(crmStageHistory)!.filter((row) => row.opportunityId === opportunityId));
      only.set(workspaceActivityEvents, []);
      return new OperationalIntelligenceService(fakeDatabase(only));
    };
    const visibility = operationalVisibilityFor(seller, presetAccess('vendedor'));
    expect(await filtered(SALE_THEIRS, null).timeline(scope, 100, { resource: 'sales', recordId: SALE_THEIRS }, visibility)).toEqual([]);
    const mine = await filtered(SALE_MINE, null).timeline(scope, 100, { resource: 'sales', recordId: SALE_MINE }, visibility);
    expect(mine.map((event) => event.id)).toEqual(['sales:e1']);
    expect(await filtered(null, OPPORTUNITY_THEIRS).timeline(scope, 100, { resource: 'opportunities', recordId: OPPORTUNITY_THEIRS }, visibility)).toEqual([]);
  });

  it('as consultas de origem (registro, venda, oportunidade) ficam presas ao inquilino e à empresa e aos ids dos eventos', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(rows, captured));
    await service.timeline(scope, 100, {}, operationalVisibilityFor('dono-1', presetAccess('dono')));
    const dialect = new PgDialect();
    for (const table of [finInstallments, salesDocuments, crmOpportunities, salesDocumentEvents, crmStageHistory]) {
      const entries = captured.filter((entry) => entry.table === table);
      expect(entries).toHaveLength(1);
      const query = dialect.sqlToQuery(entries[0]!.condition as SQL);
      expect(query.sql).toMatch(/tenant_id.*company_id/u);
      expect(query.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId]));
    }
    const lookup = (table: unknown) => dialect.sqlToQuery(captured.find((entry) => entry.table === table)!.condition as SQL);
    expect(lookup(salesDocuments).params).toEqual(expect.arrayContaining([SALE_MINE, SALE_THEIRS]));
    expect(lookup(salesDocuments).sql).toMatch(/deleted_at.*is null/iu);
    expect(lookup(crmOpportunities).params).toEqual(expect.arrayContaining([OPPORTUNITY_MINE, OPPORTUNITY_THEIRS]));
    expect(lookup(crmOpportunities).sql).toMatch(/deleted_at.*is null/iu);
    // F3-C4: o título antigo decide pela parcela do razão (mesmo id); o JSON antigo não é lido.
    expect(lookup(finInstallments).params).toEqual(expect.arrayContaining([TITLE_RECEIVABLE, TITLE_PAYABLE]));
    expect(lookup(finDocuments).params).toEqual(expect.arrayContaining([DOCUMENT_RECEIVABLE, DOCUMENT_PAYABLE]));
    // F2-I2: o registro antigo (negócio) nem é lido — e nenhum registro de workspace precisou ser lido aqui.
    expect(captured.some((entry) => entry.table === workspaceRecords)).toBe(false);
    for (const id of [DEAL_MINE, DEAL_THEIRS, DEAL_GONE]) expect(lookup(finInstallments).params).not.toContain(id);
  });

  it('venda ou oportunidade que não existe mais (ou apagada) não aparece nem para o dono', async () => {
    const orphanRows = new Map<unknown, Array<Record<string, unknown>>>([
      [salesDocumentEvents, [{ id: 'e9', documentId: SALE_THEIRS, toStatus: 'confirmada', createdBy: colleague, createdAt: at(1) }]],
      [salesDocuments, []],
      [crmStageHistory, [{ id: 'h9', opportunityId: OPPORTUNITY_THEIRS, toStatus: 'aberta', createdBy: colleague, createdAt: at(2) }]],
      [crmOpportunities, [{ id: OPPORTUNITY_THEIRS, title: 'Apagada', ownerId: colleague, status: 'aberta', deletedAt: at(0) }]],
    ]);
    const service = new OperationalIntelligenceService(fakeDatabase(orphanRows));
    expect(await service.timeline(scope, 100, {}, operationalVisibilityFor('dono-1', presetAccess('dono')))).toEqual([]);
  });
});
