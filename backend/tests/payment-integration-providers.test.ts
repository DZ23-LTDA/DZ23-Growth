import { describe, expect, it } from 'vitest';

import {
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
  InMemoryIntegrationConnectionRepository,
  integrationProviderIds,
} from '../api/src/integration-connections/index.js';
import { integrationPaymentConnections } from '../api/src/payments/payment-connections.js';

/*
 * F3-E1: credenciais POR EMPRESA dos provedores de cobrança, cifradas em `integration_connections`
 * (Rulings E2, E3 e E4 do ledger):
 *   - pix_bcb         PSP Pix da empresa (raiz da API, client id/segredo, certificado PFX em base64 e
 *                     senha, chave Pix, nome e cidade do recebedor, conta da cobrança do Pix Automático);
 *   - parceiro_asaas  chave de API da subconta da empresa no Asaas (+ token do webhook, opcional);
 *   - stripe_connect  a conta conectada da empresa (acct_…). O provedor `stripe` continua da PLATAFORMA
 *                     (recusa credencial de empresa); o acct_… mora numa conexão própria.
 * Nenhuma validação chama a rede sem fetch injetado.
 */
const scope = { tenantId: 'tenant-e1', companyId: 'company-a' };
const context = { ...scope, actorId: 'user-dono' };
const PFX = Buffer.alloc(64, 7).toString('base64');

function service(fetchImpl?: typeof fetch) {
  const repository = new InMemoryIntegrationConnectionRepository();
  const crypto = new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'teste-e1' });
  const providers = new IntegrationProviderRegistry(fetchImpl ? { fetch: fetchImpl } : {});
  const audit = { record: async () => undefined };
  return { repository, connections: new IntegrationConnectionService({ repository, crypto, providers, audit }) };
}

const pixCredentials = {
  clientId: 'cliente-psp', clientSecret: 'segredo-psp-123', certificatePfxBase64: PFX, pixKey: 'financeiro@empresa-a.test',
  merchantName: 'Empresa A', merchantCity: 'Sao Paulo',
};

describe('provedores de cobrança em integration_connections (F3-E1)', () => {
  it('os três ids novos entram no registro e na lista aceita pela API', () => {
    const ids = new IntegrationProviderRegistry().list().map((item) => item.id);
    for (const id of ['pix_bcb', 'parceiro_asaas', 'stripe_connect'] as const) {
      expect(ids).toContain(id);
      expect(integrationProviderIds).toContain(id);
    }
  });

  it('stripe continua da plataforma: credencial de empresa recusada', async () => {
    const { connections } = service();
    await expect(connections.save(context, 'stripe', { apiKey: 'sk_live_qualquer' })).rejects.toMatchObject({ code: 'INTEGRATION_PROVIDER_PLATFORM_MANAGED' });
  });

  it('pix_bcb: guarda cifrado e devolve a configuração do adaptador (PFX em Buffer), sem chamar a rede', async () => {
    const { connections, repository } = service();
    await connections.saveCredentialSet(context, 'pix_bcb', { credentials: { ...pixCredentials, receiverConta: '12345', receiverTipoConta: 'CORRENTE' }, baseUrl: 'https://pix.psp.example' });
    const stored = await repository.find(scope, 'pix_bcb');
    expect(JSON.stringify(stored?.credential)).not.toContain('segredo-psp-123');
    const pix = await integrationPaymentConnections(connections).pix(scope);
    expect(pix).toMatchObject({ baseUrl: 'https://pix.psp.example', clientId: 'cliente-psp', clientSecret: 'segredo-psp-123', pixKey: 'financeiro@empresa-a.test',
      merchantName: 'Empresa A', merchantCity: 'Sao Paulo', certificatePassphrase: null, receiverAccount: { conta: '12345', tipoConta: 'CORRENTE' } });
    expect(Buffer.isBuffer(pix?.certificatePfx)).toBe(true);
    expect(pix?.certificatePfx.length).toBe(64);
  });

  it.each([
    ['chave Pix inválida', { pixKey: 'nao é chave' }, undefined],
    ['certificado que não é base64', { certificatePfxBase64: '***' }, undefined],
    ['endpoint de token de outra origem', { tokenUrl: 'https://outro.example/oauth/token' }, undefined],
    ['tipo de conta desconhecido', { receiverConta: '1', receiverTipoConta: 'SALARIO' }, undefined],
    ['raiz sem https', {}, 'http://pix.psp.example'],
  ])('pix_bcb recusa %s', async (_label, patch, baseUrl) => {
    const { connections } = service();
    await expect(connections.saveCredentialSet(context, 'pix_bcb', { credentials: { ...pixCredentials, ...patch }, baseUrl: baseUrl ?? 'https://pix.psp.example' }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it('pix_bcb exige a raiz da API do PSP', async () => {
    const { connections } = service();
    await expect(connections.saveCredentialSet(context, 'pix_bcb', { credentials: pixCredentials })).rejects.toMatchObject({ code: 'INTEGRATION_BASE_URL_REQUIRED' });
  });

  it('parceiro_asaas: confere a chave no saldo da subconta (fetch injetado) e devolve a credencial da fábrica', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
      return new Response(JSON.stringify({ balance: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const { connections } = service(fetchImpl);
    await connections.saveCredentialSet(context, 'parceiro_asaas', { credentials: { apiKey: '$aact_chave_da_subconta_a', webhookToken: 'token-webhook-a-123' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.asaas.com/v3/finance/balance');
    expect(calls[0]!.headers.access_token).toBe('$aact_chave_da_subconta_a');
    expect(await integrationPaymentConnections(connections).partner(scope)).toEqual({ apiKey: '$aact_chave_da_subconta_a', webhookToken: 'token-webhook-a-123' });
  });

  it('parceiro_asaas: chave recusada pelo parceiro (401) não é gravada', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 401 })) as typeof fetch;
    const { connections, repository } = service(fetchImpl);
    await expect(connections.saveCredentialSet(context, 'parceiro_asaas', { credentials: { apiKey: '$aact_chave_errada_123' } })).rejects.toMatchObject({ code: 'INTEGRATION_CREDENTIAL_REJECTED' });
    expect(await repository.find(scope, 'parceiro_asaas')).toBeNull();
  });

  it('stripe_connect: guarda só a conta conectada acct_… e a devolve para o link de cartão', async () => {
    const { connections } = service();
    await expect(connections.saveCredentialSet(context, 'stripe_connect', { credentials: { accountId: 'sk_live_errado' } })).rejects.toMatchObject({ statusCode: 400 });
    await connections.saveCredentialSet(context, 'stripe_connect', { credentials: { accountId: 'acct_1EmpresaA2026' } });
    expect(await integrationPaymentConnections(connections).stripeAccount(scope)).toBe('acct_1EmpresaA2026');
  });

  it('empresa sem conexão: nenhuma credencial (o roteador responde "aguardando credencial")', async () => {
    const { connections } = service();
    const resolved = integrationPaymentConnections(connections);
    expect(await resolved.pix(scope)).toBeNull();
    expect(await resolved.partner(scope)).toBeUndefined();
    expect(await resolved.stripeAccount(scope)).toBeUndefined();
  });
});
