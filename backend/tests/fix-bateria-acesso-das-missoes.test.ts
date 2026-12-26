import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { OnboardingMissionsService, emptyMissionFacts } from '../api/src/onboarding-missions/missions.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerOnboardingMissionsRoutes } from '../api/src/plugins/onboarding-missions.js';
import { MISSION_ACCESS, MISSION_IDS, missionSetFor } from '../shared/src/onboarding-missions.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { BusinessBranch } from '../shared/src/business-branch.js';
import type { MissionId, MissionsResponse } from '../shared/src/onboarding-missions.js';
import '../api/src/plugins/auth.js';

/*
 * FIX-BATERIA, caso 6 (J2-D14): "Primeiros passos" oferecia completar dados, cadastrar cliente e conectar o WhatsApp a quem não pode.
 * Toda missão declara o acesso de quem a recebe; o par é conferido contra a rota que a conclui. Dados SINTETICOS.
 */

/** A rota que conclui cada missão. Missão nova sem linha aqui não compila; sem acesso declarado, reprova. */
const COMPLETED_BY: Readonly<Record<MissionId, string>> = {
  empresa: 'PATCH /api/companies/:id/settings',
  equipe: 'POST /api/users/invitations',
  primeiro_cliente: 'POST /api/parties',
  primeiro_produto: 'POST /api/catalog/items',
  primeiro_servico: 'POST /api/catalog/items',
  primeira_venda_caixa: 'POST /api/pos/v2/sales',
  primeiro_compromisso: 'POST /api/appointments',
  primeira_compra: 'POST /api/purchases/orders',
  whatsapp: 'POST /api/whatsapp/evolution/connect',
  primeiro_orcamento: 'POST /api/sales/documents',
  primeira_venda: 'POST /api/sales/documents',
  conta_bancaria: 'POST /api/finance/bank-accounts',
  extrato_importado: 'POST /api/finance/bank-accounts/:id/statements',
  primeiras_conciliadas: 'POST /api/finance/reconciliation/confirm',
  primeira_cobranca: 'POST /api/finance/installments/:id/charges',
  emissao_notas: 'POST /api/fiscal/v2/certificates',
  primeiro_deposito: 'POST /api/inventory/v2/locations',
  primeira_entrada_compra: 'POST /api/purchases/receipts',
  primeiro_turno_caixa: 'POST /api/pos/v2/shifts',
  primeira_os: 'POST /api/service-orders',
  primeira_visao_relatorio: 'POST /api/reports/views',
};

const BRANCHES = ['comercio', 'servicos', 'industria', 'misto'] as const;
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function missionsFor(input: { grants: readonly Readonly<AccessGrant>[]; role: string; branch?: BusinessBranch }): Promise<MissionsResponse> {
  const service = new OnboardingMissionsService({ repository: {
    loadContext: async () => ({ branch: input.branch ?? 'misto', facts: emptyMissionFacts(), dismissed: [] }),
    setDismissed: async () => {},
  } });
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: 'u-1', role: 'manager', tenantId: 't', companyId: 'c', companyIds: ['c'] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: 'u-1', tenantId: 't', companyId: 'c', tenantRole: input.role, companyRole: input.role, status: 'active', allowedCompanyIds: ['c'], roles: [input.role],
    } as FastifyRequest['membershipContext'];
  });
  const access: EffectiveAccess = {
    profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: false, grants: input.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
  app.decorate('access', { forRequest: async () => access } as unknown as FastifyInstance['access']);
  await registerErrorHandlerPlugin(app);
  await registerOnboardingMissionsRoutes(app, { service });
  const response = await app.inject({ method: 'GET', url: '/api/onboarding/missions' });
  expect(response.statusCode).toBe(200);
  return (response.json() as { data: MissionsResponse }).data;
}

const idsOf = (response: MissionsResponse) => response.missions.map((mission) => mission.id);

describe('acesso declarado de cada missão (J2-D14)', () => {
  it('toda missão tem acesso declarado, e nada além das missões', () => {
    expect(Object.keys(MISSION_ACCESS).sort()).toEqual([...MISSION_IDS].sort());
  });

  it.each(MISSION_IDS)('%s: o par declarado é o que a rota que a conclui exige', (id) => {
    const { resource, action, adminOnly } = MISSION_ACCESS[id];
    const route = ROUTE_ACCESS_INVENTORY[COMPLETED_BY[id]];
    expect(route, COMPLETED_BY[id]).toBeDefined();
    // Convite e WhatsApp são do papel (dono ou administrador), não do perfil; o par é o de abrir a seção.
    if (adminOnly) expect(route!.kind).toBe('role');
    else expect(route!.kind === 'profile' ? route!.checks : []).toContainEqual([resource, action]);
  });
});

describe('cada pessoa recebe só o que pode fazer', () => {
  it.each(MISSION_IDS)('%s: sai para quem tem o acesso, e some sem a ação, sem ver a área ou sem o papel', async (id) => {
    const { resource, action, adminOnly } = MISSION_ACCESS[id];
    const branch = BRANCHES.find((item) => missionSetFor(item).includes(id))!;
    const only = (actions: AccessGrant['actions']) => [{ resource, actions, ownOnly: false }];
    const role = adminOnly ? 'company_admin' : 'operator';
    expect(idsOf(await missionsFor({ grants: only(['view', action]), role, branch }))).toContain(id);
    expect(idsOf(await missionsFor({ grants: [], role, branch }))).toEqual([]);
    if (action !== 'view') {
      expect(idsOf(await missionsFor({ grants: only(['view']), role, branch }))).not.toContain(id);
      expect(idsOf(await missionsFor({ grants: only([action]), role, branch }))).not.toContain(id);
    }
    if (adminOnly) expect(idsOf(await missionsFor({ grants: PRESET_PROFILES.administrador.grants, role: 'operator', branch }))).not.toContain(id);
  });

  it('o progresso do dono e do administrador não muda: todas as do ramo', async () => {
    for (const branch of BRANCHES) {
      const expected = missionSetFor(branch);
      const owner = await missionsFor({ grants: PRESET_PROFILES.dono.grants, role: 'company_owner', branch });
      expect(idsOf(owner), branch).toEqual([...expected]);
      expect(owner.total, branch).toBe(expected.length);
      expect(idsOf(await missionsFor({ grants: PRESET_PROFILES.administrador.grants, role: 'company_admin', branch })), branch).toEqual([...expected]);
    }
  });

  it('conferente (só vê o estoque) não recebe nenhuma: total 0, sem "0 de N"', async () => {
    for (const branch of BRANCHES) {
      expect(await missionsFor({ grants: [{ resource: 'inventory', actions: ['view'], ownOnly: false }], role: 'operator', branch }), branch).toEqual({ missions: [], done: 0, total: 0 });
    }
  });

  it('perfis prontos no ramo misto', async () => {
    const of = async (key: keyof typeof PRESET_PROFILES, role: string) => idsOf(await missionsFor({ grants: PRESET_PROFILES[key].grants, role }));
    expect(await of('operador_caixa', 'operator')).toEqual(['primeira_venda_caixa', 'primeiro_turno_caixa']);
    expect(await of('estoquista', 'operator')).toEqual(['primeiro_deposito', 'primeira_entrada_compra']);
    expect(await of('atendente', 'operator')).toEqual(['primeiro_cliente']);
    expect(await of('somente_leitura', 'viewer')).toEqual(['primeira_visao_relatorio']);
  });
});
