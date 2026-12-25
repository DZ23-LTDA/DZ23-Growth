import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F6-FIX-EXPORTA (J2-D24): os pedidos que a tela do relatório personalizado passou a fazer, com o MESMO corpo do teste dela
 * (`src/features/reports/personalizado-exportar-e-agendar.test.tsx`), contra as rotas de exportação e o serviço de envios. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const DEF = '/api/reports/definitions';
const COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MENSAL = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { from: '2025-11-01', to: '2026-12-21' } };
const DATAS_DA_TELA = { preset: 'personalizado', from: '2025-11-01', to: '2026-12-21' };

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

let definitions: InMemoryDefinitionsRepository;
let context: Awaited<ReturnType<typeof buildTestApp>>;
const send = (actor: AccessTestMember, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });

beforeEach(async () => {
  definitions = new InMemoryDefinitionsRepository();
  const tx = { execute: async () => ({ rows: [{ valor_parcelas: '123456', linhas: '1' }] }) } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: NOW }) };
  const storage = { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/x' };
  context = await buildTestApp({}, {
    ...accessTestMemberData(),
    reportsBuilder: { definitions, now: () => NOW, moduleEnabled: async () => true, executor },
    reportsExports: { backend: new InMemoryReportExportBackend(), storage, executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async () => true },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await context.close();
});

async function criar(): Promise<string> {
  const response = await send('dono-1', 'POST', DEF, { name: 'Mensal SINTETICO', definition: MENSAL });
  expect(response.statusCode).toBe(201);
  return (response.json() as { data: { definition: { id: string } } }).data.definition.id;
}

describe('F6-FIX-EXPORTA: o que a tela do personalizado pede', () => {
  it('período de mais de 366 dias que a tela mostra: só exporta com granularity=mes, que a tela manda', async () => {
    const id = await criar();
    const query = new URLSearchParams({ format: 'csv', ...DATAS_DA_TELA });
    const sem = await send('dono-1', 'GET', `${DEF}/${id}/export?${query.toString()}`);
    expect(sem.statusCode).toBe(422);
    expect(errorCode(sem.body)).toBe('REPORT_PERIOD_TOO_LONG');
    query.set('granularity', 'mes');
    const com = await send('dono-1', 'GET', `${DEF}/${id}/export?${query.toString()}`);
    expect(com.statusCode).toBe(200);
    expect(com.headers['content-disposition']).toContain('personalizado-2025-11-01-a-2026-12-21.csv');
  });

  it('editado com a tela aberta: na hora sai a versão atual (a tela confere e descarta); em segundo plano sai a versão pedida', async () => {
    const id = await criar();
    expect((await send('dono-1', 'PATCH', `${DEF}/${id}`, { expectedVersion: 1, name: 'Mensal SINTETICO 2' })).statusCode).toBe(200);
    const lida = await send('dono-1', 'GET', `${DEF}/${id}`);
    expect((lida.json() as { data: { definition: { version: number } } }).data.definition.version).toBe(2);
    const pedido = await send('dono-1', 'POST', '/api/reports/exports', {
      source: { kind: 'personalizado', definitionId: id, definitionVersion: 1 }, format: 'csv', filters: { ...DATAS_DA_TELA, granularity: 'mes' }, idempotencyKey: 'chave-sintetica-0001',
    });
    expect(pedido.statusCode).toBe(202);
    expect((pedido.json() as { data: { export: unknown } }).data.export).toMatchObject({ sourceKind: 'personalizado', definitionId: id, definitionVersion: 1, status: 'pendente' });
  });

  it('agendar: o serviço de envios aceita o corpo da tela, prende a versão atual, espera autorização e só fica ativo depois dela', async () => {
    const id = await criar();
    const backend = new InMemoryReportScheduleBackend();
    backend.setMember(COMPANY, 'dono-1', { name: 'Dono SINTETICO', email: 'dono@empresa.test', userActive: true });
    const service = new ReportScheduleService<unknown>({
      backend, reports: [], clock: () => NOW, moduleEnabled: async () => true,
      definitions: definitionExportResolver({ repository: definitions, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
    });
    const ctx = (member: AccessTestMember) => ({
      scope: reportScopeOf({ ...COMPANY, actorId: member, access: preset(member), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }),
      audit: { sink: { record: async () => undefined }, request: { id: 'req-SINTETICO' } },
    });
    const body = {
      name: 'Personalizado da semana SINTETICO', source: { kind: 'personalizado', definitionId: id }, format: 'csv', filters: { preset: 'mes_atual' },
      frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: ['dono-1'], idempotencyKey: 'chave-sintetica-0002',
    };
    const { schedule } = await service.create(ctx('dono-1'), body);
    expect(schedule).toMatchObject({ status: 'aguardando_autorizacao', nextOccurrenceAt: null, source: { kind: 'personalizado', definitionId: id, definitionVersion: 1 } });
    // Privado do dono: quem não enxerga o relatório também não o agenda.
    await expect(service.create(ctx('financeiro-1'), body)).rejects.toMatchObject({ code: 'REPORT_NOT_FOUND' });
    const { previewHash, resumo } = await service.authorizationPreview(ctx('dono-1'), schedule.id);
    expect(resumo.fonte).toMatchObject({ kind: 'personalizado', titulo: 'Mensal SINTETICO' });
    expect((await service.authorize(ctx('dono-1'), schedule.id, { previewHash })).schedule).toMatchObject({ status: 'ativo' });
  });
});
