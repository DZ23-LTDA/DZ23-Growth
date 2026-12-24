import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { ReportBuilderServiceError, ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { ReportBuilderError } from '../api/src/reports/builder/dataset.types.js';
import { reportScopeOf } from '../api/src/reports/engine/index.js';
import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CONSTRUTOR_METRICS } from '../api/src/reports/catalog/metrics/construtor.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { AuditEvent } from '../api/src/audit-trail/audit-trail.service.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportActor } from '../api/src/reports/builder/definitions.service.js';
import type { ReportReadExecutor, ReportScope } from '../api/src/reports/engine/index.js';

/*
 * F6-D1 (REQ-F6-010, REQ-F6-011, REQ-F6-013, REQ-F6-036; ADR-0009 §2.6 e §2.7): definições versionadas do construtor —
 * serviço sobre o repositório em memória (o Postgres está em `f6-construtor.integration.test.ts`). Dados SINTETICOS.
 *   - criar grava a versão 1 JUNTO com a definição (exportação e agendamento apontam para a versão — aviso da B1);
 *   - criar aceita idempotencyKey: mesma chave + mesmo corpo → replayed; outro corpo → 409 REPORT_IDEMPOTENCY_CONFLICT;
 *   - "só os seus" vale para editar e arquivar (reportOwnOnly do motor); abrir o que a empresa compartilhou NÃO passa o dono;
 *   - só dono e administrador compartilham (R-F6-01), com prévia + previewHash (mudou → 409 REPORT_PREVIEW_STALE);
 *   - PATCH com expectedVersion velho → 409 REPORT_CONCURRENT_UPDATE; cada edição grava uma versão nova;
 *   - trilha reports.definition.* na MESMA transação (falhou a trilha → nada gravado).
 */

const NOW = new Date('2026-12-21T15:00:00.000Z');
const A = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-A-SINTETICO' };
const B = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-B-SINTETICO' };
const CHAVE = 'chave-idem-SINTETICO-0001';

function preset(key: keyof typeof PRESET_PROFILES): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const custom = (grants: EffectiveAccess['grants']): EffectiveAccess => ({ profileId: 'custom', profileName: 'Perfil SINTETICO', isOwner: false, grants,
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });

function scopeOf(actorId: string, access: EffectiveAccess, company = A): ReportScope {
  return reportScopeOf({ ...company, actorId, access, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
}

const DONO = scopeOf('u-dono', preset('dono'));
const ADMIN = scopeOf('u-admin', preset('administrador'));
const FIN = scopeOf('u-fin', preset('financeiro'));
const FIN2 = scopeOf('u-fin2', preset('financeiro'));
const CONTADOR = scopeOf('u-contador', preset('contador'));
/** Só contas a receber (sem contas a pagar) e relatórios: ver. */
const SO_RECEBER = scopeOf('u-receber', custom([{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]));
const DONO_B = scopeOf('u-dono', preset('dono'), B);

const TITULOS = { dataset: 'titulos_financeiros', dimensions: ['direcao'], measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };
const VENDAS = { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido', 'quantidade_itens'], period: { from: '2026-12-01', to: '2026-12-21' } };

function fixture(options: { failAudit?: boolean; executor?: ReportReadExecutor } = {}) {
  const repository = new InMemoryDefinitionsRepository();
  const events: Array<{ event: AuditEvent; tx: unknown }> = [];
  let ids = 0;
  const service = new ReportDefinitionsService({
    repository, now: () => NOW, newId: () => `00000000-0000-4000-8000-${String(ids += 1).padStart(12, '0')}`,
    ...(options.executor ? { run: { executor: options.executor } } : {}),
  });
  const actor = (scope: ReportScope): ReportActor => ({
    scope,
    audit: async (event, tx) => {
      if (options.failAudit) throw new Error('trilha SINTETICA fora do ar');
      events.push({ event, tx });
    },
  });
  return { repository, service, events, actor };
}

async function failure(run: () => Promise<unknown>): Promise<{ code: string; statusCode: number; details?: unknown }> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ReportBuilderServiceError || error instanceof ReportBuilderError) return error;
    const shaped = error as { code?: string; statusCode?: number };
    if (typeof shaped?.code === 'string' && typeof shaped.statusCode === 'number') return { code: shaped.code, statusCode: shaped.statusCode };
    throw error;
  }
  throw new Error('deveria ter sido recusado (SINTETICO)');
}

describe('F6-D1: criar definição', () => {
  it('grava a versão 1 JUNTO com a definição, privada, com o dono = quem criou; trilha reports.definition.created na mesma transação', async () => {
    const { service, repository, events, actor } = fixture();
    const result = await service.create(actor(FIN), { name: 'Parcelas por direção SINTETICO', definition: TITULOS });
    expect(result.replayed).toBe(false);
    expect(result.definition).toMatchObject({ name: 'Parcelas por direção SINTETICO', dataset: 'titulos_financeiros', version: 1, visibility: 'privada', ownerId: 'u-fin', isMine: true });
    const versions = repository.versionsOf(A, result.definition.id);
    expect(versions.map((version) => [version.version, version.datasetKey])).toEqual([[1, 'titulos_financeiros']]);
    expect(versions[0]!.definition).toEqual(result.definition.definition);
    expect(events.map(({ event }) => event.action)).toEqual(['reports.definition.created']);
    expect(events[0]!.event).toMatchObject({ resource: 'report_definitions', recordId: result.definition.id, actorId: 'u-fin', scope: A });
    // a trilha recebeu a MESMA transação da escrita
    expect(events[0]!.tx).toBe(repository.lastTransaction);
  });

  it('a definição guardada é a normalizada pelo zod (padrões preenchidos), nunca o texto cru', async () => {
    const { service, actor } = fixture();
    const result = await service.create(actor(DONO), { name: 'Vendas por produto SINTETICO', definition: VENDAS });
    expect(result.definition.definition).toEqual({ ...VENDAS, filters: [], sort: [], comparison: 'nenhuma' });
  });

  it('mesma idempotencyKey e mesmo corpo → replayed (nada novo); outro corpo → 409 REPORT_IDEMPOTENCY_CONFLICT', async () => {
    const { service, repository, events, actor } = fixture();
    const body = { name: 'Parcelas SINTETICO', definition: TITULOS, idempotencyKey: CHAVE };
    const first = await service.create(actor(FIN), body);
    const again = await service.create(actor(FIN), body);
    expect(again).toMatchObject({ replayed: true, definition: { id: first.definition.id, version: 1 } });
    expect(repository.count(A)).toBe(1);
    expect(events).toHaveLength(1);
    const conflict = await failure(() => service.create(actor(FIN), { ...body, name: 'Outro nome SINTETICO' }));
    expect(conflict).toMatchObject({ code: 'REPORT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // a chave é de quem pediu: outra pessoa com a mesma chave cria a sua
    const other = await service.create(actor(FIN2), body);
    expect(other.replayed).toBe(false);
    expect(other.definition.id).not.toBe(first.definition.id);
  });

  it('chave fora de 16–128 → 400; nome repetido do mesmo dono → 409 REPORT_NAME_TAKEN', async () => {
    const { service, actor } = fixture();
    expect(await failure(() => service.create(actor(FIN), { name: 'X SINTETICO', definition: TITULOS, idempotencyKey: 'curta' })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
    await service.create(actor(FIN), { name: 'Parcelas SINTETICO', definition: TITULOS });
    expect(await failure(() => service.create(actor(FIN), { name: 'parcelas sintetico', definition: TITULOS })))
      .toMatchObject({ code: 'REPORT_NAME_TAKEN', statusCode: 409 });
  });

  it('o acesso ao conjunto decide ANTES da definição (403 REPORT_DATASET_DENIED, mesmo com definição inválida); definição inválida de quem tem acesso → 400', async () => {
    const { service, actor } = fixture();
    // financeiro não tem vendas
    expect(await failure(() => service.create(actor(FIN), { name: 'V SINTETICO', definition: { ...VENDAS, dimensions: ['produto; DROP TABLE x'] } })))
      .toMatchObject({ code: 'REPORT_DATASET_DENIED', statusCode: 403 });
    expect(await failure(() => service.create(actor(DONO), { name: 'V SINTETICO', definition: { ...VENDAS, dimensions: ['produto; DROP TABLE x'] } })))
      .toMatchObject({ code: 'REPORT_DEFINITION_INVALID', statusCode: 400 });
    expect(await failure(() => service.create(actor(DONO), { name: 'V SINTETICO', definition: { ...VENDAS, dataset: 'nao_existe' } })))
      .toMatchObject({ code: 'REPORT_DEFINITION_INVALID', statusCode: 400 });
    expect(await failure(() => service.create(actor(DONO), { name: 'V SINTETICO', definition: VENDAS, extra: 1 })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
  });

  it('trilha falhou → nada gravado (tudo ou nada)', async () => {
    const { service, repository, actor } = fixture({ failAudit: true });
    await expect(service.create(actor(FIN), { name: 'P SINTETICO', definition: TITULOS })).rejects.toThrow(/trilha SINTETICA/u);
    expect(repository.count(A)).toBe(0);
    expect(repository.versionCount(A)).toBe(0);
  });
});

describe('F6-D1: abrir, listar e "só os seus"', () => {
  it('lista: as próprias (privadas e compartilhadas) + as compartilhadas com a empresa; privada alheia fica de fora', async () => {
    const { service, actor } = fixture();
    const privadaFin = await service.create(actor(FIN), { name: 'Privada do financeiro SINTETICO', definition: TITULOS });
    const doDono = await service.create(actor(DONO), { name: 'Do dono SINTETICO', definition: TITULOS });
    const preview = await service.sharePreview(DONO, doDono.definition.id);
    await service.share(actor(DONO), doDono.definition.id, { previewHash: preview.previewHash });
    const lista = await service.list(FIN2);
    expect(lista.map((item) => item.name)).toEqual(['Do dono SINTETICO']);
    expect((await service.list(FIN)).map((item) => item.name).sort()).toEqual(['Do dono SINTETICO', 'Privada do financeiro SINTETICO']);
    // abrir a privada alheia → 404 igual ao inexistente
    expect(await failure(() => service.get(FIN2, privadaFin.definition.id))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    expect(await failure(() => service.get(FIN2, '00000000-0000-4000-8000-999999999999'))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    // a compartilhada abre para quem tem relatórios "só os seus" (o dono do item NÃO entra na checagem de abrir)
    expect(await service.get(FIN2, doDono.definition.id)).toMatchObject({ id: doDono.definition.id, visibility: 'empresa', isMine: false });
  });

  it('definição de outra empresa → 404 (mesmo para o dono do inquilino)', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(DONO), { name: 'Da A SINTETICO', definition: TITULOS });
    expect(await failure(() => service.get(DONO_B, created.definition.id))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    expect(await service.list(DONO_B)).toEqual([]);
  });

  it('editar e arquivar: "só os seus" — o financeiro não mexe na definição da empresa que não é dele (403 ACCESS_OWN_ONLY); o administrador mexe', async () => {
    const { service, actor } = fixture();
    const doDono = await service.create(actor(DONO), { name: 'Do dono SINTETICO', definition: TITULOS });
    await service.share(actor(DONO), doDono.definition.id, { previewHash: (await service.sharePreview(DONO, doDono.definition.id)).previewHash });
    expect(await failure(() => service.edit(actor(FIN), doDono.definition.id, { expectedVersion: 1, name: 'Tentativa SINTETICO' })))
      .toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await failure(() => service.archive(actor(CONTADOR), doDono.definition.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    const editada = await service.edit(actor(ADMIN), doDono.definition.id, { expectedVersion: 1, name: 'Renomeada pelo admin SINTETICO' });
    expect(editada.definition).toMatchObject({ name: 'Renomeada pelo admin SINTETICO', version: 2 });
  });

  it('o financeiro edita e arquiva as próprias; arquivar de novo devolve o mesmo (replayed); arquivada some da lista e abre como 404', async () => {
    const { service, events, actor } = fixture();
    const created = await service.create(actor(FIN), { name: 'Minha SINTETICO', definition: TITULOS });
    const first = await service.archive(actor(FIN), created.definition.id);
    expect(first.replayed).toBe(false);
    expect(first.definition.archivedAt).toBe(NOW.toISOString());
    expect((await service.archive(actor(FIN), created.definition.id)).replayed).toBe(true);
    expect(await service.list(FIN)).toEqual([]);
    expect(await failure(() => service.get(FIN, created.definition.id))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND' });
    expect(events.map(({ event }) => event.action)).toEqual(['reports.definition.created', 'reports.definition.archived']);
  });
});

describe('F6-D1: editar (versões e concorrência)', () => {
  it('cada edição grava a versão nova; expectedVersion velho → 409 REPORT_CONCURRENT_UPDATE sem gravar nada', async () => {
    const { service, repository, events, actor } = fixture();
    const created = await service.create(actor(FIN), { name: 'Parcelas SINTETICO', definition: TITULOS });
    const v2 = await service.edit(actor(FIN), created.definition.id, { expectedVersion: 1, definition: { ...TITULOS, measures: ['valor_parcelas', 'em_aberto'] } });
    expect(v2.definition.version).toBe(2);
    expect(repository.versionsOf(A, created.definition.id).map((version) => [version.version, (version.definition as { measures: string[] }).measures]))
      .toEqual([[1, ['valor_parcelas']], [2, ['valor_parcelas', 'em_aberto']]]);
    expect(await failure(() => service.edit(actor(FIN), created.definition.id, { expectedVersion: 1, name: 'Velha SINTETICO' })))
      .toMatchObject({ code: 'REPORT_CONCURRENT_UPDATE', statusCode: 409 });
    expect(repository.versionsOf(A, created.definition.id)).toHaveLength(2);
    expect(events.map(({ event }) => event.action)).toEqual(['reports.definition.created', 'reports.definition.updated']);
  });

  it('a definição nova é validada com o acesso de quem edita (conjunto sem acesso → 403; inválida → 400); corpo vazio → 400', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(FIN), { name: 'Parcelas SINTETICO', definition: TITULOS });
    expect(await failure(() => service.edit(actor(FIN), created.definition.id, { expectedVersion: 1, definition: VENDAS })))
      .toMatchObject({ code: 'REPORT_DATASET_DENIED', statusCode: 403 });
    expect(await failure(() => service.edit(actor(FIN), created.definition.id, { expectedVersion: 1, definition: { ...TITULOS, measures: [] } })))
      .toMatchObject({ code: 'REPORT_DEFINITION_INVALID', statusCode: 400 });
    expect(await failure(() => service.edit(actor(FIN), created.definition.id, { expectedVersion: 1 })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
  });

  it('editar uma definição compartilhada a devolve para "privada" (o compartilhamento é refeito com prévia nova)', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(DONO), { name: 'Do dono SINTETICO', definition: TITULOS });
    await service.share(actor(DONO), created.definition.id, { previewHash: (await service.sharePreview(DONO, created.definition.id)).previewHash });
    const edited = await service.edit(actor(DONO), created.definition.id, { expectedVersion: 1, description: 'Descrição nova SINTETICO' });
    expect(edited.definition).toMatchObject({ visibility: 'privada', version: 2, description: 'Descrição nova SINTETICO' });
  });
});

describe('F6-D1: compartilhar com a empresa (R-F6-01)', () => {
  it('financeiro e contador não compartilham (403 ACCESS_OWN_ONLY), nem a própria definição', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(FIN), { name: 'Minha SINTETICO', definition: TITULOS });
    expect(await failure(() => service.sharePreview(FIN, created.definition.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await failure(() => service.share(actor(FIN), created.definition.id, { previewHash: 'a'.repeat(64) })))
      .toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await failure(() => service.sharePreview(CONTADOR, created.definition.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
  });

  it('exige previewHash; mudou a definição depois da prévia → 409 REPORT_PREVIEW_STALE; repetir depois de compartilhada → replayed', async () => {
    const { service, events, actor } = fixture();
    const created = await service.create(actor(ADMIN), { name: 'Do admin SINTETICO', definition: TITULOS });
    const preview = await service.sharePreview(ADMIN, created.definition.id);
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.preview).toMatchObject({ definitionId: created.definition.id, version: 1, name: 'Do admin SINTETICO', dataset: 'titulos_financeiros', audience: 'empresa' });
    await service.edit(actor(ADMIN), created.definition.id, { expectedVersion: 1, name: 'Mudou depois da prévia SINTETICO' });
    expect(await failure(() => service.share(actor(ADMIN), created.definition.id, { previewHash: preview.previewHash })))
      .toMatchObject({ code: 'REPORT_PREVIEW_STALE', statusCode: 409 });
    expect(await failure(() => service.share(actor(ADMIN), created.definition.id, { previewHash: 'nao-e-hash' })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
    const fresh = await service.sharePreview(ADMIN, created.definition.id);
    const shared = await service.share(actor(ADMIN), created.definition.id, { previewHash: fresh.previewHash });
    expect(shared).toMatchObject({ replayed: false, definition: { visibility: 'empresa', version: 2 } });
    expect((await service.share(actor(ADMIN), created.definition.id, { previewHash: fresh.previewHash })).replayed).toBe(true);
    expect(events.map(({ event }) => event.action)).toEqual(['reports.definition.created', 'reports.definition.updated', 'reports.definition.shared']);
    expect(events[2]!.event.after).toMatchObject({ visibility: 'empresa', previewHash: fresh.previewHash, version: 2 });
  });

  it('administrador compartilha a definição privada de outra pessoa (edit sem "só os seus")', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(FIN), { name: 'Do financeiro SINTETICO', definition: TITULOS });
    const preview = await service.sharePreview(ADMIN, created.definition.id);
    const shared = await service.share(actor(ADMIN), created.definition.id, { previewHash: preview.previewHash });
    expect(shared.definition).toMatchObject({ visibility: 'empresa', ownerId: 'u-fin' });
  });
});

describe('F6-D1: executar (com o acesso de quem abre)', () => {
  it('definição da empresa sobre titulos_financeiros aberta por quem não vê contas a pagar → 403 REPORT_DATASET_DENIED (antes de abrir transação)', async () => {
    let transactions = 0;
    const executor: ReportReadExecutor = { async run() { transactions += 1; throw new Error('não devia abrir transação'); } };
    const { service, actor } = fixture({ executor });
    const created = await service.create(actor(DONO), { name: 'Parcelas SINTETICO', definition: { ...TITULOS, dimensions: [] } });
    await service.share(actor(DONO), created.definition.id, { previewHash: (await service.sharePreview(DONO, created.definition.id)).previewHash });
    expect(await failure(() => service.run(SO_RECEBER, created.definition.id, {}))).toMatchObject({ code: 'REPORT_DATASET_DENIED', statusCode: 403 });
    expect(transactions).toBe(0);
  });

  it('envelope: linhas tipadas, totais do conjunto, conferência soma das linhas × total, comparação pelo período anterior, métricas do catálogo', async () => {
    const calls: Array<{ input: unknown }> = [];
    const answers = [
      // 1) página (agrupada)
      [{ produto: 'Parafuso', faturamento_liquido: '42000', quantidade_itens: '3000' }, { produto: 'Porca', faturamento_liquido: '20000', quantidade_itens: '1000' }],
      // 2) totais do conjunto (sem agrupar)
      [{ faturamento_liquido: '62000', quantidade_itens: '4000' }],
      // 3) totais do período anterior
      [{ faturamento_liquido: '40000', quantidade_itens: '1000' }],
    ];
    const tx = { execute: async () => ({ rows: answers.shift() ?? [] }) } as unknown as DatabaseTransaction;
    const executor: ReportReadExecutor = {
      async run(input, work) {
        calls.push({ input });
        return work({ tx, dataAsOf: new Date('2026-12-21T14:59:00.000Z') });
      },
    };
    const { service, actor } = fixture({ executor });
    const created = await service.create(actor(DONO), { name: 'Vendas SINTETICO', definition: { ...VENDAS, comparison: 'periodo_anterior' } });
    const { report, definition } = await service.run(DONO, created.definition.id, { pageSize: '50' });
    expect(definition).toMatchObject({ id: created.definition.id, version: 1 });
    expect(calls).toHaveLength(1); // UMA transação para página, totais, conferência e comparação
    expect(calls[0]!.input).toMatchObject({ tenantId: A.tenantId, companyId: A.companyId, businessUnitIds: 'all' });
    expect(report.rows).toEqual([
      { produto: 'Parafuso', faturamento_liquido: 42000, quantidade_itens: 3000 },
      { produto: 'Porca', faturamento_liquido: 20000, quantidade_itens: 1000 },
    ]);
    expect(report.totals).toEqual({ faturamento_liquido: 62000, quantidade_itens: 4000 });
    expect(report.page).toEqual({ page: 1, pageSize: 50, total: 2 });
    expect(report.reconciliation).toEqual([expect.objectContaining({ reportCents: 62000, sourceCents: 62000, differenceCents: 0 })]);
    expect(report.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } });
    expect(report.totalsComparison?.faturamento_liquido).toEqual({ currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 });
    expect(report.metrics).toEqual(['vendas_itens_faturamento', 'vendas_itens_quantidade']);
    expect(report.metricBases).toEqual({ vendas_itens_faturamento: 'emissao', vendas_itens_quantidade: 'emissao' });
    expect(report.reportKey).toBe('personalizado');
    expect(report.dataAsOf).toBe('2026-12-21T14:59:00.000Z');
  });

  it('pré-visualizar executa sem salvar nada (a mesma checagem de acesso e de definição)', async () => {
    const answers = [[{ faturamento_liquido: '62000' }], [{ faturamento_liquido: '62000' }], [{ linhas: '1', faturamento_liquido: '62000' }]];
    const tx = { execute: async () => ({ rows: answers.shift() ?? [] }) } as unknown as DatabaseTransaction;
    const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: NOW }) };
    const { service, repository } = fixture({ executor });
    const report = await service.preview(DONO, { definition: { ...VENDAS, dimensions: [], measures: ['faturamento_liquido'] } });
    expect(report.totals).toEqual({ faturamento_liquido: 62000 });
    expect(repository.count(A)).toBe(0);
    expect(await failure(() => service.preview(FIN, { definition: VENDAS }))).toMatchObject({ code: 'REPORT_DATASET_DENIED' });
  });
});

describe('F6-D1: conjuntos que a pessoa pode usar', () => {
  it('só os conjuntos cujo acesso a pessoa tem (o módulo ligado é filtrado na rota)', () => {
    const { service } = fixture();
    expect(service.datasetsFor(DONO).map((dataset) => dataset.key)).toEqual(['vendas_itens', 'titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos', 'contratos']);
    expect(service.datasetsFor(FIN).map((dataset) => dataset.key)).toEqual(['titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos']);
    const vendas = service.datasetsFor(DONO).find((dataset) => dataset.key === 'vendas_itens')!;
    expect(vendas.measures.map((measure) => [measure.key, measure.metricKey, measure.kind])).toEqual([
      ['faturamento_liquido', 'vendas_itens_faturamento', 'centavos'], ['vendas_quantidade', 'vendas_quantidade', 'inteiro'], ['quantidade_itens', 'vendas_itens_quantidade', 'milesimos'],
    ]);
    // nada de SQL na resposta
    expect(JSON.stringify(vendas)).not.toMatch(/SELECT|FROM|public\./u);
  });
});

/*
 * R-F6-08 (PEND-97): as métricas que o construtor usa e que nenhuma tarefa da biblioteca entregou (9 da D1 + o faturamento por item, R-F6-84 e) entram em
 * catalog/metrics/construtor.metrics.ts, com a unidade e a base do CATALOGO_TESTE_B3 e os rótulos do README da B3.
 */
const ESPERADAS: ReadonlyArray<[key: string, label: string, unit: MetricDefinition['unit'], basis: MetricDefinition['basis'], domain: string]> = [
  ['vendas_itens_faturamento', 'Faturamento dos itens vendidos', 'centavos', 'emissao', 'vendas'],
  ['vendas_itens_quantidade', 'Quantidade vendida dos itens', 'milesimos', 'emissao', 'vendas'],
  ['titulos_valor', 'Valor das parcelas', 'centavos', 'competencia', 'financeiro'],
  ['titulos_em_aberto', 'Em aberto das parcelas', 'centavos', 'competencia', 'financeiro'],
  ['titulos_quantidade', 'Quantidade de parcelas', 'contagem', 'competencia', 'financeiro'],
  ['estoque_quantidade_movimentada', 'Quantidade movimentada no estoque', 'milesimos', 'movimento', 'estoque'],
  ['estoque_valor_movimentado', 'Valor movimentado no estoque', 'centavos', 'movimento', 'estoque'],
  ['compras_quantidade_recebida', 'Quantidade de mercadoria que entrou', 'milesimos', 'movimento', 'compras'],
  ['compras_recebimentos_quantidade', 'Entradas de mercadoria confirmadas', 'contagem', 'movimento', 'compras'],
  ['contratos_cobrancas_quantidade', 'Cobranças geradas dos contratos', 'contagem', 'competencia', 'contratos'],
];

const UNIDADE_DA_COLUNA: Record<string, MetricDefinition['unit']> = { centavos: 'centavos', milesimos: 'milesimos', inteiro: 'contagem' };

/** O catálogo real como fica depois da junção (sem duplicar se a linha já tiver entrado). */
function catalogoComConstrutor(): MetricDefinition[] {
  const byKey = new Map<string, MetricDefinition>();
  for (const metric of [...METRIC_CATALOG, ...CONSTRUTOR_METRICS]) byKey.set(metric.key, metric);
  return [...byKey.values()];
}

describe('F6-D1 (R-F6-08): métricas do construtor no catálogo (R-F6-08, PEND-97)', () => {
  it('são exatamente as 10 chaves sem dona, com rótulo, unidade, base e domínio do README da B3', () => {
    expect(CONSTRUTOR_METRICS.map((metric) => [metric.key, metric.label, metric.unit, metric.basis, metric.domain])).toEqual(ESPERADAS.map((item) => [...item]));
    expect(Object.isFrozen(CONSTRUTOR_METRICS)).toBe(true);
  });

  it('passam no validateCatalog sozinhas e junto com o catálogo inteiro (rótulos e chaves sem repetição)', () => {
    expect(validateCatalog(CONSTRUTOR_METRICS)).toEqual([]);
    expect(validateCatalog(catalogoComConstrutor())).toEqual([]);
    const chavesDoCatalogo = new Set(METRIC_CATALOG.map((metric) => metric.key));
    const rotulosDoCatalogo = new Set(METRIC_CATALOG.map((metric) => metric.label));
    for (const metric of CONSTRUTOR_METRICS) {
      // ou ainda não entrou (antes da junção) ou entrou como ESTE objeto (depois da junção)
      if (chavesDoCatalogo.has(metric.key)) expect(METRIC_CATALOG.find((item) => item.key === metric.key)).toBe(metric);
      else expect(rotulosDoCatalogo.has(metric.label)).toBe(false);
    }
  });

  it('cada uma escreve origem, fórmula, atualização em tempo real, limitações e quem a revela; nenhuma é estimativa', () => {
    for (const metric of CONSTRUTOR_METRICS) {
      expect(metric.origin.tables.length, metric.key).toBeGreaterThan(0);
      expect(metric.origin.columns.length, metric.key).toBeGreaterThan(0);
      expect(metric.formula.trim().length, metric.key).toBeGreaterThan(20);
      expect(metric.refresh).toBe('tempo_real_na_consulta');
      expect(metric.limitations.length, metric.key).toBeGreaterThan(0);
      expect(metric.revealedBy.length, metric.key).toBeGreaterThan(0);
      expect(metric.estimate).toBe(false);
    }
  });

  it('toda medida de todo conjunto do construtor aponta para o catálogo real, com a mesma unidade e a base do conjunto', () => {
    const catalogo = new Map(catalogoComConstrutor().map((metric) => [metric.key, metric]));
    for (const dataset of REPORT_DATASETS) {
      for (const measure of dataset.measures) {
        const metric = catalogo.get(measure.metricKey);
        expect(metric, `${dataset.key}.${measure.key} → ${measure.metricKey}`).toBeDefined();
        expect(metric?.unit, `${dataset.key}.${measure.key}`).toBe(UNIDADE_DA_COLUNA[measure.kind]);
        expect(metric?.basis, `${dataset.key}.${measure.key}`).toBe(dataset.periodBasis);
      }
    }
  });
});
