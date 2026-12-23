import { describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { EXPORT_MAX_ATTEMPTS, ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';

import type { z } from 'zod';
import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportScope } from '../api/src/reports/engine/index.js';
import type { DefinitionExportResolver, ReportExportStorage, RequesterAccess } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * FIX-F6-W4 (leitura própria, pontos 1 e 2):
 * - download: o arquivo foi gerado com o acesso de quem pediu NAQUELA hora; quem baixa precisa ter hoje um acesso que cubra
 *   aquele (ações de ver e aprovar, "só os seus", unidades, centros de custo e contas). Antes só o acesso ao relatório era
 *   conferido: quem perdeu uma unidade ou um centro, ou um administrador sem a unidade, baixava as linhas que não vê;
 * - rotina: falha passageira ao achar a fonte não condena o pedido; pedido que derruba ou falha sempre para depois de
 *   EXPORT_MAX_ATTEMPTS tentativas; pedido que falhou não deixa arquivo órfão; a janela de 15 min conta da hora em que o
 *   pedido foi pego, não do começo da rodada.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const A = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-a-SINTETICO' };
const U1 = '9b2d7e10-1111-4c4c-8d8d-0000000000a1';
const U2 = '9b2d7e10-1111-4c4c-8d8d-0000000000b2';
const CC1 = '5e5e5e5e-cccc-4ccc-8ccc-0000000000c1';
const CC2 = '5e5e5e5e-cccc-4ccc-8ccc-0000000000c2';
const DEFINICAO = '3f1c9a52-6a43-4f6e-9a3c-0000000000d1';
const DEZEMBRO = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31' };
const FONTE = { kind: 'biblioteca', reportKey: 'sintetico_vendas' } as const;

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_valor', label: 'Valor SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] },
  formula: 'Σ valor SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource: 'sales', action: 'view' }],
  estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
let execucoes = 0;

const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; valor: number }> = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    execucoes += 1;
    return buildReportResult(ctx, {
      reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: f.period, columns: [{ key: 'valor', label: 'Valor (R$)', kind: 'centavos', metricKey: 'sintetico_valor' }],
      rows: [{ id: '1', valor: 1000 }], page: { page: f.page, pageSize: f.pageSize, total: 1 }, totals: { valor: 1000 }, reconciliation: [],
      metrics: ['sintetico_valor'], limitations: ['Dados SINTETICOS.'],
    }, lookup);
  },
};

const grant = (resource: AccessGrant['resource'], actions: AccessGrant['actions'], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });
const perfil = (grants: AccessGrant[], scopes: Partial<EffectiveAccess['scopes']> = {}): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all', ...scopes },
});
function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((item) => ({ resource: item.resource, actions: [...item.actions], ownOnly: item.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const GERENTE = [grant('reports', ['view']), grant('sales', ['view'])];

const escopo = (actorId: string, access: EffectiveAccess, units: string[] = []): ReportScope =>
  reportScopeOf({ ...A, actorId, access, memberBusinessUnitIds: units, timeZone: 'America/Sao_Paulo', now: NOW });

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  fora = false;
  async putObject(input: { key: string; body: Uint8Array }) {
    if (this.fora) throw new Error('armazenamento SINTETICO fora do ar');
    this.objects.set(input.key, input.body);
  }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

const executor: ReportReadExecutor = {
  run: async (_input, work) => work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: NOW }),
};

function montar(options: { definitions?: DefinitionExportResolver; elapsedMs?: () => number } = {}) {
  execucoes = 0;
  const estado = { now: NOW, trilhaFora: false, membro: { access: perfil(GERENTE), businessUnitIds: [] } as RequesterAccess | null };
  const events: AuditEvent[] = [];
  const sink: AuditSink = {
    async record(_request, event) {
      if (estado.trilhaFora) throw new Error('trilha SINTETICA fora do ar');
      events.push(structuredClone(event));
    },
  };
  const backend = new InMemoryReportExportBackend();
  const storage = new MemoriaArmazenamento();
  const service = new ReportExportService({
    backend, storage, executor, reports: [RELATORIO as unknown as AnyLibraryReport], metricLookup: lookup, clock: () => estado.now, ...options,
  });
  const audit = { sink, request: { id: 'req-SINTETICO' } };
  const ctx = (scope: ReportScope) => ({ scope, audit });
  const rodada = (limit?: number) => service.generatePending({
    scope: { ...A, timeZone: 'America/Sao_Paulo' }, now: estado.now, audit, requesterAccess: async () => estado.membro, ...(limit === undefined ? {} : { limit }),
  });
  const passar = (minutes: number) => { estado.now = new Date(estado.now.getTime() + minutes * 60_000); };
  const falha = (work: Promise<unknown>) => work.then(() => { throw new Error('deveria ter sido recusado (SINTETICO)'); }, (error: unknown) => error as { code?: string; statusCode?: number; message: string });
  return { estado, events, backend, storage, service, ctx, rodada, passar, falha };
}

describe('FIX-F6-W4: baixar exige um acesso que cubra o de quando o arquivo foi gerado', () => {
  it('quem pediu perdeu uma unidade depois → 403 ACCESS_SCOPE_DENIED com a próxima ação; com a unidade de volta, baixa', async () => {
    const { service, ctx, falha, events } = montar();
    const out = await service.exportNow(ctx(escopo('u-1', perfil(GERENTE), [U1, U2])), FONTE, DEZEMBRO, 'csv');
    const error = await falha(service.download(ctx(escopo('u-1', perfil(GERENTE), [U1])), out.export.id));
    expect(error).toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
    expect(error.message).toMatch(/Exporte o relatório de novo/u);
    expect(events.some((event) => event.action === 'reports.export.downloaded')).toBe(false);
    await expect(service.download(ctx(escopo('u-1', perfil(GERENTE), [U2, U1])), out.export.id)).resolves.toMatchObject({ expiresInSeconds: 300 });
  });

  it('administrador (autorizar) sem a unidade de quem pediu → 403; com a unidade → baixa; o dono baixa qualquer uma', async () => {
    const { service, ctx, falha } = montar();
    const daGerente = await service.exportNow(ctx(escopo('u-1', perfil(GERENTE), [U1])), FONTE, DEZEMBRO, 'csv');
    expect(await falha(service.download(ctx(escopo('admin', preset('administrador'))), daGerente.export.id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
    await expect(service.download(ctx(escopo('admin', preset('administrador'), [U1])), daGerente.export.id)).resolves.toBeDefined();
    await expect(service.download(ctx(escopo('dono', preset('dono'))), daGerente.export.id)).resolves.toBeDefined();
    // O dono vê todas as unidades: o arquivo dele não serve para quem vê só uma lista.
    const doDono = await service.exportNow(ctx(escopo('dono', preset('dono'))), FONTE, DEZEMBRO, 'csv');
    expect(await falha(service.download(ctx(escopo('admin', preset('administrador'), [U1])), doDono.export.id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED' });
  });

  it('centro de custo, conta, "só os seus" e ver custo (aprovar) também contam', async () => {
    const financeiro = [...GERENTE, grant('finance_receivables', ['view']), grant('inventory', ['view', 'approve'])];
    const { service, ctx, falha } = montar();
    const out = await service.exportNow(ctx(escopo('u-1', perfil(financeiro, { costCenterIds: [CC1, CC2] }))), FONTE, DEZEMBRO, 'csv');
    const baixar = (access: EffectiveAccess) => service.download(ctx(escopo('u-1', access)), out.export.id);
    for (const [nome, menor] of [
      ['centro', perfil(financeiro, { costCenterIds: [CC1] })],
      ['conta', perfil(financeiro, { costCenterIds: [CC1, CC2], bankAccountIds: [] })],
      ['só os seus', perfil([grant('reports', ['view']), grant('sales', ['view'], true), ...financeiro.slice(2)], { costCenterIds: [CC1, CC2] })],
      ['aprovar', perfil([...GERENTE, grant('finance_receivables', ['view']), grant('inventory', ['view'])], { costCenterIds: [CC1, CC2] })],
    ] as const) expect(await falha(baixar(menor)), nome).toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
    // Ação que não mostra dado (criar) não muda o arquivo; acesso maior também baixa.
    await expect(baixar(perfil(financeiro, { costCenterIds: 'all' }))).resolves.toBeDefined();
  });

  it('"só os seus" dos dois lados: a própria pessoa baixa; outra pessoa com o mesmo perfil e autorizar, não', async () => {
    const soSeus = [grant('reports', ['view', 'approve']), grant('sales', ['view'], true)];
    const { service, ctx, falha } = montar();
    const out = await service.exportNow(ctx(escopo('u-1', perfil(soSeus))), FONTE, DEZEMBRO, 'csv');
    await expect(service.download(ctx(escopo('u-1', perfil(soSeus))), out.export.id)).resolves.toBeDefined();
    expect(await falha(service.download(ctx(escopo('u-2', perfil(soSeus))), out.export.id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED' });
  });

  it('em segundo plano vale o acesso da hora da GERAÇÃO; arquivo antigo sem o recorte gravado só o dono baixa', async () => {
    const { service, ctx, falha, rodada, estado, backend } = montar();
    const pedido = await service.requestExport(ctx(escopo('u-1', perfil(GERENTE), [U1])), { source: FONTE, query: DEZEMBRO, format: 'csv' });
    estado.membro = { access: perfil(GERENTE), businessUnitIds: [U1, U2] };
    expect(await rodada()).toMatchObject({ processed: 1 });
    expect(await falha(service.download(ctx(escopo('u-1', perfil(GERENTE), [U1])), pedido.export.id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED' });
    await expect(service.download(ctx(escopo('u-1', perfil(GERENTE), [U1, U2])), pedido.export.id)).resolves.toBeDefined();
    const antigo = backend.seed({ ...A, requestedBy: 'u-1', reportKey: 'sintetico_vendas', status: 'pronto' });
    expect(await falha(service.download(ctx(escopo('u-1', perfil(GERENTE))), antigo.id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED' });
    await expect(service.download(ctx(escopo('dono', preset('dono'))), antigo.id)).resolves.toBeDefined();
  });

  it('o recorte de acesso não sai na API nem na trilha', async () => {
    const { service, ctx, events } = montar();
    const scope = escopo('u-1', perfil(GERENTE), [U1]);
    const out = await service.exportNow(ctx(scope), FONTE, DEZEMBRO, 'csv');
    expect(out.export).not.toHaveProperty('accessScope');
    expect(JSON.stringify([await service.list(ctx(scope)), await service.get(ctx(scope), out.export.id), events])).not.toContain(U1);
  });
});

describe('FIX-F6-W4: a rotina não condena por falha passageira nem prende para sempre', () => {
  const bancoFora = Object.assign(new Error('conexão SINTETICA perdida'), { code: 'ECONNRESET' });
  const personalizado = { kind: 'personalizado', definitionId: DEFINICAO } as const;

  it('banco fora ao abrir a definição → continua para nova tentativa e depois gera; definição apagada → SOURCE_GONE', async () => {
    let modo: 'ok' | 'fora' | 'apagada' = 'ok';
    const definitions: DefinitionExportResolver = async () => {
      if (modo === 'fora') throw bancoFora;
      return modo === 'apagada' ? null : { report: RELATORIO as unknown as AnyLibraryReport, definitionVersion: 1 };
    };
    const { service, ctx, rodada, passar, falha } = montar({ definitions });
    const dona = ctx(escopo('u-1', perfil(GERENTE)));
    const pedido = await service.requestExport(dona, { source: personalizado, query: DEZEMBRO, format: 'csv' });
    modo = 'fora';
    expect(await rodada()).toMatchObject({ processed: 0, failed: 1, retried: 1 });
    expect((await service.get(dona, pedido.export.id)).export.status).toBe('gerando');
    modo = 'ok';
    passar(16);
    expect(await rodada()).toMatchObject({ processed: 1 });
    // No download, a mesma falha passageira não vira "sem acesso".
    modo = 'fora';
    expect(await falha(service.download(dona, pedido.export.id))).toBe(bancoFora);
    modo = 'ok';
    const outro = await service.requestExport(dona, { source: personalizado, query: DEZEMBRO, format: 'xlsx' });
    modo = 'apagada';
    expect(await rodada()).toMatchObject({ failed: 1, retried: 0, codes: ['REPORT_EXPORT_SOURCE_GONE'] });
    expect((await service.get(dona, outro.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_SOURCE_GONE' });
  });

  it('falha que nunca passa: depois de EXPORT_MAX_ATTEMPTS tentativas → falhou REPORT_EXPORT_DESISTIU, com trilha', async () => {
    const { service, ctx, rodada, passar, storage, events } = montar();
    const dona = ctx(escopo('u-1', perfil(GERENTE)));
    const pedido = await service.requestExport(dona, { source: FONTE, query: DEZEMBRO, format: 'csv' });
    storage.fora = true;
    for (let attempt = 1; attempt < EXPORT_MAX_ATTEMPTS; attempt += 1) {
      expect(await rodada(), `tentativa ${attempt}`).toMatchObject({ failed: 1, retried: 1 });
      passar(16);
    }
    expect(await rodada()).toMatchObject({ failed: 1, retried: 0, codes: ['REPORT_EXPORT_DESISTIU'] });
    expect((await service.get(dona, pedido.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_DESISTIU' });
    expect(events.at(-1)).toMatchObject({ action: 'reports.export.failed', after: { errorCode: 'REPORT_EXPORT_DESISTIU' } });
    passar(16);
    expect(await rodada()).toMatchObject({ processed: 0, failed: 0 });
  });

  it('pedido que derruba o processo no meio volta a ser pego, e para de voltar no teto (sem executar o relatório de novo)', async () => {
    const { service, ctx, rodada, passar, backend, estado } = montar();
    const dona = ctx(escopo('u-1', perfil(GERENTE)));
    const pedido = await service.requestExport(dona, { source: FONTE, query: DEZEMBRO, format: 'csv' });
    // Queda SINTETICA: o pedido é pego e ninguém o termina.
    const cair = () => backend.transaction(A, (tx) => backend.repository.claimNext(tx, A, { now: estado.now, staleBefore: new Date(estado.now.getTime() - 15 * 60_000), actor: 'worker-caiu' }));
    for (let attempt = 0; attempt < EXPORT_MAX_ATTEMPTS; attempt += 1) {
      expect((await cair())?.id).toBe(pedido.export.id);
      passar(16);
    }
    expect(await rodada()).toMatchObject({ failed: 1, retried: 0, codes: ['REPORT_EXPORT_DESISTIU'] });
    expect(execucoes).toBe(0);
    expect((await service.get(dona, pedido.export.id)).export.status).toBe('falhou');
  });

  it('arquivo guardado de uma tentativa que não fechou é apagado quando o pedido falha de vez', async () => {
    const { service, ctx, rodada, passar, storage, estado } = montar();
    await service.requestExport(ctx(escopo('u-1', perfil(GERENTE))), { source: FONTE, query: DEZEMBRO, format: 'csv' });
    estado.trilhaFora = true;
    expect(await rodada()).toMatchObject({ retried: 1 });
    expect(storage.objects.size).toBe(1);
    estado.trilhaFora = false;
    estado.membro = null;
    passar(16);
    expect(await rodada()).toMatchObject({ codes: ['REPORT_EXPORT_SEM_ACESSO'] });
    expect(storage.objects.size).toBe(0);
  });

  it('a janela de 15 min conta da hora em que o pedido foi pego, não do começo da rodada', async () => {
    let decorrido = 0;
    const { service, ctx, rodada, backend } = montar({ elapsedMs: () => decorrido });
    const dona = ctx(escopo('u-1', perfil(GERENTE)));
    const pedido = await service.requestExport(dona, { source: FONTE, query: DEZEMBRO, format: 'csv' });
    const original = backend.repository.claimNext.bind(backend.repository);
    const pegos: string[] = [];
    backend.repository.claimNext = async (tx, scope, input) => { pegos.push(input.now.toISOString()); decorrido += 20 * 60_000; return original(tx, scope, input); };
    await rodada();
    expect(pegos).toEqual(['2026-12-21T15:00:00.000Z', '2026-12-21T15:20:00.000Z']);
    expect((await service.get(dona, pedido.export.id)).export.status).toBe('pronto');
  });
});
