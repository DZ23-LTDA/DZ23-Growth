import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { InMemoryEvolutionTenantInstanceRepository } from '../api/src/whatsapp/in-memory-evolution-tenant-instance.repository.js';

/*
 * PONTOS-W2 (item 2; B25 da triagem): um número de WhatsApp fica ativo em um caminho só (Meta ou Evolution) e em uma empresa só.
 * Aqui, pelas rotas, com a Graph e a Evolution trocadas por dublês. A corrida entre duas pessoas, no Postgres real, está em
 * f7-whatsapp-numero-unico.integration.test.ts. Dados SINTETICOS; nenhuma rede.
 */
const OWN_PHONE = '+55 11 98765-4321';
const key = (id: string) => ({ accessToken: `token-da-empresa-SINTETICO-${id}`, phoneNumberId: `numero-SINTETICO-${id}`, wabaId: `waba-SINTETICA-${id}`, verifyToken: 'verificacao-SINTETICA-01', appSecret: 'segredo-app-SINTETICO-01' });
const WEBHOOK_SECRET = 'segredo-do-aviso-SINTETICO-com-mais-de-32-letras';
type Company = 'company-1' | 'company-2';
const token = (companyId: Company) => new SignJWT({ tenantId: 'tenant_1', companyId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [{ companyId, tenantId: 'tenant_1' }] })
  .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('tenant_owner-1').setIssuedAt().setExpirationTime('1h')
  .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function fixture(company: Company = 'company-1') {
  /** O telefone que a Meta diz ser de cada phoneNumberId. */
  const metaPhones = new Map<string, string | undefined>();
  const evolution = { state: 'open', list: [] as Array<{ name: string; connectionStatus: string; ownerJid?: string }>, down: false, lists: 0 };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'graph.facebook.com') {
      if (url.pathname.endsWith('/phone_numbers')) return Response.json({ data: [...metaPhones.keys()].map((id) => ({ id })) });
      const id = url.pathname.split('/').at(-1)!;
      const phone = metaPhones.get(id);
      return Response.json({ id, verified_name: 'Empresa SINTETICA', ...(phone ? { display_phone_number: phone } : {}) });
    }
    if (url.hostname !== 'evolution-test') throw new Error('rede externa proibida no teste');
    if (evolution.down) return Response.json({}, { status: 503 });
    if (url.pathname === '/instance/fetchInstances') { evolution.lists += 1; return Response.json(evolution.list); }
    if (url.pathname.startsWith('/instance/connectionState/')) return Response.json({ instance: { state: evolution.state } });
    return Response.json({ instance: { status: 'created' } }, { status: 201 });
  }));
  const context = await buildTestApp({ EVOLUTION_API_KEY: 'evolution-SINTETICA', EVOLUTION_URL: 'http://evolution-test:8080', EVOLUTION_WEBHOOK_SECRET: WEBHOOK_SECRET }, { billing: cobrancaComPlano('business', 'tenant_1', company) });
  closers.push(() => context.close());
  const { app } = context;
  vi.spyOn(app.whatsappChannels, 'isExistingEvolution').mockResolvedValue(true);
  const call = async (companyId: Company, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const response = await app.inject({ method, url, headers: { authorization: `Bearer ${await token(companyId)}` }, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, code: response.json().error?.code as string | undefined, message: response.json().error?.message as string | undefined, body: response.body };
  };
  const saveMeta = (companyId: Company, id: string, phone: string | undefined = OWN_PHONE) => { metaPhones.set(key(id).phoneNumberId, phone); return call(companyId, 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key(id) }); };
  /** Cria a instância da empresa e faz a Evolution dizer que este telefone está ligado nela. */
  const scanEvolution = async (companyId: Company, ownerJid: string | undefined = '5511987654321@s.whatsapp.net') => {
    const connected = await call(companyId, 'POST', '/api/whatsapp/evolution/connect');
    expect(connected.status, connected.body).toBe(200);
    const name = (await app.evolutionTenantInstances.resolveOwnedInstanceName({ tenantId: 'tenant_1', companyId }))!;
    evolution.list.push({ name, connectionStatus: 'open', ...(ownerJid ? { ownerJid } : {}) });
    return name;
  };
  const connection = (companyId: Company) => app.integrationConnections.resolveRuntimeCredentialSet({ tenantId: 'tenant_1', companyId }, 'meta_whatsapp');
  /** O aviso da Evolution de que a conexão mudou. */
  const notice = (instance: string, state = 'open') => app.inject({ method: 'POST', url: '/api/webhooks/evolution/whatsapp', headers: { 'x-dz23-webhook-secret': WEBHOOK_SECRET }, payload: { event: 'connection.update', instance, data: { state } } });
  // Sem banco, a rota da instância fica no repositório da Evolution.
  const answers = (instance: string) => (Reflect.get(app.evolutionTenantInstances, 'repository') as InMemoryEvolutionTenantInstanceRepository).routes.get(instance)?.active;
  return { app, evolution, metaPhones, call, saveMeta, scanEvolution, connection, notice, answers };
}

describe('PONTOS-W2: número que entra pela Meta', () => {
  it('o mesmo telefone ligado na Evolution, na própria empresa, é recusado com o que fazer, e nada é gravado', async () => {
    const f = await fixture();
    await f.scanEvolution('company-1');
    const refused = await f.saveMeta('company-1', 'a');
    expect([refused.status, refused.code]).toEqual([409, 'WHATSAPP_NUMBER_IN_USE']);
    expect(refused.message).toMatch(/QR Code/u);
    await expect(f.connection('company-1')).resolves.toBeUndefined();
  });

  it('sem o nono dígito na Evolution e com ele na Meta: é o mesmo número', async () => {
    const f = await fixture();
    await f.scanEvolution('company-1', '551187654321@s.whatsapp.net');
    expect((await f.saveMeta('company-1', 'a')).code).toBe('WHATSAPP_NUMBER_IN_USE');
  });

  it('ligado na Evolution de outra empresa: recusa sem dizer de quem é nem mostrar o telefone', async () => {
    const f = await fixture();
    f.evolution.list.push({ name: 'instancia-da-outra-SINTETICA', connectionStatus: 'open', ownerJid: '5511987654321@s.whatsapp.net' });
    const refused = await f.saveMeta('company-1', 'a');
    expect([refused.status, refused.code]).toEqual([409, 'WHATSAPP_NUMBER_IN_USE']);
    expect(refused.body).not.toMatch(/instancia-da-outra|98765/u);
  });

  it('instância desligada, ou ligada com outro telefone, não impede', async () => {
    const f = await fixture();
    f.evolution.list.push({ name: 'desligada', connectionStatus: 'close', ownerJid: '5511987654321@s.whatsapp.net' }, { name: 'outro', connectionStatus: 'open', ownerJid: '5511911112222@s.whatsapp.net' });
    const saved = await f.saveMeta('company-1', 'a');
    expect(saved.status, saved.body).toBe(200);
  });

  it('a Evolution não responde: não dá para conferir, então não grava', async () => {
    const f = await fixture();
    f.evolution.down = true;
    const refused = await f.saveMeta('company-1', 'a');
    expect([refused.status, refused.code]).toEqual([503, 'WHATSAPP_NUMBER_CHECK_UNAVAILABLE']);
    await expect(f.connection('company-1')).resolves.toBeUndefined();
  });

  it('a Meta não diz o telefone: não dá para conferir, então não grava', async () => {
    const f = await fixture();
    f.metaPhones.set('numero-SINTETICO-a', undefined);
    const refused = await f.call('company-1', 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key('a') });
    expect([refused.status, refused.code]).toEqual([502, 'META_WHATSAPP_NUMBER_UNKNOWN']);
  });

  it('a mesma empresa grava de novo e testa a própria conexão; ao desligar, o número fica livre', async () => {
    const f = await fixture();
    f.metaPhones.set('numero-SINTETICO-a', OWN_PHONE);
    const save = () => f.call('company-1', 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key('a') });
    expect([(await save()).status, (await save()).status, (await f.call('company-1', 'POST', '/api/integration-connections/meta_whatsapp/test')).status]).toEqual([200, 200, 200]);
    expect((await f.call('company-1', 'DELETE', '/api/integration-connections/meta_whatsapp')).status).toBe(200);
    await f.scanEvolution('company-1');
    expect((await f.call('company-1', 'POST', '/api/whatsapp/evolution/activate')).status).toBe(200);
  });

  it('desligar por qualquer das duas rotas também desliga a resposta automática daquele número', async () => {
    const f = await fixture();
    f.metaPhones.set('numero-SINTETICO-a', OWN_PHONE);
    await f.call('company-1', 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key('a') });
    expect((await f.call('company-1', 'POST', '/api/whatsapp/meta/activate')).status).toBe(200);
    await f.call('company-1', 'DELETE', '/api/integration-connections/meta_whatsapp');
    await expect(f.app.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', 'numero-SINTETICO-a', 'tenant_1', 'company-1')).resolves.toBeUndefined();
  });
});

describe('PONTOS-W2: número que entra pela Evolution', () => {
  it('número que já está na Meta não ativa pela Evolution, e a tela que acompanha o QR Code fica sabendo', async () => {
    const f = await fixture();
    f.metaPhones.set('numero-SINTETICO-a', OWN_PHONE);
    await f.call('company-1', 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key('a') });
    await f.scanEvolution('company-1');
    const state = await f.call('company-1', 'GET', '/api/whatsapp/evolution/connection-state');
    expect([state.status, state.code]).toEqual([409, 'WHATSAPP_NUMBER_IN_USE']);
    const activated = await f.call('company-1', 'POST', '/api/whatsapp/evolution/activate');
    expect([activated.status, activated.code]).toEqual([409, 'WHATSAPP_NUMBER_IN_USE']);
    expect(activated.message).toMatch(/oficial/u);
  });

  it('a Evolution não diz o telefone da instância aberta: não ativa', async () => {
    const f = await fixture();
    await f.scanEvolution('company-1', '');
    const activated = await f.call('company-1', 'POST', '/api/whatsapp/evolution/activate');
    expect([activated.status, activated.code]).toEqual([409, 'EVOLUTION_NUMBER_UNKNOWN']);
  });

  it('acompanhar o estado confere o telefone sempre; enviar mensagem, com o número reservado, não varre as instâncias', async () => {
    const f = await fixture();
    await f.scanEvolution('company-1');
    const state = () => f.call('company-1', 'GET', '/api/whatsapp/evolution/connection-state');
    expect([(await state()).status, (await state()).status]).toEqual([200, 200]);
    expect(f.evolution.lists).toBe(2);
    for (let send = 0; send < 3; send += 1) await f.app.evolutionTenantInstances.confirmNumber({ tenantId: 'tenant_1', companyId: 'company-1' });
    expect(f.evolution.lists).toBe(2);
  });

  it('mensagem não sai pela instância cujo número pertence a outro caminho', async () => {
    const f = await fixture();
    f.metaPhones.set('numero-SINTETICO-a', OWN_PHONE);
    await f.call('company-1', 'PUT', '/api/integration-connections/meta_whatsapp/credentials', { credentials: key('a') });
    await f.scanEvolution('company-1');
    const { sendWhatsAppForScope } = await import('../api/src/routes/whatsapp/whatsapp-outbound.handlers.js');
    await expect(sendWhatsAppForScope(f.app, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'x', requestId: 'r', to: '5511911112222', text: 'oi', provider: 'evolution' }))
      .rejects.toMatchObject({ code: 'WHATSAPP_NUMBER_IN_USE' });
  });
});

describe('FIX-F7-W2D: a pessoa troca o telefone da instância já ligada', () => {
  const NEW = '5511911112222@s.whatsapp.net';
  const linked = async () => {
    const f = await fixture();
    const name = await f.scanEvolution('company-1');
    expect((await f.call('company-1', 'POST', '/api/whatsapp/evolution/activate')).status).toBe(200);
    expect(f.answers(name)).toBe(true);
    return { ...f, name, state: () => f.call('company-1', 'GET', '/api/whatsapp/evolution/connection-state') };
  };

  it.each(['consulta', 'aviso'] as const)('número novo livre, pela %s: a reserva troca, o antigo fica livre e a resposta automática continua', async (way) => {
    const f = await linked();
    f.evolution.list[0]!.ownerJid = NEW;
    if (way === 'consulta') expect((await f.state()).status).toBe(200);
    else expect((await f.notice(f.name)).statusCode).toBe(200);
    expect((await f.saveMeta('company-1', 'b', '+55 11 91111-2222')).code).toBe('WHATSAPP_NUMBER_IN_USE');
    const old = await f.saveMeta('company-1', 'a');
    expect(old.status, old.body).toBe(200);
    expect(f.answers(f.name)).toBe(true);
  });

  it.each(['consulta', 'aviso'] as const)('número novo já ligado pela Meta, pela %s: a instância desliga e nenhuma mensagem sai por ela', async (way) => {
    const f = await linked();
    expect((await f.saveMeta('company-1', 'b', '+55 11 91111-2222')).status).toBe(200);
    f.evolution.list[0]!.ownerJid = NEW;
    if (way === 'consulta') expect((await f.state()).code).toBe('WHATSAPP_NUMBER_IN_USE');
    else {
      const answer = await f.notice(f.name);
      // A Evolution recebe 200: repetir o aviso não resolveria nada.
      expect([answer.statusCode, answer.json().data.reasonCode]).toEqual([200, 'SOFIA_EVOLUTION_EVENT_IGNORED']);
      expect(answer.body).not.toMatch(/91111|2222/u);
    }
    expect(f.answers(f.name)).toBe(false);
    const { sendWhatsAppForScope } = await import('../api/src/routes/whatsapp/whatsapp-outbound.handlers.js');
    await expect(sendWhatsAppForScope(f.app, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'x', requestId: 'r', to: '5511911113333', text: 'oi', provider: 'evolution' }))
      .rejects.toMatchObject({ code: 'WHATSAPP_NUMBER_IN_USE' });
  });

  it('aviso de instância desconhecida, conexão que não abriu e Evolution fora do ar: 200, sem mudar nada', async () => {
    const f = await linked();
    f.evolution.list[0]!.ownerJid = NEW;
    const lists = f.evolution.lists;
    expect([(await f.notice('instancia-desconhecida')).statusCode, (await f.notice(f.name, 'connecting')).statusCode]).toEqual([200, 200]);
    expect(f.evolution.lists).toBe(lists);
    f.evolution.down = true;
    expect((await f.notice(f.name)).statusCode).toBe(200);
    expect(f.answers(f.name)).toBe(true);
  });
});
