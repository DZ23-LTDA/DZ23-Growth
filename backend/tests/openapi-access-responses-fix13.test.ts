import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-FIX13 item 5: a documentação OpenAPI declara os erros que as rotas passaram a devolver.
 *   - 403 ACCESS_ACTION_DENIED em toda rota de negócio que agora decide pelo perfil de acesso;
 *   - 409 ACCESS_PRESET_MISSING em PATCH /api/users/:id/membership.
 * Confere na rota (enrichOpenApiRouteSchema) e no documento gerado pelo app inteiro (o mesmo que
 * `npm run openapi:generate` grava em docs/openapi).
 *
 * F1-FIX15 item 3: a conferência não usa mais a MESMA lista da produção (cega por construção).
 * Um gerente com perfil VAZIO chama cada rota registrada das famílias da FIX13 (estoque,
 * atendimento, PDV, documentos, notas fiscais, WhatsApp); toda rota que de fato nega com 403
 * ACCESS_* tem de estar documentada com o 403. Rota nova que passe a checar o perfil e seja
 * esquecida na documentação faz este teste falhar.
 */
type Operation = { responses?: Record<string, { description?: string }> };

const tenant = 'tenant_1';
const company = 'company-1';
/** F4-FIX-O3: os estabelecimentos (F4-A2) entram na sonda; são cadastro fiscal e negam pelo perfil. */
const FAMILIES = ['/api/inventory/', '/api/inbox/', '/api/pos/', '/api/storage/documents', '/api/documents/', '/api/fiscal/', '/api/whatsapp/', '/api/establishments'];
/**
 * Rotas genéricas de registro (`/api/<recurso>` e `/api/<recurso>/:id`, F1-C3/F1-FIX12):
 * `inventory`, `documents` e `whatsapp` também são recursos de registro e caem no mesmo prefixo.
 * F1-FIX16 item 2: elas deixaram de ficar de fora: a sonda também as cobre (PATCH e DELETE de
 * `/:id` negam com 403 e precisam do 403 declarado).
 */
const PARAM_VALUES: Record<string, string> = { channel: 'web_chat', kind: 'danfe' };
const uuid = '33333333-3333-4333-8333-333333333333';
const EMPTY_ACCESS: EffectiveAccess = { isOwner: false, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

function openApiPath(url: string): string {
  return url.replace(/:([A-Za-z]+)/gu, '{$1}');
}

function concreteUrl(path: string): string {
  return path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? uuid);
}

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('gerente-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('F1-FIX13: OpenAPI declara 403 do perfil e 409 do perfil pronto ausente', () => {
  it('a rota recebe a resposta declarada sem perder o que já tinha', () => {
    const schema = enrichOpenApiRouteSchema({ tags: ['inbox'], summary: 'Lista conversas' }, '/api/inbox/conversations', 'GET');
    expect(schema).toMatchObject({ tags: ['inbox'], summary: 'Lista conversas' });
    expect(JSON.stringify((schema.response as Record<string, unknown>)['403'])).toContain('ACCESS_ACTION_DENIED');
    const membership = enrichOpenApiRouteSchema(undefined, '/api/users/:id/membership', 'PATCH');
    expect(JSON.stringify((membership.response as Record<string, unknown>)['409'])).toContain('ACCESS_PRESET_MISSING');
    // Rota fora da lista não ganha resposta inventada.
    expect(enrichOpenApiRouteSchema({}, '/api/health', 'GET')).not.toHaveProperty('response');
  });

  it('toda rota das famílias da FIX13 que nega pelo perfil está documentada com o 403 (sonda, não a lista)', async () => {
    const context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', tenant, company),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['inventory', 'pos', 'fiscal', 'documents', 'inbox'])),
      usersFallbackData: {
        users: [{ id: 'gerente-1', email: 'gerente-1@exemplo.test', status: 'active' as const, profile: { displayName: 'Gerente' }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' }],
      },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: 'gerente-1', tenantId: tenant, role: 'operator', status: 'active' as const }],
        companyMemberships: [{ actorId: 'gerente-1', tenantId: tenant, companyId: company, role: 'manager', status: 'active' as const }],
      },
    });
    try {
      await context.app.ready();
      // Perfil vazio (nenhuma concessão), RBAC de gerente: quem checa o perfil nega.
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
      const document = context.app.swagger() as { paths: Record<string, Record<string, Operation>> };
      const routes = [...new Set(context.app.routePolicyInventory
        .filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS'
          && FAMILIES.some((prefix) => route.path.startsWith(prefix)))
        .map((route) => `${route.method} ${route.path}`))].sort();
      const authorization = `Bearer ${await managerToken()}`;
      const denying: string[] = [];
      for (const route of routes) {
        const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string];
        const response = await context.app.inject({
          method, url: concreteUrl(path), headers: { authorization, 'idempotency-key': `fix15-openapi-${route.length}-sonda` },
          ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
        });
        const code = (response.json() as { error?: { code?: string } }).error?.code ?? '';
        if (response.statusCode === 403 && code.startsWith('ACCESS_')) denying.push(route);
      }
      // A sonda não pode passar vazia: as famílias da FIX13 têm dezenas de rotas que negam.
      expect(denying.length).toBeGreaterThanOrEqual(80);
      const undocumented = denying.filter((route) => {
        const [method, path] = route.split(' ') as [string, string];
        return !document.paths[openApiPath(path)]?.[method.toLowerCase()]?.responses?.['403']?.description?.includes('ACCESS_ACTION_DENIED');
      });
      expect(undocumented, 'rotas que negam pelo perfil sem 403 na OpenAPI').toEqual([]);
      // E a fonte da documentação não sobra: F2-H5 trocou as listas manuais da FIX13/FIX16 pelo
      // inventário de acesso; toda rota destas famílias marcada `deny` no inventário nega de fato.
      const stale = routes.filter((route) => {
        const decision = ROUTE_ACCESS_INVENTORY[route];
        return decision?.kind === 'profile' && decision.probe === 'deny';
      }).filter((route) => !denying.includes(route));
      expect(stale, 'rotas deny do inventário que não negam pelo perfil').toEqual([]);
      const membership = document.paths['/api/users/{id}/membership']?.patch;
      expect(membership?.responses?.['409']?.description).toContain('ACCESS_PRESET_MISSING');
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  });
});
