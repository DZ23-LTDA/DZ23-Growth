import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  normalizeSofiaChannelEvent,
  SofiaChannelGateway,
  SofiaEnterpriseService,
} from '../api/src/ai/sofia/index.js';
import { PlanLicenseRequiredError } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { SofiaNativePipelineService } from '../api/src/whatsapp/index.js';
import { normalizeMetaWhatsAppWebhook } from '../api/src/whatsapp/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';

import type {
  SofiaEnterpriseDecision,
  SofiaEnterpriseInput,
} from '../api/src/ai/sofia/index.js';

/**
 * F0-G2 itens 1 e 2 (DEC-65): empresa sem licença válida não envia NADA pelo canal da Sofia.
 * A mensagem recebida é registrada normalmente; a resposta (inclusive a de handoff e a neutra
 * de cota) não sai e o provedor não é chamado. O gateway lança 402 BILLING_LICENSE_REQUIRED;
 * o chat web devolve esse 402 a quem chamou, mas o webhook da Evolution responde 200 (o
 * despacho é assíncrono) e só registra o código BILLING_LICENSE_REQUIRED no log.
 */

const route = {
  id: 'route-1',
  provider: 'meta_whatsapp',
  channelKey: 'phone-main',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_sofia',
  autoReplyEnabled: true,
  status: 'active',
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
} as const;

const deniedLicenses = () => ({ validateLicense: vi.fn(async () => ({ allowed: false })) }) as never;
const allowedLicenses = () => ({ validateLicense: vi.fn(async () => ({ allowed: true })) }) as never;

function enterpriseDeciding(decision: Partial<SofiaEnterpriseDecision> = {}) {
  const inbound: SofiaEnterpriseInput[] = [];
  const outbound: string[] = [];
  const failures: string[] = [];
  return {
    inbound,
    outbound,
    failures,
    service: {
      async process(input: SofiaEnterpriseInput): Promise<SofiaEnterpriseDecision> {
        return {
          action: 'handoff',
          replyText: 'Vou pedir para a equipe DZ23 continuar este atendimento.',
          route: { ...route, provider: input.event.provider },
          intent: 'support',
          confidence: 0.95,
          reason: 'license_denied',
          context: [],
          plan: [],
          auditStatus: 'queued_human',
          ...decision,
        } as SofiaEnterpriseDecision;
      },
      async recordInbound(input: SofiaEnterpriseInput) { inbound.push(input); },
      async recordOutbound(_input: SofiaEnterpriseInput, _decision: SofiaEnterpriseDecision, messageId: string) { outbound.push(messageId); },
      async recordDeliveryFailure(_input: SofiaEnterpriseInput, _decision: SofiaEnterpriseDecision, reasonCode: string) { failures.push(reasonCode); },
    } as unknown as SofiaEnterpriseService,
  };
}

const whatsappEnv = () => ConfigService.fromEnv(validEnv({
  WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-token',
  WHATSAPP_PHONE_NUMBER_ID: '123456789',
  EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
  EVOLUTION_URL: 'http://evolution.test',
}));

function whatsappEvent(provider: 'meta_whatsapp' | 'evolution') {
  return normalizeSofiaChannelEvent({
    provider,
    channel: 'whatsapp',
    channelKey: provider === 'evolution' ? 'evolution-main' : '123456789',
    contactId: '5561981003000',
    messageId: `${provider}-sem-licenca-1`,
    type: 'text',
    text: 'Oi Sofia',
  });
}

describe('item 1: gateway da Sofia sem licença não chama o provedor', () => {
  for (const provider of ['meta_whatsapp', 'evolution'] as const) {
    it(`${provider}: handoff sem licença → 402 BILLING_LICENSE_REQUIRED, sem fetch e sem saída registrada`, async () => {
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
      const enterprise = enterpriseDeciding();
      const licenses = deniedLicenses();
      const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise.service, fetchMock, undefined, licenses);

      await expect(gateway.process(whatsappEvent(provider))).rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(enterprise.outbound).toEqual([]);
      expect((licenses as { validateLicense: ReturnType<typeof vi.fn> }).validateLicense)
        .toHaveBeenCalledWith({ tenantId: 'tenant_1', companyId: 'company-1' });
    });
  }

  it('resposta neutra (decisão reply) também não sai sem licença', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const enterprise = enterpriseDeciding({ action: 'reply', replyText: 'Obrigado pela mensagem!', auditStatus: 'answered' } as never);
    const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise.service, fetchMock, undefined, deniedLicenses());

    await expect(gateway.process(whatsappEvent('evolution'))).rejects.toBeInstanceOf(PlanLicenseRequiredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('com entrada adiada (Evolution síncrono), registra a mensagem recebida antes de recusar', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const enterprise = enterpriseDeciding();
    const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise.service, fetchMock, undefined, deniedLicenses());

    await expect(gateway.process(whatsappEvent('evolution'), { deferInboundCommit: true }))
      .rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
    expect(enterprise.inbound).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rota sem empresa não tem licença a conferir: recusa (fecha em falha)', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const { companyId: _omit, ...withoutCompany } = route;
    const enterprise = enterpriseDeciding({ route: withoutCompany } as never);
    const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise.service, fetchMock, undefined, allowedLicenses());

    await expect(gateway.process(whatsappEvent('meta_whatsapp'))).rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('com licença válida a resposta sai normalmente', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.ok' }] }), { status: 200 }));
    const enterprise = enterpriseDeciding();
    const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise.service, fetchMock, undefined, allowedLicenses());

    await expect(gateway.process(whatsappEvent('meta_whatsapp'))).resolves.toMatchObject({ status: 'queued', dispatchedMessages: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // F0-G3 (c): confere destinatário e texto enviados, não só que houve uma chamada.
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/123456789/messages');
    const body = JSON.parse(String(init?.body)) as { to?: string; text?: { body?: string } };
    expect(body.to).toBe('5561981003000');
    expect(body.text?.body).toContain('Vou pedir para a equipe DZ23 continuar este atendimento.');
  });
});

describe('item 1: a cota recusada por falta de licença não vira resposta neutra no WhatsApp', () => {
  function enterpriseService(consumeMessageQuota: () => Promise<void>) {
    const llm = { generate: vi.fn(async () => ({ provider: 'openai-compatible', text: 'resposta do modelo' })) };
    const orchestrator = {
      resolveRoute: vi.fn(async () => route),
      hasConversationLog: vi.fn(async () => false),
      logConversation: vi.fn(async () => undefined),
      enqueueHuman: vi.fn(async () => undefined),
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator as never,
      undefined,
      llm as never,
      undefined,
      undefined,
      // F0-G3 item 2: sem featurePolicy só responde no ambiente de teste configurado.
      { consumeMessageQuota, allowWithoutBillingInTest: true },
    );
    return { service, llm, orchestrator };
  }

  it('WhatsApp: BILLING_LICENSE_REQUIRED sobe (sem LLM, sem resposta neutra) e a entrada fica registrada', async () => {
    const { service, llm, orchestrator } = enterpriseService(async () => { throw new PlanLicenseRequiredError(); });
    const event = whatsappEvent('evolution');
    event.resolvedRoute = { ...route, provider: 'evolution' };

    await expect(service.process({ event, message: event.messages[0]! })).rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
    expect(llm.generate).not.toHaveBeenCalled();
    expect(orchestrator.logConversation).toHaveBeenCalledWith(expect.objectContaining({ direction: 'in' }));
  });

  it('web_chat continua recebendo o motivo (quem lê é o usuário da empresa)', async () => {
    const { service } = enterpriseService(async () => { throw new PlanLicenseRequiredError(); });
    const event = normalizeSofiaChannelEvent({ provider: 'web_chat', channel: 'web', channelKey: 'company-1', contactId: 'user-1', messageId: 'web-1', type: 'text', text: 'Quero ver o financeiro do mês' });
    event.resolvedRoute = { ...route, provider: 'web_chat' };

    const decision = await service.process({ event, message: event.messages[0]! });
    expect(decision).toMatchObject({ action: 'reply', replyText: expect.stringContaining('assinatura não está ativa') });
  });
});

describe('item 1: caminho nativo antigo (SofiaNativePipelineService)', () => {
  function metaEvent() {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '5561981003000', phone_number_id: '123456789' },
        contacts: [{ profile: { name: 'Cliente' }, wa_id: '5561981003000' }],
        messages: [{ from: '5561981003000', id: 'wamid.native-1', timestamp: '1760000000', type: 'text', text: { body: 'Oi' } }],
      } }] }],
    };
    return normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(payload)))[0]!;
  }

  it('sem licença não envia nem registra saída', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.x' }] }), { status: 200 }));
    const enterprise = enterpriseDeciding();
    const pipeline = new SofiaNativePipelineService(whatsappEnv(), fetchMock, enterprise.service, deniedLicenses());

    await expect(pipeline.dispatch(metaEvent())).resolves.toMatchObject({ status: 'skipped', reasonCode: 'BILLING_LICENSE_REQUIRED', dispatchedMessages: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enterprise.outbound).toEqual([]);
  });

  it('sem conferência de licença configurada também não envia (fecha em falha)', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.x' }] }), { status: 200 }));
    const enterprise = enterpriseDeciding({ action: 'reply', auditStatus: 'answered' } as never);
    const pipeline = new SofiaNativePipelineService(whatsappEnv(), fetchMock, enterprise.service);

    await expect(pipeline.dispatch(metaEvent())).resolves.toMatchObject({ status: 'skipped', reasonCode: 'BILLING_LICENSE_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('nenhum código de produção instancia o caminho nativo antigo', () => {
    const root = join(__dirname, '..', 'api', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      // withFileTypes: o tipo vem da própria listagem, sem stat-then-read (CodeQL js/file-system-race).
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { walk(path); continue; }
        if (!path.endsWith('.ts') || path.endsWith('meta-whatsapp.pipeline.ts')) continue;
        if (/new\s+(SofiaNativePipelineService|MetaWhatsAppInboundPipeline)\b/u.test(readFileSync(path, 'utf8'))) offenders.push(path);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

const evolutionSecret = 'placeholder-evolution-webhook-secret-at-least-32-chars';
const evolutionRoutes = [{
  ...route,
  id: 'route-evolution',
  provider: 'evolution' as const,
  channelKey: 'evolution-main',
}];

describe('item 1 pelo app: webhook da Evolution de empresa sem licença', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('registra a entrada mas não chama sendText', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ key: { id: 'evolution-reply-1' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const context = await buildTestApp({
      NODE_ENV: 'test',
      EVOLUTION_WEBHOOK_SECRET: evolutionSecret,
      EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
      EVOLUTION_URL: 'http://evolution.test',
    }, { sofiaOrchestratorFallbackData: { routes: evolutionRoutes } });
    const logError = vi.spyOn(context.app.log, 'error');
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': evolutionSecret },
        payload: { instance: 'evolution-main', data: {
          key: { remoteJid: '5561981003000@s.whatsapp.net', id: 'evolution-sem-licenca-1' },
          pushName: 'Cliente', message: { conversation: 'Quero conhecer os planos' },
        } },
      });
      expect(response.statusCode).toBe(200);
      // F0-G3 item 5: espera a condição real (o despacho assíncrono terminou e registrou a
      // recusa), não um tempo fixo. Só depois confere que nada foi enviado.
      await vi.waitFor(() => {
        expect(JSON.stringify(logError.mock.calls)).toContain('BILLING_LICENSE_REQUIRED');
      }, { timeout: 5_000, interval: 10 });
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/message/sendText/'))).toEqual([]);
      const inbound = await context.app.sofiaOrchestrator.hasConversationLog('evolution-sem-licenca-1', 'in', 'tenant_1');
      expect(inbound).toBe(true);
    } finally {
      await context.close();
    }
  });
});

async function webToken() {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('item 2: POST /api/sofia/chat (web_chat) exige licença válida', () => {
  it('sem licença: 402 BILLING_LICENSE_REQUIRED e nada entra no inbox', async () => {
    const context = await buildTestApp();
    try {
      await context.app.inbox.createQueue({ tenantId: 'tenant_1', companyId: 'company-1', actorId: 'qa', name: 'Fila', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
      const response = await context.app.inject({
        method: 'POST', url: '/api/sofia/chat',
        headers: { authorization: `Bearer ${await webToken()}` },
        payload: { type: 'text', text: 'Oi Sofia', messageId: 'web-sem-licenca-1' },
      });
      expect(response.statusCode, response.body).toBe(402);
      expect(response.json()).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
      const conversations = await context.app.inbox.list({ tenantId: 'tenant_1', companyId: 'company-1' } as never);
      expect(conversations).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('com licença válida: responde 200', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano() });
    try {
      const response = await context.app.inject({
        method: 'POST', url: '/api/sofia/chat',
        headers: { authorization: `Bearer ${await webToken()}` },
        payload: { type: 'text', text: 'Oi Sofia', messageId: 'web-com-licenca-1' },
      });
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      await context.close();
    }
  });
});
