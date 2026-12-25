import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { companyLayoutWithOnboarding, companyLayoutWithoutOwner, layoutForPerson, personalLayoutData, personalLayoutExport, type StoredLayout } from '../api/src/workspace-records/personal-layout.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleGetWorkspaceLayout, handleSaveWorkspacePreferences, handleSaveWorkspaceRecents } from '../api/src/routes/workspace-records/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import '../api/src/plugins/auth.js';

/** FIX-J2 (J2-D3 e J2-D10): a regra de quem é dono de cada parte do registro do menu, sem banco. A prova no Postgres está no teste de integração. */
const atalho = (path: string) => ({ id: path, kind: 'page', label: `${path} SINTETICO`, path });
const antigo = (createdBy: string, updatedBy: string, extra: Record<string, unknown> = {}): StoredLayout => ({
  createdBy, updatedBy,
  data: { recordType: 'workspace_layout', layout: { favorites: ['vendas', atalho('/dashboard/vendas')], recents: [atalho('/dashboard/relatorios')], preferences: { recentsLimit: 5, initialOnboarding: { skill: 'Loja' } } }, ...extra },
});

describe('LGPD: exportação e saída da empresa', () => {
  it('exporta só o que é da pessoa: sem cadastro inicial, sem valores padrão e nada quando não há registro dela', () => {
    expect(personalLayoutExport('dona', undefined, antigo('dona', 'dona'))).toEqual({ favorites: [atalho('/dashboard/vendas')], recents: [], preferences: { recentsLimit: 5 } });
    expect(personalLayoutExport('vendedora', undefined, antigo('dona', 'dona'))).toBeUndefined();
    expect(personalLayoutExport('dona', undefined, undefined)).toBeUndefined();
  });

  it('o registro antigo perde os atalhos de quem saiu, e só dela; o cadastro inicial da empresa fica', () => {
    expect(companyLayoutWithoutOwner('dona', antigo('dona', 'dona'))).toEqual({ recordType: 'workspace_layout', atalhosDe: null, layout: { favorites: [], recents: [], preferences: { initialOnboarding: { skill: 'Loja' } } } });
    expect(companyLayoutWithoutOwner('vendedora', antigo('dona', 'dona'))).toBeUndefined();
  });
});

describe('J2-D3: de quem são os atalhos', () => {
  it('registro antigo criado e gravado por último pela dona: os favoritos e preferências são dela; os recentes não passam para ninguém', () => {
    const dona = layoutForPerson('dona', undefined, antigo('dona', 'dona'));
    expect(dona).toMatchObject({ favorites: [atalho('/dashboard/vendas')], recents: [], preferences: { recentsLimit: 5, initialOnboarding: { skill: 'Loja' } } });
    const vendedora = layoutForPerson('vendedora', undefined, antigo('dona', 'dona'));
    expect(vendedora).toMatchObject({ favorites: [], recents: [], preferences: { recentsLimit: 8, initialOnboarding: { skill: 'Loja' } } });
  });

  it('se outra pessoa gravou por último, não dá para saber: começa vazio para as duas', () => {
    for (const person of ['dona', 'vendedora']) expect(layoutForPerson(person, undefined, antigo('dona', 'vendedora'))).toMatchObject({ favorites: [], recents: [] });
  });

  it('com registro próprio, o antigo não entra mais (lista vazia continua vazia)', () => {
    const proprio: StoredLayout = { createdBy: 'dona', updatedBy: 'dona', data: personalLayoutData('dona', layoutForPerson('dona', undefined, undefined), { favorites: [] }) };
    expect(layoutForPerson('dona', proprio, antigo('dona', 'dona')).favorites).toEqual([]);
  });

  it('o cadastro inicial é da empresa: nunca vai para o registro da pessoa, e mudá-lo não apaga de quem eram os atalhos', () => {
    const patch = { preferences: { recentsLimit: 3, initialOnboarding: { skill: 'Oficina' } } };
    const data = personalLayoutData('vendedora', layoutForPerson('vendedora', undefined, antigo('dona', 'dona')), patch);
    expect(JSON.stringify(data)).not.toMatch(/initialOnboarding|relatorios/u);
    const company = companyLayoutWithOnboarding(antigo('dona', 'dona'), patch)!;
    expect(company).toMatchObject({ atalhosDe: 'dona', layout: { preferences: { initialOnboarding: { skill: 'Oficina' } } } });
    expect(layoutForPerson('dona', undefined, { data: company, createdBy: 'dona', updatedBy: 'vendedora' }).favorites).toEqual([atalho('/dashboard/vendas')]);
    expect(companyLayoutWithOnboarding(antigo('dona', 'dona'), { preferences: { initialOnboarding: { skill: 'Loja' } } })).toBeUndefined();
  });

  it('o tamanho é limitado: 200 favoritos e 50 recentes; o que não é atalho sai', () => {
    const many = Array.from({ length: 300 }, (_, index) => atalho(`/dashboard/${index}`));
    const { layout } = personalLayoutData('dona', layoutForPerson('dona', undefined, undefined), { favorites: [...many, JSON.parse('"texto"')], recents: many }) as { layout: { favorites: unknown[]; recents: unknown[] } };
    expect([layout.favorites.length, layout.recents.length]).toEqual([200, 50]);
  });
});

describe('J2-D10: o leitor guarda os seus, sem ganhar outra escrita', () => {
  async function server(companyRole: string) {
    const saves: Array<Record<string, unknown>> = [];
    const app = Fastify();
    const empty = layoutForPerson('u-1', undefined, undefined);
    app.decorateRequest('authenticated', false);
    app.decorateRequest('actor', undefined);
    app.decorateRequest('membershipContext', undefined);
    app.decorate('workspaceRecords', {
      list: async () => ({ items: [], total: 0, page: 1, pageSize: 100 }),
      readLayout: async () => empty,
      saveLayout: async (input: Record<string, unknown>) => { saves.push(input); return empty; },
    } as Partial<FastifyInstance['workspaceRecords']> as FastifyInstance['workspaceRecords']);
    app.addHook('onRequest', async (request) => {
      const role = companyRole === 'viewer' ? 'viewer' : 'operator';
      request.authenticated = true;
      request.actor = { id: 'u-1', role, tenantId: 't', companyId: 'c', companyIds: ['c'] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: 'u-1', tenantId: 't', companyId: 'c', tenantRole: role, companyRole, status: 'active', roles: [role, companyRole], allowedCompanyIds: ['c'], allowedBusinessUnitIds: [],
        tenantMembership: { tenantId: 't', actorId: 'u-1', role, status: 'active' }, companyMembership: { tenantId: 't', companyId: 'c', actorId: 'u-1', role: companyRole, status: 'active' },
      } as Partial<FastifyRequest['membershipContext']> as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(app);
    app.get('/api/workspace', async (request) => handleGetWorkspaceLayout(request, app));
    app.put('/api/workspace/recents', async (request) => handleSaveWorkspaceRecents(request, app));
    app.put('/api/workspace/preferences', async (request) => handleSaveWorkspacePreferences(request, app));
    return { app, saves };
  }

  it.each([['viewer', false], ['operator', true]] as const)('%s: grava os recentes no próprio nome; muda o cadastro inicial da empresa = %s', async (role, canWriteCompany) => {
    const { app, saves } = await server(role);
    expect((await app.inject({ method: 'GET', url: '/api/workspace' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/workspace/recents', payload: [atalho('/dashboard')] })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/workspace/preferences', payload: { recentsLimit: 4 } })).statusCode).toBe(200);
    expect(saves).toEqual([
      { tenantId: 't', companyId: 'c', userId: 'u-1', canWriteCompany, patch: { recents: [atalho('/dashboard')] } },
      { tenantId: 't', companyId: 'c', userId: 'u-1', canWriteCompany, patch: { preferences: { recentsLimit: 4 } } },
    ]);
    await app.close();
  });
});
