import { describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { HttpMethod } from './helpers/access-members.js';

/*
 * F1-FIX14: inventário de TODAS as rotas da API e de como cada uma decide o acesso
 * (api/src/access-control/route-access-inventory.ts).
 *   1. Toda rota registrada tem uma decisão explícita; rota nova de negócio sem decisão faz este
 *      teste falhar (é preciso dizer o recurso/ação ou o motivo para não ter perfil).
 *   2. Nenhuma entrada sobra sem rota.
 *   3. Sonda: um gerente (RBAC com leitura e escrita) com perfil VAZIO (nenhuma concessão) chama
 *      cada rota marcada `profile`. `deny` tem de dar 403 ACCESS_*; `record` 403 ACCESS_* ou 404;
 *      `filter` nunca 5xx (o conteúdo filtrado é provado nos testes de cada rota).
 */
function registeredRoutes(routes: ReadonlyArray<{ method: string; path: string }>): string[] {
  return [...new Set(routes.filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS').map((route) => `${route.method} ${route.path}`))].sort();
}

const uuid = '44444444-4444-4444-8444-444444444444';
const PARAM_VALUES: Record<string, string> = {
  toolName: 'tasks.create', templateKey: 'cobranca', channel: 'web_chat', kind: 'pdf', resource: 'contacts',
};

function concreteUrl(path: string): string {
  return path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? uuid);
}

describe('F1-FIX14: inventário de rotas × decisão de acesso', () => {
  it('toda rota registrada tem decisão explícita e nenhuma decisão sobra sem rota', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      const registered = registeredRoutes(context.app.routePolicyInventory);
      const declared = Object.keys(ROUTE_ACCESS_INVENTORY).sort();
      expect(registered.filter((route) => !declared.includes(route)), 'rotas sem decisão no inventário').toEqual([]);
      // Rotas internas só existem com a rede interna ligada (INTERNAL_*); fora delas nada sobra.
      expect(declared.filter((route) => !registered.includes(route) && !route.includes(' /api/internal/')), 'decisões sem rota registrada').toEqual([]);
      // Toda decisão sem perfil explica o motivo; toda decisão com perfil diz o que confere.
      for (const [route, decision] of Object.entries(ROUTE_ACCESS_INVENTORY)) {
        if (decision.kind === 'profile') expect(decision.checks.length > 0 || Boolean(decision.note), route).toBe(true);
        else expect(decision.reason.length, route).toBeGreaterThan(10);
      }
    } finally {
      await context.close();
    }
  });

  it('perfil vazio: rotas que decidem pelo perfil negam (403 ACCESS_*) ou não devolvem dado', async () => {
    // Junção O4: o inventário passou de 300 rotas sondadas por perfil; o limite global por IP (300/min no app de teste)
    // responderia 429 às últimas. O limite não é o que este teste prova.
    const context = await buildTestApp({ RATE_LIMIT_MAX: '2000' }, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      ...accessTestMemberData(),
    });
    try {
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
      // Sem banco no app de teste: registros vazios (quem decide pelo registro devolve 404).
      vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue(undefined);
      vi.spyOn(context.app.workspaceRecords, 'list').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
      vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
      const problems: string[] = [];
      let probed = 0;
      for (const [route, decision] of Object.entries(ROUTE_ACCESS_INVENTORY)) {
        if (decision.kind !== 'profile') continue;
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: concreteUrl(path), ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
        probed += 1;
        const code = errorCode(response.body) ?? '';
        const accessDenied = response.statusCode === 403 && code.startsWith('ACCESS_');
        const label = `${route} → ${response.statusCode} ${code}`;
        if (decision.probe === 'deny' && !accessDenied) problems.push(`${label} (esperado 403 ACCESS_*)`);
        if (decision.probe === 'record' && !accessDenied && response.statusCode !== 404) problems.push(`${label} (esperado 403 ACCESS_* ou 404)`);
        if (decision.probe === 'filter' && (response.statusCode >= 500 || (response.statusCode === 403 && !accessDenied))) problems.push(`${label} (esperado lista filtrada ou 403 ACCESS_*)`);
      }
      expect(problems).toEqual([]);
      expect(probed).toBeGreaterThan(200);
    } finally {
      await context.close();
    }
    // JUNCAO-W3A: mais de 300 chamadas em série num teste só. Sozinho leva perto de 1,2 s, igual antes e depois da API v1 (F7-C2); com a máquina
    // cheia passou dos 20 s gerais. O limite maior é pela carga, não por lentidão de rota.
  }, 60_000);
});
