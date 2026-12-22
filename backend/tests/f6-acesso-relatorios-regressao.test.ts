import { describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * FIX-F6-W1 (achado Codex ALTO, presets.ts:119): a F6-A1 deu a financeiro e contador `reports`
 * [view, create, edit, delete] "só os seus" (R-F6-01). O "só os seus" de `reports` vale para as PRÓPRIAS definições,
 * visões, exportações e agendamentos da F6 (plano F6, "significado das ações"; `view` continua livre). Regressão provada
 * pelo portão real (HTTP, perfis prontos de verdade, sem perfil falso):
 *   - DRE (`GET /api/finance/dre`, reports.view + títulos): o portão não olha "só os seus" de reports → continua abrindo;
 *   - registros de workspace que já eram de `reports` antes da F6 — a configuração da saúde do cliente
 *     (`/api/health-score-settings`, uma por empresa, lida pela tela) e os relatórios salvos antigos (`/api/reports`) —
 *     passavam a ser filtrados por dono: financeiro e contador deixavam de ver a configuração da empresa (lista vazia,
 *     403 no detalhe). Antes da F6 eles viam (reports [view], livre).
 * Depois da correção: ver esses registros antigos não depende de "só os seus" (`view` de reports é livre); gravar continua
 * pela regra do registro (financeiro e contador não editam a configuração da empresa nem o relatório de outra pessoa).
 * Dados SINTETICO; empresa e membros do helper de acesso; registros em memória (nenhuma gravação chega ao repositório).
 */
const SETTINGS = {
  recordType: 'health_score_settings',
  weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 },
  overrides: {},
};
const LEGACY_REPORT = { recordType: 'report', name: 'Relatório antigo SINTETICO' };
const SETTINGS_ID = '5e771e60-0000-4000-8000-00000000f6a1';
const REPORT_ID = '5e771e60-0000-4000-8000-00000000f6a2';

type Item = { id: string };
const itemsOf = (body: string): Item[] => (JSON.parse(body) as { data: { items: Item[] } }).data.items;

/** Registro gravado pelo dono (SINTETICO), como o repositório devolveria. */
function stored(resource: string, id: string, data: Record<string, unknown>): WorkspaceRecordData {
  return {
    ...data, id, resource, ownerId: 'dono-1', tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY,
    createdAt: '2026-12-21T12:00:00.000Z', updatedAt: '2026-12-21T12:00:00.000Z',
  } as WorkspaceRecordData;
}

type TestApp = Awaited<ReturnType<typeof buildTestApp>>['app'];

/** App de teste com o portão real (perfis prontos dos membros) e os registros de workspace em memória. */
async function withApp(run: (app: TestApp) => Promise<void>): Promise<void> {
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(),
    ...accessTestMemberData(),
  });
  const records = [stored('health-score-settings', SETTINGS_ID, SETTINGS), stored('reports', REPORT_ID, LEGACY_REPORT)];
  const repository = context.app.workspaceRecords;
  repository.list = vi.fn(async (input) => {
    const items = records.filter((item) => item.resource === input.resource);
    const offset = (input.page - 1) * input.pageSize;
    return { items: items.slice(offset, offset + input.pageSize), total: items.length, page: input.page, pageSize: input.pageSize };
  });
  repository.listAll = vi.fn(async (input) => records.filter((item) => item.resource === input.resource));
  repository.get = vi.fn(async (input) => records.find((item) => item.resource === input.resource && item.id === input.id));
  // As gravações que o teste tenta têm de ser negadas pelo perfil ANTES do repositório.
  const writes = vi.fn(async () => { throw new Error('GRAVOU: o portão deveria ter negado antes do repositório'); });
  repository.create = writes;
  repository.update = writes;
  repository.delete = writes;
  try {
    await context.app.ready();
    await run(context.app);
  } finally {
    await context.close();
  }
  expect(writes).not.toHaveBeenCalled();
}

const LEITORES_ANTES_DA_F6: AccessTestMember[] = ['financeiro-1', 'contador-1', 'leitura-1', 'admin-1'];
const DRE_URL = '/api/finance/dre?from=2026-01&to=2026-03';

describe('FIX-F6-W1: financeiro e contador continuam abrindo o que já abriam antes da F6 (R-F6-01 preservada)', () => {
  it('DRE: o portão de GET /api/finance/dre deixa passar financeiro e contador (reports.view sem registro)', async () => {
    await withApp(async (app) => {
      for (const actor of ['financeiro-1', 'contador-1'] as const) {
        const response = await sendAs(app, actor, { method: 'GET', url: DRE_URL });
        expect(response.statusCode === 403 && (errorCode(response.body) ?? '').startsWith('ACCESS_'), `${actor}: ${response.statusCode} ${response.body}`)
          .toBe(false);
      }
      const vendedor = await sendAs(app, 'vendedor-1', { method: 'GET', url: DRE_URL });
      expect(vendedor.statusCode).toBe(403);
    });
  });

  it('configuração da saúde do cliente (registro de reports da empresa): financeiro e contador veem a do dono, como antes', async () => {
    await withApp(async (app) => {
      for (const actor of LEITORES_ANTES_DA_F6) {
        const list = await sendAs(app, actor, { method: 'GET', url: '/api/health-score-settings?page=1&pageSize=1' });
        expect(list.statusCode, `${actor}: ${list.body}`).toBe(200);
        expect(itemsOf(list.body).map((item) => item.id), actor).toEqual([SETTINGS_ID]);
        const detail = await sendAs(app, actor, { method: 'GET', url: `/api/health-score-settings/${SETTINGS_ID}` });
        expect(detail.statusCode, `${actor}: ${detail.body}`).toBe(200);
      }
      // Gravar continua como antes da F6: financeiro e contador não mudam a configuração da empresa (403, nada gravado).
      for (const actor of ['financeiro-1', 'contador-1'] as const) {
        const patch = await sendAs(app, actor, { method: 'PATCH', url: `/api/health-score-settings/${SETTINGS_ID}`, payload: { overrides: { contato_sintetico: 10 } } });
        expect(patch.statusCode, `${actor}: ${patch.body}`).toBe(403);
        expect(errorCode(patch.body), actor).toMatch(/^ACCESS_/u);
      }
      // Quem nunca teve reports continua sem ver.
      const vendedor = await sendAs(app, 'vendedor-1', { method: 'GET', url: '/api/health-score-settings' });
      expect(vendedor.statusCode).toBe(403);
    });
  });

  it('relatórios salvos antigos (/api/reports, registro de workspace): financeiro e contador continuam vendo os da empresa', async () => {
    await withApp(async (app) => {
      for (const actor of LEITORES_ANTES_DA_F6) {
        const list = await sendAs(app, actor, { method: 'GET', url: '/api/reports' });
        expect(list.statusCode, `${actor}: ${list.body}`).toBe(200);
        expect(itemsOf(list.body).map((item) => item.id), actor).toEqual([REPORT_ID]);
        const detail = await sendAs(app, actor, { method: 'GET', url: `/api/reports/${REPORT_ID}` });
        expect(detail.statusCode, `${actor}: ${detail.body}`).toBe(200);
      }
      // R-F6-01 intacta: financeiro e contador não editam nem arquivam o de outra pessoa ("só os seus" para escrever).
      for (const actor of ['financeiro-1', 'contador-1'] as const) {
        const patch = await sendAs(app, actor, { method: 'PATCH', url: `/api/reports/${REPORT_ID}`, payload: { name: 'Outro nome SINTETICO' } });
        expect(patch.statusCode, `${actor}: ${patch.body}`).toBe(403);
        expect(errorCode(patch.body), actor).toBe('ACCESS_OWN_ONLY');
        const removal = await sendAs(app, actor, { method: 'DELETE', url: `/api/reports/${REPORT_ID}` });
        expect(removal.statusCode, `${actor}: ${removal.body}`).toBe(403);
        expect(errorCode(removal.body), actor).toBe('ACCESS_OWN_ONLY');
      }
    });
  });
});
