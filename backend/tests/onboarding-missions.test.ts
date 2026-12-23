import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_IDS,
  MISSION_SETS,
  isMissionId,
  missionSetFor,
} from '../shared/src/onboarding-missions.js';
import {
  MissionNotFoundError,
  OnboardingMissionsService,
  computeMissions as rawComputeMissions,
  emptyMissionFacts,
} from '../api/src/onboarding-missions/missions.service.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerOnboardingMissionsRoutes } from '../api/src/plugins/onboarding-missions.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type {
  MissionContext,
  MissionFacts,
  MissionScope,
  MissionsRepository,
} from '../api/src/onboarding-missions/missions.service.js';
import type { MissionId, MissionsResponse } from '../shared/src/onboarding-missions.js';
import { InMemoryAccessStore } from './helpers/in-memory-access.repository.js';
import { OWNER_MISSIONS, OwnerMissionsService, computeOwnerMissions as computeMissions } from './helpers/owner-missions.js';
import '../api/src/plugins/auth.js';

/*
 * F1-F2: missões de primeiro uso com progresso real.
 * Aqui sem banco: o cálculo (puro), o serviço com repositório em memória e as rotas por inject.
 * Os fatos de verdade (contato real x demonstração, produto x serviço, venda do PDV, equipe,
 * WhatsApp, RLS entre empresas e a gravação em onboarding_state) estão em
 * onboarding-missions.integration.test.ts.
 */

const TENANT = 'tenant-f2';
const COMPANY_A = 'company-a';

function facts(overrides: Partial<MissionFacts> = {}): MissionFacts {
  return { ...emptyMissionFacts(), ...overrides };
}

function context(overrides: Partial<MissionContext> = {}): MissionContext {
  return { branch: 'comercio', facts: facts(), dismissed: [], ...overrides };
}

const statusOf = (response: MissionsResponse, id: MissionId) => response.missions.find((mission) => mission.id === id)?.status;

describe('conjunto de missões por ramo (F1-F2)', () => {
  it('ids, comuns e conjuntos seguem o plano', () => {
    expect([...MISSION_IDS]).toEqual([
      'empresa', 'equipe', 'primeiro_cliente', 'primeiro_produto', 'primeiro_servico',
      'primeira_venda_caixa', 'primeiro_compromisso', 'primeira_compra', 'whatsapp',
      // F2-I1: no fim, valem a partir da F2.
      'primeiro_orcamento', 'primeira_venda',
      // F3-I8: o caminho do dinheiro, valem a partir da F3.
      'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca',
      // F4-PEND-SRV (I7): configure a emissão de notas, vale a partir da F4.
      'emissao_notas',
      // F5-H3: estoque, compras, caixa e OS, valem a partir da F5.
      'primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os',
      // F6-J1: salvar a primeira visão de relatório, vale a partir da F6 e só para quem vê Relatórios.
      'primeira_visao_relatorio',
    ]);
    expect([...COMMON_MISSIONS]).toEqual(['empresa', 'equipe', 'primeiro_cliente', 'whatsapp']);
    expect([...MISSION_SETS.comercio]).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_venda_caixa', 'primeiro_orcamento', 'primeira_venda', 'primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca', 'emissao_notas', 'primeira_visao_relatorio']);
    expect([...MISSION_SETS.servicos]).toEqual([...COMMON_MISSIONS, 'primeiro_servico', 'primeiro_compromisso', 'primeiro_orcamento', 'primeira_venda', 'primeira_os', 'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca', 'emissao_notas', 'primeira_visao_relatorio']);
    expect([...MISSION_SETS.industria]).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_compra', 'primeira_venda', 'primeiro_deposito', 'primeira_entrada_compra', 'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca', 'emissao_notas', 'primeira_visao_relatorio']);
    expect([...MISSION_SETS.misto]).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeiro_servico', 'primeira_venda_caixa', 'primeiro_orcamento', 'primeira_venda', 'primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os', 'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca', 'emissao_notas', 'primeira_visao_relatorio']);
    // Na F1 (hoje) os conjuntos efetivos são os do plano da F1.
    expect(missionSetFor('comercio', 'F1')).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_venda_caixa']);
    expect(missionSetFor('servicos', 'F1')).toEqual([...COMMON_MISSIONS, 'primeiro_servico', 'primeiro_compromisso']);
    expect(missionSetFor('industria', 'F1')).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_compra']);
    expect(missionSetFor('misto', 'F1')).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeiro_servico', 'primeira_venda_caixa']);
  });

  it('sem ramo confirmado, só as comuns', () => {
    expect(missionSetFor(undefined)).toEqual([...COMMON_MISSIONS]);
  });

  it('nada anunciado sem funcionar: missão de fase futura não entra no conjunto', () => {
    const table = { ...MISSION_AVAILABLE_FROM, whatsapp: 'F3' as const };
    expect(missionSetFor('comercio', 'F1', table)).not.toContain('whatsapp');
    expect(missionSetFor('comercio', 'F3', table)).toContain('whatsapp');
    // F10 vem depois de F9 (comparação por número, não por texto).
    expect(missionSetFor('comercio', 'F9', { ...MISSION_AVAILABLE_FROM, whatsapp: 'F10' })).not.toContain('whatsapp');
    // As 9 missões do plano da F1 valem na F1; as 2 da F2-I1 esperam a virada para a F2; as 4 da F3-I8, a virada para a F3.
    const F2_MISSIONS: readonly string[] = ['primeiro_orcamento', 'primeira_venda'];
    const F3_MISSIONS: readonly string[] = ['conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca'];
    const F5_MISSIONS: readonly string[] = ['primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os'];
    for (const id of MISSION_IDS) expect(MISSION_AVAILABLE_FROM[id]).toBe(id === 'primeira_visao_relatorio' ? 'F6' : id === 'emissao_notas' ? 'F4' : F5_MISSIONS.includes(id) ? 'F5' : F2_MISSIONS.includes(id) ? 'F2' : F3_MISSIONS.includes(id) ? 'F3' : 'F1');
  });

  it('isMissionId só aceita os ids conhecidos', () => {
    expect(isMissionId('whatsapp')).toBe(true);
    for (const value of ['', 'WHATSAPP', 'missao_inexistente', 1, null, undefined, '__proto__']) expect(isMissionId(value)).toBe(false);
  });
});

describe('cálculo das missões (F1-F2)', () => {
  it('empresa comércio sem nada: 16 missões a fazer (F5-J1: com a emissão de notas e as 3 da F5 do comércio); a da F6 só com a permissão', () => {
    const response = computeMissions(context());
    // J2-D14: a dona pode todas as outras; a da visão de relatório é concedida à parte (OWNER_MISSIONS).
    expect(response.missions.map((mission) => mission.id)).toEqual(missionSetFor('comercio').filter((id) => id !== 'primeira_visao_relatorio'));
    expect(response.missions.every((mission) => mission.status === 'a_fazer')).toBe(true);
    expect(response).toMatchObject({ done: 0, total: 16 });
  });

  it('com um contato real: primeiro_cliente feita', () => {
    const response = computeMissions(context({ facts: facts({ hasContact: true }) }));
    expect(statusOf(response, 'primeiro_cliente')).toBe('feita');
    expect(response).toMatchObject({ done: 1, total: 16 });
  });

  it('dispensar whatsapp: total 15; sem a dispensa volta a 16', () => {
    const dismissed = computeMissions(context({ dismissed: ['whatsapp'] }));
    expect(statusOf(dismissed, 'whatsapp')).toBe('dispensada');
    expect(dismissed).toMatchObject({ done: 0, total: 15 });
    expect(computeMissions(context())).toMatchObject({ total: 16 });
  });

  it('comércio e serviços têm missões diferentes', () => {
    const comercio = computeMissions(context({ branch: 'comercio' })).missions.map((mission) => mission.id);
    const servicos = computeMissions(context({ branch: 'servicos' })).missions.map((mission) => mission.id);
    expect(comercio).toContain('primeiro_produto');
    expect(comercio).toContain('primeira_venda_caixa');
    expect(comercio).not.toContain('primeiro_servico');
    expect(servicos).toContain('primeiro_servico');
    expect(servicos).toContain('primeiro_compromisso');
    expect(servicos).not.toContain('primeiro_produto');
    expect(servicos).not.toContain('primeira_venda_caixa');
  });

  it('cada fato liga a sua missão', () => {
    const all = computeMissions(context({
      branch: 'misto',
      facts: facts({
        companyComplete: true, hasTeam: true, hasContact: true, hasProduct: true, hasService: true,
        hasPosSale: true, hasCalendarEvent: true, hasPurchase: true, hasWhatsapp: true, hasQuote: true, hasSale: true,
      }),
    }));
    // F5-J1: misto na F5 = 4 comuns + produto, serviço, caixa + orçamento e venda (9, todas feitas) + as 4 do financeiro, a emissão de notas e as 4 da F5 (depósito, entrada, turno, OS; ainda a fazer).
    expect(all).toMatchObject({ done: 9, total: 18 });
    const industria = computeMissions(context({ branch: 'industria', facts: facts({ hasPurchase: true }) }));
    expect(statusOf(industria, 'primeira_compra')).toBe('feita');
    const servicos = computeMissions(context({ branch: 'servicos', facts: facts({ hasCalendarEvent: true, hasService: true, hasProduct: true }) }));
    expect(statusOf(servicos, 'primeiro_compromisso')).toBe('feita');
    expect(statusOf(servicos, 'primeiro_servico')).toBe('feita');
    const comercio = computeMissions(context({ facts: facts({ hasService: true, hasPosSale: true }) }));
    // Serviço não conta como produto; venda no PDV conta para o caixa.
    expect(statusOf(comercio, 'primeiro_produto')).toBe('a_fazer');
    expect(statusOf(comercio, 'primeira_venda_caixa')).toBe('feita');
  });

  it('feita vale mais que dispensada (progresso real não some)', () => {
    const response = computeMissions(context({ facts: facts({ hasContact: true }), dismissed: ['primeiro_cliente'] }));
    expect(statusOf(response, 'primeiro_cliente')).toBe('feita');
    expect(response).toMatchObject({ done: 1, total: 16 });
  });

  it('sem ramo: só as comuns; dispensa de missão fora do conjunto não muda nada', () => {
    const response = computeMissions(context({ branch: undefined, dismissed: ['primeira_compra', 'xyz'] }));
    expect(response.missions.map((mission) => mission.id)).toEqual([...COMMON_MISSIONS]);
    expect(response).toMatchObject({ done: 0, total: 4 });
  });

  it('J2-D14: sem dizer o que a pessoa pode fazer, nenhuma missão entra (falha fechada)', () => {
    expect(rawComputeMissions(context())).toEqual({ missions: [], done: 0, total: 0 });
  });

  it('F6-J1: a visão de relatório só entra com a permissão dita, conclui com a visão salva e sai com o módulo desligado', () => {
    const granted = new Set<MissionId>([...OWNER_MISSIONS, 'primeira_visao_relatorio']);
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) {
      const without = computeMissions(context({ branch }));
      const withAccess = computeMissions(context({ branch }), { granted });
      expect(statusOf(without, 'primeira_visao_relatorio'), branch).toBeUndefined();
      expect(statusOf(withAccess, 'primeira_visao_relatorio'), branch).toBe('a_fazer');
      expect(withAccess.total, branch).toBe(without.total + 1);
      expect(statusOf(computeMissions(context({ branch }), { granted, phase: 'F5' }), 'primeira_visao_relatorio'), branch).toBeUndefined();
      expect(statusOf(computeMissions(context({ branch, disabledModules: ['reports'] }), { granted }), 'primeira_visao_relatorio'), branch).toBeUndefined();
    }
    const saved = computeMissions(context({ facts: facts({ hasReportView: true }) }), { granted });
    expect(statusOf(saved, 'primeira_visao_relatorio')).toBe('feita');
    expect(saved).toMatchObject({ done: 1, total: 17 });
    expect(emptyMissionFacts().hasReportView).toBe(false);
  });

  it('tudo dispensado: total 0 (o painel some)', () => {
    const response = computeMissions(context({ dismissed: missionSetFor('comercio') }));
    expect(response).toMatchObject({ done: 0, total: 0 });
    expect(response.missions).toHaveLength(16);
  });
});

/** Repositório em memória: guarda as dispensas como o jsonb faria (sem repetição, na ordem). */
class MemoryMissionsRepository implements MissionsRepository {
  readonly calls: string[] = [];
  readonly dismissed = new Map<string, string[]>();

  constructor(private readonly base: Omit<MissionContext, 'dismissed'>) {}

  private key(scope: MissionScope) {
    return `${scope.tenantId}/${scope.companyId}`;
  }

  async loadContext(scope: MissionScope): Promise<MissionContext> {
    this.calls.push(`load:${this.key(scope)}`);
    return { ...this.base, dismissed: [...(this.dismissed.get(this.key(scope)) ?? [])] };
  }

  async setDismissed(scope: MissionScope & { actorId: string }, id: MissionId, dismissed: boolean): Promise<void> {
    this.calls.push(`${dismissed ? 'dismiss' : 'restore'}:${id}:${scope.actorId}`);
    const current = this.dismissed.get(this.key(scope)) ?? [];
    const next = dismissed ? [...new Set([...current, id])] : current.filter((item) => item !== id);
    this.dismissed.set(this.key(scope), next);
  }
}

const SCOPE = { tenantId: TENANT, companyId: COMPANY_A, businessUnitIds: [] as string[] };

describe('serviço de missões (F1-F2)', () => {
  it('dispensar e restaurar mexem só na lista de dispensadas', async () => {
    const repository = new MemoryMissionsRepository({ branch: 'comercio', facts: facts() });
    const service = new OwnerMissionsService({ repository });
    expect(await service.list(SCOPE)).toMatchObject({ total: 16 });
    const afterDismiss = await service.dismiss({ ...SCOPE, actorId: 'u-dono' }, 'whatsapp');
    expect(afterDismiss).toMatchObject({ total: 15 });
    expect(repository.dismissed.get(`${TENANT}/${COMPANY_A}`)).toEqual(['whatsapp']);
    // Dispensar de novo não duplica.
    await service.dismiss({ ...SCOPE, actorId: 'u-dono' }, 'whatsapp');
    expect(repository.dismissed.get(`${TENANT}/${COMPANY_A}`)).toEqual(['whatsapp']);
    const afterRestore = await service.restore({ ...SCOPE, actorId: 'u-dono' }, 'whatsapp');
    expect(afterRestore).toMatchObject({ total: 16 });
    expect(statusOf(afterRestore, 'whatsapp')).toBe('a_fazer');
  });

  it('id desconhecido: MissionNotFoundError (404) sem tocar no repositório', async () => {
    const repository = new MemoryMissionsRepository({ branch: 'comercio', facts: facts() });
    const service = new OnboardingMissionsService({ repository });
    await expect(service.dismiss({ ...SCOPE, actorId: 'u-dono' }, 'missao_inexistente')).rejects.toBeInstanceOf(MissionNotFoundError);
    await expect(service.restore({ ...SCOPE, actorId: 'u-dono' }, '__proto__')).rejects.toMatchObject({ statusCode: 404, code: 'MISSION_NOT_FOUND' });
    expect(repository.calls).toEqual([]);
  });

  it('missão de fase futura: 404 também (nada anunciado sem funcionar)', async () => {
    const repository = new MemoryMissionsRepository({ branch: 'comercio', facts: facts() });
    const service = new OwnerMissionsService({ repository, availableFrom: { ...MISSION_AVAILABLE_FROM, whatsapp: 'F7' } });
    expect((await service.list(SCOPE)).missions.map((mission) => mission.id)).not.toContain('whatsapp');
    await expect(service.dismiss({ ...SCOPE, actorId: 'u-dono' }, 'whatsapp')).rejects.toBeInstanceOf(MissionNotFoundError);
  });
});

type TestActor = { id: string; companyRole: string };
const actors: Record<string, TestActor> = {
  dono: { id: 'u-dono', companyRole: 'company_owner' },
  operador: { id: 'u-operador', companyRole: 'operator' },
  leitura: { id: 'u-leitura', companyRole: 'viewer' },
};

class MemoryAudit implements AuditSink {
  readonly events: AuditEvent[] = [];

  async record(_request: FastifyRequest, event: AuditEvent): Promise<void> {
    this.events.push(event);
  }
}

async function buildApp(service: OnboardingMissionsService, audit?: AuditSink): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: 'manager', tenantId: TENANT, companyId: COMPANY_A, companyIds: [COMPANY_A] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: TENANT,
      companyId: COMPANY_A,
      tenantRole: actor.companyRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [COMPANY_A],
      roles: [actor.companyRole],
    } as FastifyRequest['membershipContext'];
    request.authContext = { businessUnitIds: ['bu-1'] } as unknown as FastifyRequest['authContext'];
  });
  // F1-FIX4 item 4: dispensar/restaurar decidem pelo perfil de acesso (settings.edit). Sem perfil
  // gravado, vale o preset do papel: company_owner → Dono, operator → Atendente, viewer → Somente leitura.
  app.decorate('access', new AccessService(new InMemoryAccessStore()));
  await registerErrorHandlerPlugin(app);
  await registerOnboardingMissionsRoutes(app, { service, ...(audit ? { audit } : {}) });
  await app.ready();
  return app;
}

type Body = { data: MissionsResponse | null; error: { code: string; message?: string } | null };

async function call(app: FastifyInstance, method: 'GET' | 'POST' | 'HEAD', url: string, actor: string | null) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, body: method === 'HEAD' ? null : (response.json() as Body) };
}

describe('rotas /api/onboarding/missions (F1-F2)', () => {
  function fixture() {
    const repository = new MemoryMissionsRepository({ branch: 'comercio', facts: facts({ hasContact: true }) });
    const audit = new MemoryAudit();
    return { repository, audit, service: new OnboardingMissionsService({ repository }) };
  }

  it('sem sessão: 401 em todas', async () => {
    const { service } = fixture();
    const app = await buildApp(service);
    expect((await call(app, 'GET', '/api/onboarding/missions', null)).status).toBe(401);
    expect((await call(app, 'POST', '/api/onboarding/missions/whatsapp/dismiss', null)).status).toBe(401);
    expect((await call(app, 'POST', '/api/onboarding/missions/whatsapp/restore', null)).status).toBe(401);
    await app.close();
  });

  it('GET devolve { missions, done, total } da empresa da sessão, com a unidade de negócio', async () => {
    const { service, repository } = fixture();
    const app = await buildApp(service);
    const response = await call(app, 'GET', '/api/onboarding/missions', 'dono');
    expect(response.status).toBe(200);
    // F6-J1: 16 do comércio + a da visão de relatório (o dono pode todas).
    expect(response.body?.data).toMatchObject({ done: 1, total: 17 });
    expect(response.body?.data?.missions).toHaveLength(17);
    expect(repository.calls).toEqual([`load:${TENANT}/${COMPANY_A}`]);
    expect((await call(app, 'HEAD', '/api/onboarding/missions', 'leitura')).status).toBe(200);
    await app.close();
  });

  it('?companyId de outra empresa: 403 (vale só a empresa da sessão)', async () => {
    const { service, repository } = fixture();
    const app = await buildApp(service);
    const response = await call(app, 'GET', '/api/onboarding/missions?companyId=company-b', 'dono');
    expect(response.status).toBe(403);
    expect(repository.calls).toEqual([]);
    await app.close();
  });

  it('dispensar e restaurar: 200 com o novo progresso e evento na auditoria', async () => {
    const { service, repository, audit } = fixture();
    const app = await buildApp(service, audit);
    const dismissed = await call(app, 'POST', '/api/onboarding/missions/whatsapp/dismiss', 'dono');
    expect(dismissed.status).toBe(200);
    expect(dismissed.body?.data).toMatchObject({ total: 16 });
    expect(repository.calls).toContain('dismiss:whatsapp:u-dono');
    const restored = await call(app, 'POST', '/api/onboarding/missions/whatsapp/restore', 'dono');
    expect(restored.body?.data).toMatchObject({ total: 17 });
    expect(audit.events).toEqual([
      expect.objectContaining({ action: 'mission.dismiss', resource: 'onboarding', recordId: 'whatsapp' }),
      expect.objectContaining({ action: 'mission.restore', resource: 'onboarding', recordId: 'whatsapp' }),
    ]);
    await app.close();
  });

  it('somente leitura não dispensa: 403 sem gravar', async () => {
    const { service, repository, audit } = fixture();
    const app = await buildApp(service, audit);
    expect((await call(app, 'POST', '/api/onboarding/missions/whatsapp/dismiss', 'leitura')).status).toBe(403);
    expect(repository.calls.filter((entry) => entry.startsWith('dismiss'))).toEqual([]);
    expect(audit.events).toEqual([]);
    await app.close();
  });

  // F1-FIX4 item 4: dispensar e restaurar mudam uma configuração da empresa: exigem settings.edit no
  // perfil de acesso, não só workspace:data:write. Operador (Atendente) grava registros, mas não isso.
  it('operador (sem settings.edit) recebe 403 ao dispensar e ao restaurar, sem gravar nem auditar', async () => {
    const { service, repository, audit } = fixture();
    const app = await buildApp(service, audit);
    for (const operation of ['dismiss', 'restore'] as const) {
      const response = await call(app, 'POST', `/api/onboarding/missions/whatsapp/${operation}`, 'operador');
      expect(response.status, operation).toBe(403);
      expect(response.body?.error?.code, operation).toBe('ACCESS_ACTION_DENIED');
    }
    expect(repository.calls.filter((entry) => entry.startsWith('dismiss') || entry.startsWith('restore'))).toEqual([]);
    expect(audit.events).toEqual([]);
    // Ler continua aberto a quem tem acesso à empresa.
    expect((await call(app, 'GET', '/api/onboarding/missions', 'operador')).status).toBe(200);
    await app.close();
  });

  // F6-J1 e J2-D14: cada pessoa recebe só o que o perfil dela deixa fazer (o preset de cada papel).
  it('missão que depende de permissão: aparece e conta para quem pode fazê-la; para quem não pode, nem na lista nem no total', async () => {
    const { service } = fixture();
    const app = await buildApp(service);
    const view = async (actor: string) => (await call(app, 'GET', '/api/onboarding/missions', actor)).body!.data!;
    expect((await view('dono')).missions.map((mission) => mission.id)).toEqual(missionSetFor('comercio'));
    // Somente leitura vê Relatórios (salvar a própria visão pede só ver) e não cadastra nada.
    expect(await view('leitura')).toEqual({ missions: [expect.objectContaining({ id: 'primeira_visao_relatorio', status: 'a_fazer' })], done: 0, total: 1 });
    // Atendente cadastra cliente; caixa, estoque, compras, financeiro e configurações não são dele.
    expect(await view('operador')).toEqual({ missions: [expect.objectContaining({ id: 'primeiro_cliente', status: 'feita' })], done: 1, total: 1 });
    await app.close();
  });

  it('decisão de acesso que falha esconde todas as missões (falha fechada) e não derruba o Início', async () => {
    const { service } = fixture();
    const app = await buildApp(service);
    app.access.forRequest = async () => { throw new Error('perfil fora do ar SINTETICO'); };
    const response = await call(app, 'GET', '/api/onboarding/missions', 'dono');
    expect(response.status).toBe(200);
    expect(response.body?.data).toEqual({ missions: [], done: 0, total: 0 });
    await app.close();
  });

  it('missão desconhecida: 404 MISSION_NOT_FOUND', async () => {
    const { service } = fixture();
    const app = await buildApp(service);
    const response = await call(app, 'POST', '/api/onboarding/missions/missao_inexistente/dismiss', 'dono');
    expect(response.status).toBe(404);
    expect(response.body?.error?.code).toBe('MISSION_NOT_FOUND');
    await app.close();
  });
});
