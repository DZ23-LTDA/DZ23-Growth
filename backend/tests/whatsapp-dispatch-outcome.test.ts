import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * F0-D8d item 5: o que se sabe de um envio de WhatsApp que falhou. Só erro conhecido de
 * ANTES do adaptador (marcado por sendWhatsAppForScope) pode virar not_attempted/rejected;
 * qualquer outra exceção, inclusive depois de adapter.send começar, é resultado desconhecido
 * (uncertain): nunca libera reenvio automático.
 */
const adapterSend = vi.fn();
vi.mock('../api/src/ai/sofia/channels/sofia-channel.adapters.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSofiaChannelAdapter: () => ({ send: adapterSend }),
}));

const { buildTestApp } = await import('./helpers/app.js');
const { cobrancaComPlanoPara } = await import('./helpers/entitlements.js');
const { clienteEscreveuNoApp, evolutionJaExistia } = await import('./helpers/cliente-escreveu.js');
const { classifyDispatchFailure } = await import('../api/src/omnichannel/index.js');
const { WhatsAppChannelSelection } = await import('../api/src/omnichannel/channel-selection.js');
const { whatsAppDispatchOutcome, whatsAppSendExceptionOutcome } = await import('../api/src/plugins/public-inbox.js');
const { isWhatsAppSendNotStarted, sendWhatsAppForScope } = await import('../api/src/routes/whatsapp/whatsapp-outbound.handlers.js');

const scope = { tenantId: 'tenant-d8d-wa', companyId: 'company-d8d-wa' };
// F0-G (DEC-65): sem licença válida nada sai; estes testes do D8d partem de empresa com licença.
const licensed = { billing: { licenses: { validateLicense: async () => ({ allowed: true }) } },
  // F7-B1: a instância Evolution já existia, e a empresa não conectou a Meta.
  whatsappChannels: new WhatsAppChannelSelection({ evolutionPolicy: 'existentes', isExistingEvolution: async () => true, isMetaConnected: async () => false }),
  integrationConnections: { resolveRuntimeCredentialSet: async () => undefined } };

afterEach(() => { vi.restoreAllMocks(); adapterSend.mockReset(); });

describe('whatsAppDispatchOutcome (resultado sem id do provedor)', () => {
  it.each([
    ['skipped', 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED', 'not_attempted'],
    ['failed', 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_429', 'not_attempted'],
    ['failed', 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_400', 'rejected'],
    ['failed', 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_404', 'rejected'],
    ['failed', 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_408', 'uncertain'],
    ['failed', 'SOFIA_EVOLUTION_SEND_FAILED_HTTP_500', 'uncertain'],
    ['failed', 'SOFIA_CHANNEL_SEND_TIMEOUT', 'uncertain'],
    ['failed', 'CHANNEL_SEND_FAILED', 'uncertain'],
    ['sent', 'CHANNEL_SEND_FAILED', 'uncertain'],
  ] as const)('%s / %s → %s', (status, reasonCode, expected) => {
    expect(whatsAppDispatchOutcome(status, reasonCode)).toBe(expected);
  });
});

describe('whatsAppSendExceptionOutcome (exceção de sendWhatsAppForScope)', () => {
  it('exceção sem a marca de "antes do provedor" é incerta, qualquer que seja o status', () => {
    expect(whatsAppSendExceptionOutcome(new Error('boom'))).toBe('uncertain');
    expect(whatsAppSendExceptionOutcome(Object.assign(new Error('x'), { statusCode: 403, code: 'WHATSAPP_RECIPIENT_INVALID' }))).toBe('uncertain');
    expect(whatsAppSendExceptionOutcome(undefined)).toBe('uncertain');
    expect(whatsAppSendExceptionOutcome('texto')).toBe('uncertain');
  });

  it('com a marca: 4xx é recusa (não saiu), o resto é "não tentado"', async () => {
    const forbidden = await sendWhatsAppForScope(licensed as never, { ...scope, actorId: 'a', requestId: 'r', to: '5511999999999', text: 'x', provider: 'meta_whatsapp' }).catch((error: unknown) => error);
    expect(isWhatsAppSendNotStarted(forbidden)).toBe(true);
    expect(whatsAppSendExceptionOutcome(forbidden)).toBe('rejected');
    const broken = { ...licensed, evolutionTenantInstances: { confirmNumber: async () => {}, observeState: async () => ({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst' } }) },
      sofiaOrchestrator: { resolveRouteForScope: async () => { throw new Error('db down'); } } };
    const failure = await sendWhatsAppForScope(broken as never, { ...scope, actorId: 'a', requestId: 'r', to: '5511999999999', text: 'x', provider: 'evolution' }).catch((error: unknown) => error);
    expect(isWhatsAppSendNotStarted(failure)).toBe(true);
    expect(whatsAppSendExceptionOutcome(failure)).toBe('not_attempted');
    expect(adapterSend).not.toHaveBeenCalled();
  });

  it('exceção depois de adapter.send começar NUNCA é not_attempted', async () => {
    adapterSend.mockImplementation(() => { throw new Error('quebrou depois de chamar o provedor'); });
    const connected = { ...licensed, evolutionTenantInstances: { confirmNumber: async () => {}, observeState: async () => ({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst' } }) },
      sofiaOrchestrator: { resolveRouteForScope: async () => undefined }, config: {}, integrationConnections: {} };
    const error = await sendWhatsAppForScope(connected as never, { ...scope, actorId: 'a', requestId: 'r', to: '5511999999999', text: 'x', provider: 'evolution' }).catch((value: unknown) => value);
    expect(adapterSend).toHaveBeenCalledTimes(1);
    expect(isWhatsAppSendNotStarted(error)).toBe(false);
    expect(whatsAppSendExceptionOutcome(error)).toBe('uncertain');
  });

  it('provedor evolution da API: exceção depois do adaptador vira dispatchOutcome uncertain', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlanoPara('business', [scope]) });
    try {
      await context.app.ready();
      evolutionJaExistia(context.app);
      vi.spyOn(context.app.evolutionTenantInstances, 'observeState').mockResolvedValue({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst' } } as never);
      vi.spyOn(context.app.sofiaOrchestrator, 'resolveRouteForScope').mockResolvedValue(undefined as never);
      adapterSend.mockImplementation(() => { throw new Error('quebrou depois de chamar o provedor'); });
      const provider = context.app.omnichannel.providers.require('evolution');
      const rejection = await provider.send({ scope, recipient: { externalId: '5511999999999', displayName: 'x', phone: '+5511999999999' }, idempotencyKey: 'k-d8d', kind: 'text', body: 'x' })
        .catch((error: unknown) => error);
      expect(adapterSend).toHaveBeenCalledTimes(1);
      expect(rejection).toMatchObject({ dispatchOutcome: 'uncertain' });
    } finally {
      await context.close();
    }
  });

  it('DEC-65: sem licença, nenhum WhatsApp sai; o erro é 402 marcado como "não começou" (recusa, nunca incerto)', async () => {
    const unlicensed = { billing: { licenses: { validateLicense: async () => ({ allowed: false }) } },
      evolutionTenantInstances: { confirmNumber: async () => {}, observeState: async () => ({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst' } }) },
      sofiaOrchestrator: { resolveRouteForScope: async () => undefined }, config: {}, integrationConnections: {} };
    const error = await sendWhatsAppForScope(unlicensed as never, { ...scope, actorId: 'a', requestId: 'r', to: '5511999999999', text: 'x', provider: 'evolution' }).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
    expect(isWhatsAppSendNotStarted(error)).toBe(true);
    expect(whatsAppSendExceptionOutcome(error)).toBe('rejected');
    expect(adapterSend).not.toHaveBeenCalled();
    expect(classifyDispatchFailure(422, 'OUTBOUND_PROVIDER_REJECTED')).toBe('permanent');
  });

  it('DEC-65: o worker da API não envia WhatsApp de empresa sem licença: a linha vai a dead_letter com BILLING_LICENSE_REQUIRED', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      clienteEscreveuNoApp(context.app);
      evolutionJaExistia(context.app);
      vi.spyOn(context.app.evolutionTenantInstances, 'observeState').mockResolvedValue({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst' } } as never);
      vi.spyOn(context.app.sofiaOrchestrator, 'resolveRouteForScope').mockResolvedValue(undefined as never);
      const app = context.app;
      // Linha criada antes de a licença cair (direto pelo serviço; a rota já recusa com 402).
      const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: 'Fila sem licença', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
      const conversation = await app.inbox.create({ ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Contato', channel: 'evolution',
        recipient: { externalId: '5511999999999', phone: '+5511999999999' } });
      const message = await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: 'sem-licenca-0000001' });
      await app.omnichannelOutbox.runOnce(scope);
      expect(adapterSend).not.toHaveBeenCalled();
      const repository = app.omnichannelDispatch.repository as unknown as { outbox: Array<{ messageId?: string; status: string; reasonCode?: string; dispatchToken?: string }> };
      const row = repository.outbox.find((item) => item.messageId === message.id);
      expect(row).toMatchObject({ status: 'dead_letter', reasonCode: 'BILLING_LICENSE_REQUIRED' });
      expect(row?.dispatchToken).toBeUndefined();
    } finally {
      await context.close();
    }
  });
});
