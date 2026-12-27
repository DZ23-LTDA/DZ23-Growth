import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { fiscalWebhooksRouteAccess } from '../api/src/access-control/route-inventory/f4-webhooks-fiscais.js';
import { createFiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';
import { assembleFiscalProviderRuntime, boundFiscalProviderRuntime } from '../api/src/fiscal/providers/runtime.js';
import {
  FISCAL_WEBHOOK_MAX_BYTES,
  FiscalWebhookError,
  FiscalWebhookIntake,
  FiscalWebhookTokens,
  inMemoryFiscalRecheckRequests,
} from '../api/src/fiscal/providers/webhook-intake.js';
import { fiscalWebhookTokenKey, registerFiscalWebhookRoutes } from '../api/src/plugins/fiscal-webhooks.js';

import type { FiscalProviderId } from '../api/src/fiscal/providers/index.js';
import type { FiscalRoutingScope } from '../api/src/fiscal/providers/router.js';

/*
 * F4-D5 (REQ-F4-033): aviso do provedor fiscal → só agenda reconsulta. Token secreto no caminho (empresa) + assinatura
 * do provedor (open_notas_br v2: HMAC com janela de 300 s; Focus: cabeçalho de autorização). O corpo nunca muda estado.
 * Dados SINTÉTICOS; nenhuma rede (o `verifyWebhook` dos adaptadores é local).
 */
const OPEN_SECRET = 'whsec-SINTETICO-d5-0123456789abcdef0123456789ab';
const OPEN_SECRET_OLD = 'whsec-SINTETICO-d5-anterior-0123456789abcdef0123';
const FOCUS_SECRET = 'focus-aviso-SINTETICO-d5-0123456789abcdef0123';
const TOKEN_KEY = Buffer.alloc(32, 7);
const A: FiscalRoutingScope = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c1' };
const B: FiscalRoutingScope = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c2' };
const CONN: Record<string, { scope: FiscalRoutingScope; providerId: FiscalProviderId }> = {
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1': { scope: A, providerId: 'open_notas_br' },
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2': { scope: A, providerId: 'focus_nfe' },
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1': { scope: B, providerId: 'open_notas_br' },
};
const REF_A = 'D5AVISOSINTETICO0000000000000001';
const FOCUS_REF_A = 'd5-focus-SINTETICO-0001';

function world(companySecret?: (scope: { companyId: string }) => Promise<string | null>) {
  const registry = createFiscalProviderRegistry({
    NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_WEBHOOK_SECRET: OPEN_SECRET, OPEN_NOTAS_BR_WEBHOOK_SECRET_PREVIOUS: OPEN_SECRET_OLD,
    FOCUS_NFE_WEBHOOK_AUTH: FOCUS_SECRET,
  });
  const lookups: string[] = [];
  const webhookConnections = {
    async findConnection(connectionId: string, providerId: FiscalProviderId) {
      lookups.push(connectionId);
      const found = CONN[connectionId];
      return found && found.providerId === providerId ? found.scope : null;
    },
  };
  const tokens = new FiscalWebhookTokens(TOKEN_KEY, webhookConnections);
  let clock = Date.parse('2026-12-10T15:00:00.000Z');
  const documents = [
    { scope: A, providerId: 'open_notas_br' as const, reference: REF_A, status: 'processando', nextCheckAt: clock + 15 * 60_000 },
    { scope: A, providerId: 'focus_nfe' as const, reference: FOCUS_REF_A, status: 'situacao_incerta', nextCheckAt: clock + 60 * 60_000 },
    { scope: A, providerId: 'open_notas_br' as const, reference: 'D5AVISOSINTETICOAUTORIZADA000001', status: 'autorizada', nextCheckAt: null },
  ];
  const rechecks = inMemoryFiscalRecheckRequests(documents, () => clock);
  const intake = new FiscalWebhookIntake({ providers: registry, tokens, rechecks, now: () => clock, ...(companySecret ? { companySecret } : {}) });
  const runtime = assembleFiscalProviderRuntime({
    registry,
    connections: { credential: async () => null },
    webhookConnections,
    establishments: { find: async () => null, list: async () => [], headOfficeCnpj: async () => null },
    profiles: { current: async () => null },
  });
  return { now: () => clock, registry, tokens, intake, rechecks, documents, lookups, runtime, advance: (ms: number) => { clock += ms; } };
}

function openNotice(body: Record<string, unknown>, options: { delivery?: string; secret?: string; t?: number } = {}) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const t = options.t ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', options.secret ?? OPEN_SECRET).update(Buffer.concat([Buffer.from(`${t}.`), raw])).digest('hex');
  return {
    raw,
    headers: {
      'x-notasbr-signature': `t=${t},v1=${v1}`,
      'x-notasbr-delivery': options.delivery ?? 'entrega-SINTETICA-0001',
      'x-notasbr-event': 'documento.autorizado',
      'content-type': 'application/json',
    } as Record<string, string>,
  };
}

const openBody = (reference = REF_A, sequence = 1) => ({ referencia: reference, modelo: 'nfe', sequencia_aviso: sequence, estado: 'cancelado', marca: 'SINTETICO' });
const focusNotice = (reference = FOCUS_REF_A, authorization = FOCUS_SECRET) => ({
  raw: Buffer.from(JSON.stringify({ ref: reference, status: 'autorizado', marca: 'SINTETICO' })),
  headers: { authorization, 'content-type': 'application/json' } as Record<string, string>,
});

async function rejected(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(FiscalWebhookError);
}

describe('F4-D5: aviso do provedor fiscal (serviço)', () => {
  it('aviso válido só agenda reconsulta', async () => {
    const { tokens, intake, rechecks, documents } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const notice = openNotice(openBody());
    const before = { ...documents[0]! };
    const result = await intake.handle('open_notas_br', token, notice.raw, notice.headers);
    expect(result).toEqual({ status: 'agendada' });
    expect(rechecks.writes).toBe(1);
    // O corpo dizia "cancelado": nada disso entra. Só a próxima reconsulta foi adiantada.
    expect(documents[0]!.status).toBe(before.status);
    expect(documents[0]!.nextCheckAt).toBeLessThan(before.nextCheckAt!);

    const focusToken = tokens.tokenFor('focus_nfe', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
    const focus = focusNotice();
    expect(await intake.handle('focus_nfe', focusToken, focus.raw, focus.headers)).toEqual({ status: 'agendada' });
    expect(documents[1]!.status).toBe('situacao_incerta');
    expect(rechecks.writes).toBe(2);
  });

  it('F7-ON-AUTO: empresa com segredo próprio só aceita o dela; sem segredo próprio vale o do ambiente', async () => {
    const own = 'whsec-SINTETICO-so-da-empresa-a-0123456789abcdef';
    const { tokens, intake, rechecks, now } = world(async (scope) => (scope.companyId === A.companyId ? own : null));
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const shared = openNotice(openBody());
    await rejected(intake.handle('open_notas_br', token, shared.raw, shared.headers));
    expect(rechecks.writes).toBe(0);
    const mine = openNotice(openBody(), { secret: own, t: Math.floor(now() / 1000) });
    expect(await intake.handle('open_notas_br', token, mine.raw, mine.headers)).toEqual({ status: 'agendada' });
    const other = world(async () => null);
    expect(await other.intake.handle('open_notas_br', other.tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'), shared.raw, shared.headers)).toEqual({ status: 'agendada' });
  });

  it('aviso repetido não faz nada', async () => {
    const { tokens, intake, rechecks } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const notice = openNotice(openBody());
    expect((await intake.handle('open_notas_br', token, notice.raw, notice.headers)).status).toBe('agendada');
    expect(await intake.handle('open_notas_br', token, notice.raw, notice.headers)).toEqual({ status: 'repetido' });
    // Outra entrega da mesma nota já agendada: o banco não muda.
    const another = openNotice(openBody(REF_A, 2), { delivery: 'entrega-SINTETICA-0002' });
    expect(await intake.handle('open_notas_br', token, another.raw, another.headers)).toEqual({ status: 'ja_agendada' });
    // Focus não tem id do aviso: o repetido cai na nota já agendada.
    const focusToken = tokens.tokenFor('focus_nfe', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
    const focus = focusNotice();
    expect((await intake.handle('focus_nfe', focusToken, focus.raw, focus.headers)).status).toBe('agendada');
    expect((await intake.handle('focus_nfe', focusToken, focus.raw, focus.headers)).status).toBe('ja_agendada');
    expect(rechecks.writes).toBe(2);
  });

  it('aviso com token errado → 400 e nada gravado', async () => {
    const { tokens, intake, rechecks } = world();
    const notice = openNotice(openBody());
    const good = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const [id, mac] = good.split('.') as [string, string];
    const wrongMac = `${id}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;
    const otherKey = new FiscalWebhookTokens(Buffer.alloc(32, 9), { findConnection: async () => A }).tokenFor('open_notas_br', A, id);
    const focusTokenOnOpenPath = tokens.tokenFor('focus_nfe', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
    for (const token of [wrongMac, otherKey, focusTokenOnOpenPath, id, `${id}.`, 'nao-e-token', `${'f'.repeat(36)}.${mac}`, `${good}.extra`, '']) {
      await rejected(intake.handle('open_notas_br', token, notice.raw, notice.headers));
    }
    // Token de A cadastrado na conexão com outro escopo (B) não vale: a empresa vem do token e da conexão, juntos.
    const tokenForBButConnA = new FiscalWebhookTokens(TOKEN_KEY, { findConnection: async () => A }).tokenFor('open_notas_br', B, id);
    await rejected(intake.handle('open_notas_br', tokenForBButConnA, notice.raw, notice.headers));
    expect(rechecks.writes).toBe(0);
  });

  it('assinatura do provedor errada, velha ou ausente → 400 e nada gravado (o token certo não basta)', async () => {
    const { tokens, intake, rechecks } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const wrong = openNotice(openBody(), { secret: 'whsec-SINTETICO-errado-0123456789abcdef01234567' });
    await rejected(intake.handle('open_notas_br', token, wrong.raw, wrong.headers));
    const old = openNotice(openBody(), { t: Math.floor(Date.now() / 1000) - 3_600 });
    await rejected(intake.handle('open_notas_br', token, old.raw, old.headers));
    const unsigned = openNotice(openBody());
    delete unsigned.headers['x-notasbr-signature'];
    await rejected(intake.handle('open_notas_br', token, unsigned.raw, unsigned.headers));
    const focusToken = tokens.tokenFor('focus_nfe', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
    const focusWrong = focusNotice(FOCUS_REF_A, 'focus-aviso-SINTETICO-errado-0123456789abcdef');
    await rejected(intake.handle('focus_nfe', focusToken, focusWrong.raw, focusWrong.headers));
    await rejected(intake.handle('nfse_qualquer', token, wrong.raw, wrong.headers));
    expect(rechecks.writes).toBe(0);
  });

  it('segredo anterior vale durante a rotação', async () => {
    const { tokens, intake } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const notice = openNotice(openBody(), { secret: OPEN_SECRET_OLD });
    expect((await intake.handle('open_notas_br', token, notice.raw, notice.headers)).status).toBe('agendada');
  });

  it('corpo acima de 256 KB → 400 antes de qualquer conferência', async () => {
    const { tokens, intake, lookups } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const notice = openNotice({ ...openBody(), sobra: 'x'.repeat(256 * 1024) });
    await rejected(intake.handle('open_notas_br', token, notice.raw, notice.headers));
    expect(lookups).toEqual([]);
  });

  it('a empresa vem do token, nunca do corpo: B não agenda nota de A', async () => {
    const { tokens, intake, rechecks, documents } = world();
    const tokenB = tokens.tokenFor('open_notas_br', B, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
    const notice = openNotice({ ...openBody(), empresa: A.companyId });
    expect(await intake.handle('open_notas_br', tokenB, notice.raw, notice.headers)).toEqual({ status: 'desconhecida' });
    expect(rechecks.writes).toBe(0);
    expect(documents[0]!.nextCheckAt).toBe(Date.parse('2026-12-10T15:00:00.000Z') + 15 * 60_000);
  });

  it('nota final não é reagendada; aviso da conta sem documento e aviso mais velho são ignorados com 200', async () => {
    const { tokens, intake, rechecks } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const final = openNotice(openBody('D5AVISOSINTETICOAUTORIZADA000001'), { delivery: 'entrega-SINTETICA-final' });
    expect(await intake.handle('open_notas_br', token, final.raw, final.headers)).toEqual({ status: 'sem_pendencia' });
    const account = openNotice({ tipo: 'certificado.vencendo', marca: 'SINTETICO' }, { delivery: 'entrega-SINTETICA-conta' });
    expect(await intake.handle('open_notas_br', token, account.raw, account.headers)).toEqual({ status: 'ignorado', reason: 'aviso_sem_documento' });
    const newer = openNotice(openBody(REF_A, 5), { delivery: 'entrega-SINTETICA-nova' });
    expect((await intake.handle('open_notas_br', token, newer.raw, newer.headers)).status).toBe('agendada');
    const older = openNotice(openBody(REF_A, 3), { delivery: 'entrega-SINTETICA-velha' });
    expect(await intake.handle('open_notas_br', token, older.raw, older.headers)).toEqual({ status: 'ignorado', reason: 'aviso_antigo' });
    expect(rechecks.writes).toBe(1);
  });

  it('token: formato <conexão>.<HMAC base64url>, chave curta recusada, chave derivada do segredo da app', () => {
    const { tokens } = world();
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    expect(token).toMatch(/^aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1\.[A-Za-z0-9_-]{43}$/u);
    expect(tokens.pathFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1')).toBe(`/api/fiscal/webhooks/open_notas_br/${token}`);
    expect(() => new FiscalWebhookTokens(Buffer.alloc(16), { findConnection: async () => null })).toThrow('FISCAL_WEBHOOK_TOKEN_KEY_TOO_SHORT');
    const key = fiscalWebhookTokenKey('segredo-da-app-SINTETICO-com-mais-de-32-caracteres');
    expect(key).toHaveLength(32);
    expect(key.toString('utf8')).not.toContain('segredo-da-app');
  });
});

describe('F4-D5: rota POST /api/fiscal/webhooks/:provider/:token', () => {
  const apps: Array<{ close(): Promise<unknown> }> = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  async function app() {
    const state = world();
    const fastify = Fastify({ logger: false });
    await registerFiscalWebhookRoutes(fastify, { runtime: state.runtime, rechecks: state.rechecks, tokenKey: TOKEN_KEY });
    await fastify.ready();
    apps.push(fastify);
    return { fastify, ...state };
  }

  it('toda rota do plugin tem decisão no fragmento f4-webhooks-fiscais (pública, com o motivo)', async () => {
    const { fastify } = await app();
    expect(fastify.hasRoute({ method: 'POST', url: '/api/fiscal/webhooks/:provider/:token' })).toBe(true);
    expect(Object.keys(fiscalWebhooksRouteAccess.routes)).toEqual(['POST /api/fiscal/webhooks/:provider/:token']);
    const decision = fiscalWebhooksRouteAccess.routes['POST /api/fiscal/webhooks/:provider/:token']!;
    expect(decision.kind).toBe('public');
    if (decision.kind !== 'profile') expect(decision.reason).toContain('token secreto no caminho');
  });

  it('aviso válido → 200 agendada; repetido → 200 sem efeito; o conjunto fica ligado ao cartão de saúde', async () => {
    const { fastify, tokens, rechecks, runtime } = await app();
    expect(boundFiscalProviderRuntime()).toBe(runtime);
    expect(fastify.fiscalProviders).toBe(runtime);
    const token = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const notice = openNotice(openBody());
    const first = await fastify.inject({ method: 'POST', url: `/api/fiscal/webhooks/open_notas_br/${token}`, headers: notice.headers, payload: notice.raw });
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body).data).toEqual({ received: true, status: 'agendada' });
    const again = await fastify.inject({ method: 'POST', url: `/api/fiscal/webhooks/open_notas_br/${token}`, headers: notice.headers, payload: notice.raw });
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body).data).toEqual({ received: true, status: 'repetido' });
    expect(rechecks.writes).toBe(1);
  });

  it('aviso com token errado → 400 sem detalhe e nada gravado (nem eco do token)', async () => {
    const { fastify, tokens, rechecks } = await app();
    const good = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const bad = `${good.slice(0, -2)}xx`;
    const notice = openNotice(openBody());
    for (const url of [
      `/api/fiscal/webhooks/open_notas_br/${bad}`,
      `/api/fiscal/webhooks/provedor_qualquer/${good}`,
      `/api/fiscal/webhooks/focus_nfe/${good}`,
    ]) {
      const response = await fastify.inject({ method: 'POST', url, headers: notice.headers, payload: notice.raw });
      expect(response.statusCode, url).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.code).toBe('FISCAL_WEBHOOK_INVALID');
      expect(body.error.details).toEqual({});
      expect(response.body).not.toContain(good.split('.')[1]!);
    }
    const huge = openNotice({ ...openBody(), sobra: 'x'.repeat(300 * 1024) });
    const tooLarge = await fastify.inject({ method: 'POST', url: `/api/fiscal/webhooks/open_notas_br/${good}`, headers: huge.headers, payload: huge.raw });
    expect(tooLarge.statusCode).toBe(400);
    expect(rechecks.writes).toBe(0);
  });

  it('A10: corpo de 8 MB sem content-length para de ser lido no teto e responde 400 (rota pública)', async () => {
    const { fastify, tokens, rechecks } = await app();
    const good = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const chunk = Buffer.alloc(16 * 1024, 0x78);
    const total = 8 * 1024 * 1024;
    let consumed = 0;
    const body = new Readable({
      read() {
        if (consumed >= total) { this.push(null); return; }
        consumed += chunk.byteLength;
        this.push(chunk);
      },
    });
    const response = await fastify.inject({
      method: 'POST',
      url: `/api/fiscal/webhooks/open_notas_br/${good}`,
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      payload: body,
    });
    // O que prova o A10 (FIX-CI-O12): (1) o servidor leu até o teto; (2) PAROU de ler - depois da resposta nada mais
    // sai da origem; (3) longe dos 8 MB. A folga acima do teto NÃO é leitura do produto: são os buffers internos dos
    // streams (a origem e a requisição simulada do inject enchem até o highWaterMark mesmo sem ninguém consumir) e
    // muda com a versão do Node/plataforma - medido 48 KB no Windows (Node 26) e 192 KB no Linux do CI (Node 22).
    // Por isso a folga aceita é 384 KB (o dobro do maior valor medido), e a prova de parada é a estabilidade.
    const consumedAtResponse = consumed;
    expect(consumedAtResponse).toBeGreaterThan(FISCAL_WEBHOOK_MAX_BYTES);
    expect(consumedAtResponse).toBeLessThan(FISCAL_WEBHOOK_MAX_BYTES + 384 * 1024);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(consumed, 'depois da resposta o corpo não pode continuar sendo lido (drenado)').toBe(consumedAtResponse);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe('FISCAL_WEBHOOK_INVALID');
    expect(response.headers.connection).toBe('close');
    expect(rechecks.writes).toBe(0);
  });

  it('A10: content-length declarado acima do teto → 400 sem ler o corpo', async () => {
    const { fastify, tokens } = await app();
    const good = tokens.tokenFor('open_notas_br', A, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    let consumed = 0;
    const body = new Readable({
      read() {
        consumed += 1;
        this.push(consumed > 4 ? null : Buffer.from('{}'));
      },
    });
    const response = await fastify.inject({
      method: 'POST',
      url: `/api/fiscal/webhooks/open_notas_br/${good}`,
      headers: { 'content-type': 'application/json', 'content-length': String(8 * 1024 * 1024) },
      payload: body,
    });
    expect(consumed).toBeLessThanOrEqual(1);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe('FISCAL_WEBHOOK_INVALID');
  });
});
