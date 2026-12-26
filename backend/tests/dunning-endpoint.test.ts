import { afterEach, describe, expect, it } from 'vitest';

import { dunningRouteAccess } from '../api/src/access-control/route-inventory/f3-regua.js';
import { outboundMessagingRouteAccess } from '../api/src/access-control/route-inventory/f7-saida-mensagens.js';
import { dunningOptOutToken } from '../api/src/dunning/dunning.service.js';
import { buildDunningApp, DUNNING_SCOPE, DUNNING_SECRET, MON_08, PARCELA_1, PARCELA_2, PARCELA_3, PARTY_FORNECEDOR, PARTY_JOAO, PARTY_MARIA } from './helpers/dunning-fixtures.js';

import type { FastifyInstance } from 'fastify';

/*
 * F3-E7: API da régua (sem banco; o Postgres está em dunning.integration.test.ts). Perfis: dono; financeiro
 * (preset); vendedor ("só os seus" em cobranças e clientes); colega (o mesmo perfil, outro dono); perfil vazio;
 * perfil restrito ao centro de custo B. Parcela 1 é da Maria (dono: vendedor), parcela 2 do João (dono: colega),
 * parcela 3 já paga; todas no centro A.
 */
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type Body = { data: any; error: { code: string; message: string; details?: unknown } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function fixture() {
  const built = await buildDunningApp();
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const response = await built.app.inject({ method, url, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body, headers: response.headers };
  };
  const cycle = async () => {
    await built.repository.atomically(() => built.service.plan(undefined, DUNNING_SCOPE, MON_08));
    return built.service.send(DUNNING_SCOPE, MON_08);
  };
  return { ...built, call, cycle };
}

describe('F3-E7: rotas da régua de cobrança', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas', async () => {
    const { routes } = await fixture();
    // F7-B1: as rotas da autorização no WhatsApp moram no mesmo plugin, com fragmento próprio.
    expect([...routes].sort()).toEqual([...Object.keys(dunningRouteAccess.routes), ...Object.keys(outboundMessagingRouteAccess.routes)].sort());
  });

  it('F7-B1: autorização no WhatsApp: sem sessão → 401; perfil sem a ação → 403 antes do corpo e do banco', async () => {
    const { call } = await fixture();
    for (const route of Object.keys(outboundMessagingRouteAccess.routes)) {
      const [method, url] = route.split(' ') as ['GET' | 'POST', string];
      const body = method === 'POST' ? { lixo: true } : undefined;
      expect((await call(null, method, url, body)).status, route).toBe(401);
      const denied = await call('vazio', method, url, body);
      expect([denied.status, denied.body.error?.code], route).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
    // O vendedor cobra e cuida dos clientes dele, mas não liga a exigência nem vê a configuração.
    for (const [method, url] of [['GET', '/api/finance/dunning/whatsapp-consent'], ['POST', '/api/finance/dunning/whatsapp-consent/activate']] as const) expect((await call('vendedor', method, url, method === 'POST' ? {} : undefined)).status, url).toBe(403);
    expect((await call('dono', 'POST', '/api/finance/dunning/consents', { partyIds: [], origin: 'palavra', noticeText: ' ' })).status).toBe(400);
  });

  it('política: dono lê os 5 passos e altera (modelo do WhatsApp, janela, passos), com trilha; regra violada → 422; campo estranho → 400', async () => {
    const { call, auditStore } = await fixture();
    const read = await call('dono', 'GET', '/api/finance/dunning-policy');
    expect(read.status).toBe(200);
    expect(read.body.data.policy.steps).toHaveLength(5);
    const updated = await call('dono', 'PUT', '/api/finance/dunning-policy', {
      whatsappTemplateName: 'cobranca_lembrete', quietStart: '09:00',
      steps: [{ offsetDays: -5, channels: ['email'], templateKey: 'lembrete_antes' }, { offsetDays: 0, channels: ['email', 'whatsapp'], templateKey: 'vence_hoje' }],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.policy).toMatchObject({ whatsappTemplateName: 'cobranca_lembrete', quietStart: '09:00', quietEnd: '20:00' });
    expect(updated.body.data.policy.steps.map((step: { offsetDays: number }) => step.offsetDays)).toEqual([-5, 0]);
    const trail = await auditStore.listByRecord(DUNNING_SCOPE, 'fin_dunning_policies', updated.body.data.policy.id);
    expect(trail.map((event) => event.action)).toEqual(['dunning.policy.update']);
    // FIX-REV-E: quem abriu a tela antes não passa por cima; a resposta diz o que vale agora.
    const stale = await call('dono', 'PUT', '/api/finance/dunning-policy', { active: false, version: read.body.data.policy.version });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'DUNNING_POLICY_CHANGED']);
    expect(stale.body.error?.details).toMatchObject({ current: { version: updated.body.data.policy.version, active: true, stepCount: 2 } });
    expect((await call('dono', 'PUT', '/api/finance/dunning-policy', { quietEnd: '21:00' })).body.error?.code).toBe('DUNNING_POLICY_INVALID');
    expect((await call('dono', 'PUT', '/api/finance/dunning-policy', { quietStart: '19:00', quietEnd: '10:00' })).status).toBe(422);
    expect((await call('dono', 'PUT', '/api/finance/dunning-policy', { steps: [
      { offsetDays: 1, channels: ['email'], templateKey: 'atraso_leve' }, { offsetDays: 1, channels: ['sms'], templateKey: 'atraso_leve' }] })).status).toBe(422);
    expect((await call('dono', 'PUT', '/api/finance/dunning-policy', { steps: [{ offsetDays: 200, channels: ['email'], templateKey: 'atraso_leve' }] })).status).toBe(400);
    expect((await call('dono', 'PUT', '/api/finance/dunning-policy', { extra: true })).status).toBe(400);
  });

  it('perfil vazio → 403 antes do corpo em toda rota; sem sessão → 401; vendedor não mexe na política', async () => {
    const { call } = await fixture();
    for (const [method, url] of [['GET', '/api/finance/dunning-policy'], ['PUT', '/api/finance/dunning-policy'], ['GET', `/api/finance/installments/${PARCELA_1}/dunning`],
      ['POST', `/api/finance/installments/${PARCELA_1}/dunning/pause`], ['PUT', `/api/parties/${PARTY_MARIA}/dunning-prefs`], ['GET', '/api/finance/dunning/messages']] as const) {
      expect((await call('vazio', method, url, method === 'GET' ? undefined : { lixo: true })).status, `${method} ${url}`).toBe(403);
    }
    expect((await call(null, 'GET', '/api/finance/dunning-policy')).status).toBe(401);
    expect((await call('vendedor', 'PUT', '/api/finance/dunning-policy', { active: false })).status).toBe(403);
  });

  it('parcela: vendedor vê e pausa a PRÓPRIA; a do colega → 403 ACCESS_OWN_ONLY; centro B → 404; paga → 409; pausada não envia', async () => {
    const { call, cycle, channels } = await fixture();
    const own = await call('vendedor', 'GET', `/api/finance/installments/${PARCELA_1}/dunning`);
    expect(own.status).toBe(200);
    expect(own.body.data).toMatchObject({ installmentId: PARCELA_1, paused: false, messages: [] });
    const other = await call('vendedor', 'GET', `/api/finance/installments/${PARCELA_2}/dunning`);
    expect(other.status).toBe(403);
    expect(other.body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect((await call('centroB', 'GET', `/api/finance/installments/${PARCELA_1}/dunning`)).body.error?.code).toBe('DUNNING_INSTALLMENT_NOT_FOUND');
    expect((await call('dono', 'POST', `/api/finance/installments/${PARCELA_3}/dunning/pause`)).status).toBe(409);
    expect((await call('dono', 'GET', '/api/finance/installments/nao-e-uuid/dunning')).status).toBe(404);
    const paused = await call('vendedor', 'POST', `/api/finance/installments/${PARCELA_1}/dunning/pause`);
    expect(paused.status).toBe(200);
    expect(paused.body.data.paused).toBe(true);
    expect((await call('vendedor', 'POST', `/api/finance/installments/${PARCELA_2}/dunning/pause`)).status).toBe(403);
    await cycle();
    expect(channels.email.sent.map((message) => message.to)).toEqual(['joao@cliente.test']);
    expect((await call('vendedor', 'POST', `/api/finance/installments/${PARCELA_1}/dunning/resume`)).body.data.paused).toBe(false);
  });

  it('preferência do cliente: dono marca "não receber" (pendentes viram pulada); vendedor não mexe no cliente do colega; fornecedor → 404', async () => {
    const { call, cycle, repository } = await fixture();
    const saved = await call('dono', 'PUT', `/api/parties/${PARTY_MARIA}/dunning-prefs`, { optedOut: true, reason: 'Pediu por telefone' });
    expect(saved.status).toBe(200);
    expect(saved.body.data.prefs).toMatchObject({ optedOut: true, optedOutVia: 'usuario', channels: null });
    await cycle();
    expect(repository.messages(DUNNING_SCOPE).find((row) => row.installmentId === PARCELA_1)).toMatchObject({ status: 'pulada', skipReason: 'cliente_optou_por_nao_receber' });
    expect((await call('vendedor', 'PUT', `/api/parties/${PARTY_JOAO}/dunning-prefs`, { optedOut: true })).body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect((await call('dono', 'PUT', `/api/parties/${PARTY_FORNECEDOR}/dunning-prefs`, { optedOut: true })).status).toBe(404);
    expect((await call('dono', 'PUT', `/api/parties/${PARTY_MARIA}/dunning-prefs`, { optedOut: false, channels: ['fax'] })).status).toBe(400);
  });

  it('lista: vendedor só vê as mensagens das próprias parcelas; filtro por situação; nada do texto da mensagem', async () => {
    const { call, cycle } = await fixture();
    await cycle();
    const mine = await call('vendedor', 'GET', '/api/finance/dunning/messages');
    expect(mine.status).toBe(200);
    expect(mine.body.data.items.map((item: { installmentId: string }) => item.installmentId)).toEqual([PARCELA_1]);
    expect(Object.keys(mine.body.data.items[0]).sort()).toEqual(['attempts', 'channel', 'errorCode', 'id', 'installmentId', 'offsetDays', 'provider', 'scheduledFor', 'sentAt',
      'skipReason', 'status', 'templateKey']);
    const all = await call('dono', 'GET', '/api/finance/dunning/messages?status=enviada');
    expect(all.body.data.items).toHaveLength(2);
    expect((await call('dono', 'GET', '/api/finance/dunning/messages?status=lida')).status).toBe(400);
  });

  it('link público "não quero mais receber": token certo → 200 sem cache; repetir → 200; token errado → 404; 11ª tentativa no minuto → 429', async () => {
    const { call, cycle, repository } = await fixture();
    await cycle();
    const token = dunningOptOutToken(DUNNING_SECRET, PARTY_MARIA);
    const first = await call(null, 'POST', `/api/public/dunning/opt-out/${token}`);
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ companyName: 'Padaria Boa Massa' });
    expect(first.headers['cache-control']).toBe('no-store');
    expect((await call(null, 'POST', `/api/public/dunning/opt-out/${token}`)).status).toBe(200);
    expect(repository.tokenHashOf(DUNNING_SCOPE, PARTY_MARIA)).toMatch(/^[0-9a-f]{64}$/u);
    expect((await call(null, 'POST', `/api/public/dunning/opt-out/${'x'.repeat(43)}`)).status).toBe(404);
    expect((await call(null, 'POST', '/api/public/dunning/opt-out/curto')).status).toBe(404);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) statuses.push((await call(null, 'POST', `/api/public/dunning/opt-out/${'y'.repeat(43)}`)).status);
    expect(statuses.at(-1)).toBe(429);
  });
});
