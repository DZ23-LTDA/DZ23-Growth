import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../api/src/access-control/access.types.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F6-H3 (REQ-F6-026, 027, 029 e 030): o PORTÃO de cada rota de relatório e a FONTE de cada relatório e conjunto, sem banco, para o
 * `test:rapido`. O resultado completo (200/403/404 com registro, RLS e dono) está em `f6-isolamento-inquilino.integration.test.ts`.
 *
 *   1. as rotas saem do app montado: rota de `/api/reports` sem linha em PORTAO, ou linha sem rota, reprova; a decisão do fragmento `f6-*` tem de
 *      dizer o mesmo que a linha;
 *   2. perfis prontos e personalizados difíceis × cada rota: 403 do perfil exatamente onde a linha nega, também com consulta e corpo impossíveis;
 *      sem sessão → 401; empresa que não é a da sessão → 403;
 *   3. cada relatório e cada conjunto abre com o acesso da SUA fonte, escrito à mão em FONTES (relatório novo sem linha reprova).
 */
type Alvo = readonly [AccessResource, AccessAction];
/** `todos`: exige todos; `algum`: basta um; `livre`: não nega pelo perfil; `abre`: nega quem não abre nenhum relatório; `ve`: nega quem não vê nada. */
type Portao = { regra: 'todos' | 'algum' | 'livre' | 'abre' | 've'; alvos: readonly Alvo[]; semSoOsSeus?: true };
const exige = (...acoes: AccessAction[]): Portao => ({ regra: 'todos', alvos: acoes.map((acao) => ['reports', acao] as const) });
const empresaInteira = (acao: AccessAction): Portao => ({ ...exige(acao), semSoOsSeus: true });
const LIB = '/api/reports/library';
const DEFS = '/api/reports/definitions';
const VIEWS = '/api/reports/views';
const EXPORTS = '/api/reports/exports';
const ENVIOS = '/api/reports/schedules';

const PORTAO: Readonly<Record<string, Portao>> = {
  [`GET ${LIB}`]: { regra: 'livre', alvos: [['reports', 'view']] },
  [`GET ${LIB}/:key`]: { regra: 'abre', alvos: [['reports', 'view']] },
  [`GET ${LIB}/:key/export`]: exige('view'),
  'GET /api/reports/metrics': { regra: 've', alvos: [['reports', 'view']] },
  'GET /api/reports/metrics/:key': { regra: 've', alvos: [['reports', 'view']] },
  'GET /api/reports/indicators/operational-summary': { regra: 'algum', alvos: [['customers', 'view'], ['sales', 'view'], ['tasks', 'view'], ['products', 'view'], ['inbox', 'view'], ['finance_receivables', 'view'], ['pos', 'view']] },
  'GET /api/reports/indicators/customer-health': { regra: 'todos', alvos: [['customers', 'view'], ['reports', 'view']] },
  'GET /api/reports/datasets': exige('view'),
  [`POST ${DEFS}/preview`]: exige('view'),
  [`POST ${DEFS}`]: exige('create'),
  [`GET ${DEFS}`]: exige('view'),
  [`GET ${DEFS}/:id`]: exige('view'),
  [`PATCH ${DEFS}/:id`]: exige('edit'),
  [`DELETE ${DEFS}/:id`]: exige('delete'),
  [`GET ${DEFS}/:id/run`]: exige('view'),
  [`GET ${DEFS}/:id/export`]: exige('view'),
  [`POST ${DEFS}/:id/share/preview`]: empresaInteira('edit'),
  [`POST ${DEFS}/:id/share`]: empresaInteira('edit'),
  [`GET ${VIEWS}`]: exige('view'),
  [`POST ${VIEWS}`]: exige('view'),
  [`PATCH ${VIEWS}/:id`]: exige('view'),
  [`DELETE ${VIEWS}/:id`]: exige('view'),
  [`GET ${VIEWS}/:id/run`]: exige('view'),
  [`POST ${VIEWS}/:id/share/preview`]: empresaInteira('edit'),
  [`POST ${VIEWS}/:id/share`]: empresaInteira('edit'),
  [`POST ${EXPORTS}`]: exige('view'),
  [`GET ${EXPORTS}`]: exige('view'),
  [`GET ${EXPORTS}/:id`]: exige('view'),
  [`GET ${EXPORTS}/:id/download`]: exige('view'),
  [`POST ${ENVIOS}`]: exige('create'),
  [`GET ${ENVIOS}`]: exige('view'),
  [`GET ${ENVIOS}/:id`]: exige('view'),
  [`PATCH ${ENVIOS}/:id`]: exige('edit'),
  [`DELETE ${ENVIOS}/:id`]: exige('delete'),
  [`POST ${ENVIOS}/:id/authorization/preview`]: empresaInteira('approve'),
  [`POST ${ENVIOS}/:id/authorize`]: empresaInteira('approve'),
  [`POST ${ENVIOS}/:id/pause`]: { regra: 'algum', alvos: [['reports', 'edit'], ['reports', 'approve']] },
  [`POST ${ENVIOS}/:id/resume`]: { regra: 'algum', alvos: [['reports', 'edit'], ['reports', 'approve']] },
  [`GET ${ENVIOS}/:id/deliveries`]: exige('view'),
};
/** Registros de workspace do recurso `reports` (relatórios salvos antigos): o portão é o da F1; o resultado está na integração. */
const ANTIGAS = ['DELETE /api/reports/:id', 'GET /api/reports', 'GET /api/reports/:id', 'PATCH /api/reports/:id', 'POST /api/reports'];

/** Quem abre cada relatório e cada conjunto. `empresa`: a fonte soma a empresa inteira, então "só os seus" não abre. */
type Fonte = { algum: readonly AccessResource[]; todos?: readonly AccessResource[]; empresa?: true; custo?: true };
const FONTES: Readonly<Record<string, Fonte>> = {
  compras: { algum: ['purchases'] },
  cmv: { algum: ['inventory'], empresa: true, custo: true },
  contratos: { algum: ['contracts'] },
  dre_gerencial: { algum: ['reports'], todos: ['finance_receivables', 'finance_payables'], empresa: true },
  fluxo_caixa: { algum: ['finance_receivables', 'finance_payables'], todos: ['bank_accounts'] },
  vendas: { algum: ['sales'] },
  estoque: { algum: ['inventory'], empresa: true },
  movimentacoes_estoque: { algum: ['inventory'], empresa: true },
  indicadores: { algum: ['sales', 'pos', 'inventory', 'finance_receivables', 'finance_payables', 'contracts'], todos: ['reports'] },
  resumo_operacional: { algum: ['customers', 'sales', 'tasks', 'products', 'inbox', 'finance_receivables', 'pos'] },
  contas_do_periodo: { algum: ['finance_receivables', 'finance_payables'] },
  oportunidades: { algum: ['sales'] },
  tarefas: { algum: ['tasks'] },
  catalogo_itens: { algum: ['products'] },
  atendimentos: { algum: ['inbox'] },
  vendas_do_caixa: { algum: ['pos'] },
  'conjunto vendas_itens': { algum: ['sales'] },
  'conjunto titulos_financeiros': { algum: ['finance_receivables', 'finance_payables'] },
  'conjunto movimentos_estoque': { algum: ['inventory'], empresa: true },
  'conjunto compras_recebimentos': { algum: ['purchases'] },
  'conjunto contratos': { algum: ['contracts'] },
};

/* ---------------------------------------------- perfis ---------------------------------------------- */

const acesso = (nome: string, grants: readonly AccessGrant[], isOwner = false): EffectiveAccess => ({
  profileId: `h3:${nome}`, profileName: nome, isOwner, grants: grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const com = (resource: AccessResource, actions: AccessAction[], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });
const TODAS: AccessAction[] = ['view', 'create', 'edit', 'delete', 'approve'];
const PERFIS: ReadonlyArray<readonly [string, EffectiveAccess]> = [
  ...PRESET_PROFILE_KEYS.map((key) => [key, acesso(key, PRESET_PROFILES[key].grants, PRESET_PROFILES[key].isOwner)] as const),
  ['vazio', EMPTY_ACCESS],
  ['só ver relatórios', acesso('ver', [com('reports', ['view'])])],
  ['só criar, sem ver', acesso('criar', [com('reports', ['create'])])],
  ['só autorizar', acesso('autorizar', [com('reports', ['view', 'approve'])])],
  ['autorizar só os seus', acesso('autorizar-seus', [com('reports', TODAS, true)])],
  ['tudo menos relatórios', acesso('sem-relatorios', ACCESS_RESOURCES.filter((resource) => resource !== 'reports').map((resource) => com(resource, [...TODAS])))],
  ['tudo só os seus', acesso('so-os-seus', ACCESS_RESOURCES.map((resource) => com(resource, [...TODAS], true)))],
];
const tem = (perfil: EffectiveAccess, [recurso, acao]: Alvo, semSoOsSeus = false): boolean => perfil.isOwner
  || perfil.grants.some((grant) => grant.resource === recurso && grant.actions.includes(acao) && !(semSoOsSeus && grant.ownOnly));
const abre = (perfil: EffectiveAccess, chave: string): boolean => {
  const { algum, todos = [], empresa = false, custo = false } = FONTES[chave]!;
  // `reports` nunca exige a empresa inteira: ver relatórios é livre (R-F6-09).
  // Conta bancária e estoque são sempre da empresa inteira: "só os seus" ali não abre a fonte.
  const ve = (recurso: AccessResource): boolean => tem(perfil, [recurso, 'view'], recurso === 'bank_accounts' || recurso === 'inventory' || (empresa && recurso !== 'reports'));
  const veCusto = perfil.isOwner || tem(perfil, ['inventory', 'edit']) || tem(perfil, ['purchases', 'view'])
    || (['finance_payables', 'finance_receivables', 'bank_accounts'] as const).some((recurso) => tem(perfil, [recurso, 'view'], true));
  return algum.some(ve) && todos.every(ve) && (!custo || veCusto);
};
/** Nega pelo perfil? */
function nega(perfil: EffectiveAccess, rota: string): boolean {
  const { regra, alvos, semSoOsSeus = false } = PORTAO[rota]!;
  if (regra === 'livre') return false;
  if (regra === 'abre') return !REPORTS_LIBRARY.some((report) => abre(perfil, report.key));
  if (regra === 've') return !perfil.isOwner && !perfil.grants.some((grant) => grant.actions.includes('view'));
  const passa = (alvo: Alvo): boolean => tem(perfil, alvo, semSoOsSeus);
  return regra === 'todos' ? !alvos.every(passa) : !alvos.some(passa);
}

describe('F6-H3: portão das rotas de relatório (app montado, sem banco)', () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>;
  let atual: EffectiveAccess = EMPTY_ACCESS;
  beforeAll(async () => {
    app = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, { billing: cobrancaComPlano('enterprise', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY), ...accessTestMemberData() });
    await app.app.ready();
    vi.spyOn(app.app.access, 'forRequest').mockImplementation(async () => atual);
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
  });
  const comCorpo = (metodo: string): boolean => metodo === 'POST' || metodo === 'PATCH';
  const url = (caminho: string): string => caminho.replace(':id', '44444444-4444-4444-8444-444444444444').replace(':key', caminho.includes('/metrics/') ? 'faturamento' : 'vendas');

  it('toda rota de /api/reports do app tem linha no portão, e nenhuma linha sobra', () => {
    const doApp = [...new Set(app.app.routePolicyInventory.filter((rota) => rota.path.startsWith('/api/reports') && !['HEAD', 'OPTIONS'].includes(rota.method)).map((rota) => `${rota.method} ${rota.path}`))];
    expect(doApp.sort()).toEqual([...Object.keys(PORTAO), ...ANTIGAS].sort());
  });

  it('a decisão do fragmento f6-* pede o mesmo que a linha do portão', () => {
    const dosFragmentos = Object.fromEntries(ROUTE_ACCESS_FRAGMENTS.filter((fragmento) => fragmento.name.startsWith('f6-')).flatMap((fragmento) => Object.entries(fragmento.routes)));
    expect(Object.keys(dosFragmentos).sort()).toEqual(Object.keys(PORTAO).sort());
    for (const [rota, { regra, alvos }] of Object.entries(PORTAO)) {
      const decisao = dosFragmentos[rota]!;
      expect(decisao, rota).toEqual(ROUTE_ACCESS_INVENTORY[rota]);
      expect(decisao.kind === 'profile' ? decisao.checks : decisao.kind, rota).toEqual(alvos);
      // Só a lista da biblioteca deixa o perfil vazio passar.
      expect(decisao.kind === 'profile' && decisao.probe === 'filter', rota).toBe(regra === 'livre');
    }
  });

  it.each(PERFIS)('%s: 403 do perfil exatamente onde a linha nega, mesmo com consulta e corpo impossíveis', async (_nome, perfil) => {
    atual = perfil;
    const problemas: string[] = [];
    for (const rota of Object.keys(PORTAO)) {
      const [method, caminho] = rota.split(' ') as [HttpMethod, string];
      const resposta = await sendAs(app.app, 'admin-1', { method, url: url(caminho), ...(comCorpo(method) ? { payload: {} } : {}) });
      const codigo = errorCode(resposta.body) ?? '';
      const negou = resposta.statusCode === 403 && codigo.startsWith('ACCESS_');
      // Na execução e na exportação, "só os seus" sobre uma fonte da empresa inteira também é 403: aqui o relatório é o de vendas, que não é.
      if (negou !== nega(perfil, rota)) problemas.push(`${rota}: ${resposta.statusCode} ${codigo}`);
      if (!nega(perfil, rota)) continue;
      const torto = await sendAs(app.app, 'admin-1', { method, url: `${url(caminho)}?page=-9&pageSize=abc&from=ontem&campo_h3=1`, ...(comCorpo(method) ? { payload: ['torto'] } : {}) });
      if (torto.statusCode !== 403 || errorCode(torto.body) !== codigo) problemas.push(`${rota}: pedido torto deu ${torto.statusCode} ${errorCode(torto.body) ?? ''} antes do 403`);
    }
    expect(problemas).toEqual([]);
  }, 60_000);

  // FIX-F6-RISCO (R-F6-50): a rota antiga da lista conferia o número da página antes do perfil (400 em vez de 403).
  it('rota antiga GET /api/reports: quem não vê relatórios recebe o 403 do perfil mesmo com consulta impossível', async () => {
    const problemas: string[] = [];
    for (const [nome, perfil] of PERFIS) {
      atual = perfil;
      const certo = await sendAs(app.app, 'admin-1', { method: 'GET', url: '/api/reports?page=1' });
      const torto = await sendAs(app.app, 'admin-1', { method: 'GET', url: '/api/reports?page=-9&pageSize=abc&q=' });
      const outra = await sendAs(app.app, 'admin-1', { method: 'GET', url: '/api/reports?page=-9&companyId=empresa-de-outro' });
      const ve = tem(perfil, ['reports', 'view']);
      // Sem banco neste app, quem passa do portão recebe o erro do banco; o que se confere aqui é o portão.
      if ((certo.statusCode === 403) === ve) problemas.push(`${nome}: pedido certo deu ${certo.statusCode}`);
      if (torto.statusCode !== (ve ? 400 : 403)) problemas.push(`${nome}: pedido torto deu ${torto.statusCode}`);
      if (!ve && errorCode(torto.body) !== errorCode(certo.body)) problemas.push(`${nome}: código ${errorCode(torto.body) ?? ''}`);
      if (outra.statusCode !== 403 || errorCode(outra.body) !== 'WORKSPACE_RECORD_COMPANY_DENIED') problemas.push(`${nome}: outra empresa deu ${outra.statusCode}`);
    }
    expect(problemas).toEqual([]);
  }, 60_000);

  it('sem sessão → 401; empresa que não é a da sessão → 403, em toda rota, até para o dono', async () => {
    atual = acesso('dono', [], true);
    const problemas: string[] = [];
    for (const rota of Object.keys(PORTAO)) {
      const [method, caminho] = rota.split(' ') as [HttpMethod, string];
      const semSessao = await app.app.inject({ method, url: url(caminho), ...(comCorpo(method) ? { payload: {} } : {}) });
      const outra = await sendAs(app.app, 'admin-1', { method, url: `${url(caminho)}?companyId=empresa-de-outro`, ...(comCorpo(method) ? { payload: {} } : {}) });
      if (semSessao.statusCode !== 401) problemas.push(`${rota}: sem sessão ${semSessao.statusCode}`);
      if (outra.statusCode !== 403 || errorCode(outra.body) !== 'WORKSPACE_RECORD_COMPANY_DENIED') problemas.push(`${rota}: outra empresa ${outra.statusCode} ${errorCode(outra.body) ?? ''}`);
    }
    expect(problemas).toEqual([]);
  }, 60_000);
});

describe('F6-H3: cada relatório e cada conjunto abre com o acesso da sua fonte', () => {
  it('todo relatório da biblioteca e todo conjunto do construtor têm a fonte escrita aqui', () => {
    expect(Object.keys(FONTES).sort()).toEqual([...REPORTS_LIBRARY.map((report) => report.key), ...REPORT_DATASETS.map((dataset) => `conjunto ${dataset.key}`)].sort());
  });

  it.each(PERFIS)('%s abre exatamente o que a fonte permite', (_nome, perfil) => {
    const abertos = [...REPORTS_LIBRARY.map((report) => [report.key, report.access] as const), ...REPORT_DATASETS.map((dataset) => [`conjunto ${dataset.key}`, dataset.access] as const)]
      .filter(([, access]) => access('pessoa-h3', perfil).allowed).map(([chave]) => chave);
    expect(abertos.sort()).toEqual(Object.keys(FONTES).filter((chave) => abre(perfil, chave)).sort());
  });
});
