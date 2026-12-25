import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InventoryBomService, inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { parseRequest } from '../api/src/reports/builder/definitions.service.js';
import { reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { deriveWorkspaceAutomationEvent } from '../api/src/routes/workspace-records/workspace-records.handlers.js';
import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BATCH_NOW, batchWorld } from './helpers/payment-batches-fixtures.js';

/* FIX-REV-C item 4 (negócio ganho) e item 5 (1B-4, 1B-5 e 1B-7). Dados SINTETICOS. */

const wonBy = (record: Record<string, unknown>) => deriveWorkspaceAutomationEvent({
  resource: 'deals', operation: 'update', previous: { id: 'negocio-1', columnId: 'proposal' }, record: { id: 'negocio-1', ...record },
})?.event === 'deal.won';

describe('FIX-REV-C item 4: negócio ganho pela situação, não pelo nome da etapa', () => {
  it.each([
    [{ status: 'ganha', columnTitle: 'Não ganho' }, true], [{ status: 'perdida', columnTitle: 'Fechado ganho' }, false],
    [{ status: 'perdida', columnId: 'won' }, false], [{ status: 'aberta', stageKind: 'ganha' }, true],
    [{ status: 'aberta', columnTitle: 'Quase ganho' }, false], [{ stageKind: 'perdida', columnTitle: 'Ganho' }, false],
    [{ columnId: 'won' }, true], [{ columnId: 'lost', columnTitle: 'Não ganho' }, false], [{ columnId: 'proposal', columnTitle: 'Proposta ganha destaque' }, false],
  ])('com situação cadastrada: %j → %s', (record, expected) => {
    expect(wonBy(record)).toBe(expected);
  });

  it.each([
    ['Ganho', true], ['Fechado ganho', true], ['Negócio GANHO!', true], ['Ganhos', true], ['Ganhamos', true], ['Closed won', true],
    ['Não ganho', false], ['NAO GANHO', false], ['Nao-ganho', false], ['Negócio não foi ganho', false], ['Not won', false], ['A ganhar', false], ['Ganho ou perdido', false], ['Perdido', false], ['Em negociação', false],
  ])('sem situação cadastrada, vale o nome da etapa: %s → %s', (columnTitle, expected) => {
    expect(wonBy({ columnId: 'coluna-7', columnTitle })).toBe(expected);
  });
});

describe('FIX-REV-C 1B-4: texto que o banco não grava vira pedido inválido', () => {
  const body = z.strictObject({ name: z.string().trim().min(1).max(120), definition: z.record(z.string(), z.unknown()).optional() });
  it.each([
    [{ name: 'Vendas\u0000SINTETICO' }, 'name'], [{ name: 'Vendas \uD800' }, 'name'],
    [{ name: 'Vendas', definition: { filters: [{ value: 'a\u0000b' }] } }, 'definition.filters.0.value'], [{ name: 'Vendas', definition: { 'x\u0000': 1 } }, 'definition'],
  ])('%j → 400 com o campo, sem devolver o texto', (raw, path) => {
    let caught: unknown;
    try { parseRequest(body, raw); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400, details: { issues: [{ path, code: 'invalid_text' }] } });
  });

  it('envio agendado: criar e editar recusam o mesmo texto, antes de tocar no banco', async () => {
    const backend = new InMemoryReportScheduleBackend();
    const service = new ReportScheduleService<unknown>({ backend, reports: [], clock: () => new Date('2026-12-21T15:00:00.000Z') });
    const owner = PRESET_PROFILES.dono;
    const context = {
      scope: reportScopeOf({ tenantId: 'inquilino-SINTETICO', companyId: 'empresa-SINTETICO', actorId: 'dono-1', memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: new Date('2026-12-21T15:00:00.000Z'),
        access: { profileId: 'preset:dono', profileName: owner.name, isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } }),
      audit: { sink: { record: async () => undefined }, request: { id: 'req-SINTETICO' } },
    };
    const refused = { code: 'REPORT_SCHEDULE_REQUEST_INVALID', details: { issues: [{ path: 'name', code: 'invalid_text' }] } };
    await expect(service.create(context, { name: 'Envio\u0000SINTETICO' })).rejects.toMatchObject(refused);
    await expect(service.edit(context, '10000000-0000-4000-8000-000000000001', { expectedVersion: 1, name: 'Envio \uD800' })).rejects.toMatchObject(refused);
  });

  it('texto legítimo com acento, emoji e quebra de linha passa', () => {
    expect(parseRequest(body, { name: 'Vendas de São João \u{1F389}', definition: { note: 'a\nb' } }).name).toBe('Vendas de São João \u{1F389}');
  });
});

describe('FIX-REV-C 1B-5: motivo certo ao negar o CMV', () => {
  const closes: Array<() => Promise<unknown>> = [];
  afterEach(async () => { vi.restoreAllMocks(); while (closes.length) await closes.pop()!(); });

  it.each(['/api/reports/library/cmv', '/api/reports/library/cmv/export?format=csv'])('GET %s: 403 falando do custo, não de conta bancária', async (url) => {
    const context = await buildTestApp({}, accessTestMemberData());
    closes.push(() => context.close());
    const seller = PRESET_PROFILES.vendedor;
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({
      profileId: 'preset:vendedor', profileName: seller.name, isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [...seller.grants.filter((grant) => grant.resource !== 'reports').map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
        { resource: 'reports', actions: ['view'], ownOnly: false }],
    });
    const response = await sendAs(context.app, 'vendedor-1', { method: 'GET', url });
    expect(response.statusCode).toBe(403);
    expect(response.body).toContain('ACCESS_SCOPE_DENIED');
    expect(response.body).toMatch(/custo dos produtos/u);
    expect(response.body).not.toMatch(/conta bancária/u);
  }, 60_000);
});

describe('FIX-REV-C 1B-7: a mesma chave devolve o que já foi criado, mesmo depois do dia', () => {
  it('lote de pagamento: no dia seguinte volta o mesmo lote; chave nova com data passada e corpo diferente são recusados', async () => {
    let now = BATCH_NOW;
    const world = await batchWorld({ now: () => now });
    const installmentId = await world.payable(300_000);
    const request = { bankAccountId: world.account, scheduledFor: '2026-12-03', idempotencyKey: 'lote-virou-dia-1', items: [{ installmentId, method: 'pix_chave' as const, target: 'fornecedor@exemplo.test' }] };
    const first = await world.service.create(world.context('montador'), request);
    now = new Date('2026-12-04T15:00:00.000Z');
    const again = await world.service.create(world.context('montador'), request);
    expect(again).toMatchObject({ replayed: true, detail: { batch: { id: first.detail.batch.id } } });
    await expect(world.service.create(world.context('montador'), { ...request, idempotencyKey: 'lote-virou-dia-2' })).rejects.toMatchObject({ code: 'PAYMENT_BATCH_INPUT_INVALID' });
    await expect(world.service.create(world.context('montador'), { ...request, items: [{ ...request.items[0]!, target: 'outro@exemplo.test' }] })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    // Parcela já paga: repetir a chave continua devolvendo o lote (o valor comparado é o do lote, não o que falta pagar hoje).
    await world.titles.settle(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, { installmentId, paidOn: '2026-12-04',
      bankAccountId: world.account, method: 'pix', source: 'manual', idempotencyKey: 'baixa-virou-dia-1' });
    expect(await world.service.create(world.context('montador'), request)).toMatchObject({ replayed: true, detail: { batch: { id: first.detail.batch.id } } });
    expect((await world.service.list(world.context('montador'), { page: 1, pageSize: 10 })).total).toBe(1);
  });

  it('ficha técnica: no dia seguinte volta a mesma versão; chave nova com início passado é recusada', async () => {
    let today = '2026-12-13';
    const scope = { tenantId: 'inquilino-SINTETICO', companyId: 'empresa-SINTETICO' };
    const [BOLO, FARINHA] = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'] as const;
    const backend = inMemoryProductionBackend(undefined, () => today);
    for (const productId of [BOLO, FARINHA]) backend.memory.seedProduct(scope, { productId, name: `Produto ${productId.slice(-1)} SINTETICO` });
    const service = new InventoryBomService<unknown>(backend);
    const create = (key: string, factor4 = 2_500) => service.createVersion({ scope, actorId: 'estoquista-1', audit: async () => undefined }, BOLO, [{ productId: FARINHA, factor4 }], '2026-12-13', { idempotencyKey: key });
    const first = await create('chave-ficha-virou-dia-0001');
    today = '2026-12-14';
    expect(await create('chave-ficha-virou-dia-0001')).toMatchObject({ replayed: true, bom: { id: first.bom.id, version: 1 } });
    await expect(create('chave-ficha-virou-dia-0001', 9_000)).rejects.toMatchObject({ code: 'BOM_IDEMPOTENCY_CONFLICT' });
    await expect(create('chave-ficha-virou-dia-0002')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    expect(backend.production.allBoms(scope)).toHaveLength(1);
  });
});