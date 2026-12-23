import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readEvolutionPolicy, WhatsAppChannelSelection } from '../api/src/omnichannel/channel-selection.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

/*
 * F7-B1 (decisão 5; R-F7-38): Evolution só para a instância que já existia. Dados SINTETICOS; nenhuma rede.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const selection = (policy: 'desligado' | 'existentes' | 'permitido', existing: boolean | (() => Promise<boolean>)) =>
  new WhatsAppChannelSelection({ evolutionPolicy: policy, isExistingEvolution: typeof existing === 'function' ? existing : async () => existing, isMetaConnected: async () => false });
// A pessoa dona da própria empresa, nunca a equipe da plataforma: é ela quem liga o canal (R-F7-01).
const token = () => new SignJWT({ tenantId: 'tenant_1', role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
  .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('tenant_owner-1').setIssuedAt().setExpirationTime('1h')
  .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('F7-B1: WHATSAPP_EVOLUTION_POLICY', () => {
  it('padrão "existentes"; valor desconhecido não sobe', () => {
    expect([readEvolutionPolicy({}), readEvolutionPolicy({ WHATSAPP_EVOLUTION_POLICY: ' ' }), readEvolutionPolicy({ WHATSAPP_EVOLUTION_POLICY: 'desligado' })]).toEqual(['existentes', 'existentes', 'desligado']);
    expect(() => readEvolutionPolicy({ WHATSAPP_EVOLUTION_POLICY: 'sim' })).toThrow(/WHATSAPP_EVOLUTION_POLICY/u);
  });

  it.each([['desligado', true, false], ['desligado', false, false], ['existentes', true, true], ['existentes', false, false], ['permitido', false, true]] as const)('%s, já existia: %s → pode: %s', async (policy, existing, allowed) => {
    const result = selection(policy, existing).assertEvolutionAllowed(scope);
    if (allowed) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ code: 'WHATSAPP_EVOLUTION_NOT_ALLOWED', statusCode: 409, message: expect.stringContaining('Meta') });
  });

  it('não consegue ler a marca → não libera', async () => {
    await expect(selection('existentes', async () => { throw new Error('banco fora'); }).assertEvolutionAllowed(scope)).rejects.toThrow('banco fora');
  });

  it('escolha do canal: o pedido, depois a preferência, depois a Meta conectada, depois a Evolution que já existia; nenhum → conectar', async () => {
    const both = new WhatsAppChannelSelection({ evolutionPolicy: 'existentes', isExistingEvolution: async () => true, isMetaConnected: async () => true });
    await expect(both.choose(scope, { requested: 'evolution', preferred: 'meta_whatsapp' })).resolves.toBe('evolution');
    await expect(both.choose(scope, { preferred: 'evolution' })).resolves.toBe('evolution');
    await expect(both.choose(scope, {})).resolves.toBe('meta_whatsapp');
    await expect(selection('existentes', true).choose(scope, {})).resolves.toBe('evolution');
    await expect(selection('existentes', false).choose(scope, {})).rejects.toMatchObject({ code: 'WHATSAPP_CONNECTION_REQUIRED', message: expect.stringContaining('Conecte o WhatsApp da empresa') });
  });
});

describe('F7-B1: rotas da Evolution', () => {
  it('conexão nova → 409 com o que fazer, sem chamar o provedor; a que já existia reconecta', async () => {
    const network = vi.fn<typeof fetch>(async () => Response.json({ instance: { status: 'created' } }, { status: 201 }));
    vi.stubGlobal('fetch', network);
    const context = await buildTestApp({ EVOLUTION_API_KEY: 'evolution-SINTETICA', EVOLUTION_URL: 'http://evolution-test:8080' }, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1') });
    try {
      const connect = async () => context.app.inject({ method: 'POST', url: '/api/whatsapp/evolution/connect', headers: { authorization: `Bearer ${await token()}` } });
      const refused = await connect();
      expect([refused.statusCode, refused.json().error]).toMatchObject([409, { code: 'WHATSAPP_EVOLUTION_NOT_ALLOWED', message: expect.stringContaining('Meta') }]);
      expect(network).not.toHaveBeenCalled();
      vi.spyOn(context.app.whatsappChannels, 'isExistingEvolution').mockResolvedValue(true);
      expect((await connect()).statusCode).toBe(200);
    } finally { await context.close(); }
  });

  it('mensagem na fila de instância que não podia existir falha com o motivo e não sai', async () => {
    const context = await buildTestApp({ EVOLUTION_API_KEY: 'evolution-SINTETICA', EVOLUTION_URL: 'http://evolution-test:8080' }, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1') });
    const network = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', network);
    try {
      const { app } = context;
      vi.spyOn(app.evolutionTenantInstances, 'observeState').mockResolvedValue({ exists: true, connected: true, state: 'open', instance: { instanceName: 'inst-SINTETICA' } } as Awaited<ReturnType<typeof app.evolutionTenantInstances.observeState>>);
      const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: 'Fila', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' });
      await app.omnichannel.ingest(scope, 'evolution', queue.id, { providerMessageId: 'evo-1', idempotencyKey: 'entrada-evolution-0001', sender: { externalId: '5511987654321', phone: '5511987654321' }, kind: 'text', body: 'oi', occurredAt: new Date() });
      const conversation = await app.inbox.create({ ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Cliente', channel: 'evolution', recipient: { externalId: '5511987654321', displayName: 'Cliente', phone: '5511987654321' } });
      await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: 'evolution-nova-000001' });
      await app.omnichannelOutbox.runOnce(scope);
      expect(network).not.toHaveBeenCalled();
      const [shown] = (await app.inbox.list(scope))[0]!.messages.filter((item: { direction: string }) => item.direction === 'outbound');
      expect(shown).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'WHATSAPP_EVOLUTION_NOT_ALLOWED' });
    } finally { await context.close(); }
  });
});
