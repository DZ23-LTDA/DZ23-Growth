import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  assertCapability, marketplaceProfile, MARKETPLACE_FUNCTIONS, MARKETPLACE_TRAITS, offeredFunctions,
} from '../api/src/marketplaces/capabilities.js';
import {
  grantFromCredentialSet, grantToCredentialSet, marketplaceConnectionState, marketplaceIntegrationDefinitions,
} from '../api/src/marketplaces/connection-definitions.js';
import { MARKETPLACE_IDS, type MarketplaceId } from '../api/src/marketplaces/marketplace.port.js';
import { IntegrationCredentialCrypto, IntegrationProviderRegistry, integrationProviderIds } from '../api/src/integration-connections/index.js';

/*
 * F7-A6 (REQ-F7-039, REQ-F7-060): o que cada loja tem é dado declarado, com a página oficial e a data. O que não foi lido na
 * fonte fica `a_confirmar` e o código recusa.
 */
const codeOf = (run: () => unknown): string => {
  try {
    run();
    return 'ACEITO';
  } catch (error) {
    return (error as { code: string }).code;
  }
};

const OFFICIAL_HOSTS: Record<MarketplaceId, RegExp> = {
  mercado_livre: /^developers\.mercadolivre\.com\.br$/u,
  shopee: /^(?:open\.shopee\.com|seller\.shopee\.com\.br)$/u,
  nuvemshop: /^tiendanube\.github\.io$/u,
  tray: /^(?:developers|partners)\.tray\.com\.br$/u,
  shopify: /^shopify\.dev$/u,
  loja_integrada: /^api-docs\.lojaintegrada\.com\.br$/u,
  hotmart: /^developers\.hotmart\.com$/u,
};

describe('F7-A6: tabela de capacidades', () => {
  it('são as sete lojas do plano', () => {
    expect([...MARKETPLACE_IDS]).toEqual(['mercado_livre', 'shopee', 'nuvemshop', 'tray', 'shopify', 'loja_integrada', 'hotmart']);
  });

  it.each([...MARKETPLACE_IDS])('%s declara tudo, com página oficial e data; "sim" só com a página lida', (store) => {
    const profile = marketplaceProfile(store);
    expect(Object.keys(profile.functions).sort()).toEqual([...MARKETPLACE_FUNCTIONS].sort());
    expect(Object.keys(profile.traits).sort()).toEqual([...MARKETPLACE_TRAITS].sort());
    for (const [name, item] of [...Object.entries(profile.functions), ...Object.entries(profile.traits)]) {
      expect(['sim', 'nao_se_aplica', 'a_confirmar'], name).toContain(item.state);
      expect(new URL(item.source.url).protocol, name).toBe('https:');
      expect(new URL(item.source.url).hostname, name).toMatch(OFFICIAL_HOSTS[store]);
      expect(item.source.checkedAt, name).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      if (item.state === 'sim') expect(item.source.reading, name).toBe('lida');
      else expect(item.note?.length ?? 0, `${name} sem explicação`).toBeGreaterThan(10);
    }
  });

  it.each(['mercado_livre', 'shopee'] as const)('%s: a documentação não abriu, então nada é "sim"', (store) => {
    const profile = marketplaceProfile(store);
    expect([...Object.values(profile.functions), ...Object.values(profile.traits)].filter((item) => item.state !== 'a_confirmar')).toEqual([]);
    expect(offeredFunctions(store)).toEqual([]);
  });

  it('a tela só recebe o que é "sim"', () => {
    for (const store of MARKETPLACE_IDS) {
      for (const name of offeredFunctions(store)) expect(marketplaceProfile(store).functions[name].state).toBe('sim');
    }
    expect(offeredFunctions('hotmart')).not.toContain('atualizar_estoque');
    expect(offeredFunctions('nuvemshop')).toContain('atualizar_estoque');
  });

  it('função a_confirmar e função que a loja não tem são recusadas antes de qualquer chamada', () => {
    expect(codeOf(() => assertCapability(marketplaceProfile('shopee'), 'listar_pedidos'))).toBe('MARKETPLACE_CAPABILITY_UNCONFIRMED');
    expect(codeOf(() => assertCapability(marketplaceProfile('hotmart'), 'atualizar_estoque'))).toBe('MARKETPLACE_CAPABILITY_NOT_APPLICABLE');
    expect(codeOf(() => assertCapability(marketplaceProfile('nuvemshop'), 'listar_pedidos'))).toBe('ACEITO');
  });

  it('a permissão do simulador para exercitar o não confirmado não libera o que a loja não tem', () => {
    expect(codeOf(() => assertCapability(marketplaceProfile('shopee'), 'listar_pedidos', { allowUnconfirmed: true }))).toBe('ACEITO');
    expect(codeOf(() => assertCapability(marketplaceProfile('hotmart'), 'atualizar_estoque', { allowUnconfirmed: true }))).toBe('MARKETPLACE_CAPABILITY_NOT_APPLICABLE');
  });

  it('a tabela é só de leitura: ninguém liga uma função em tempo de execução', () => {
    const profile = marketplaceProfile('shopee');
    expect(() => { (profile.functions.listar_pedidos as { state: string }).state = 'sim'; }).toThrow(TypeError);
    expect(marketplaceProfile('shopee').functions.listar_pedidos.state).toBe('a_confirmar');
  });

  it('nenhum arquivo comum decide pelo nome da loja', () => {
    const root = resolve(import.meta.dirname, '../api/src/marketplaces');
    for (const file of ['marketplace.port.ts', 'backoff.ts', 'decimal-money.ts', 'index.ts', 'marketplace-env.ts', 'providers/simulador/adapter.ts']) {
      expect(readFileSync(resolve(root, file), 'utf8'), file).not.toMatch(/(?:===|!==|case)\s*'(?:mercado_livre|shopee|nuvemshop|tray|shopify|loja_integrada|hotmart)'/u);
    }
  });
});

describe('F7-A6: conexão e credencial por empresa', () => {
  it('as sete lojas entram no registro de integrações, uma vez cada', () => {
    const ids: string[] = new IntegrationProviderRegistry().list().map((item) => item.id);
    for (const store of MARKETPLACE_IDS) {
      expect(ids.filter((id) => id === store)).toEqual([store]);
      expect(integrationProviderIds).toContain(store);
    }
    expect(marketplaceIntegrationDefinitions().map((item) => item.id)).toEqual([...MARKETPLACE_IDS]);
  });

  it('sem adaptador real, conectar responde "aguardando credencial" e nunca fica conectado', async () => {
    const { signal } = new AbortController();
    for (const definition of marketplaceIntegrationDefinitions()) {
      const credentials = Object.fromEntries((definition.credentialFields ?? []).map((field) => [field, 'valor-SINTETICO-0001']));
      await expect(definition.validateCredentialSet!({ providerId: definition.id, credentials, signal })).rejects.toMatchObject({ code: 'CONNECTION_REQUIRED', statusCode: 409 });
      await expect(definition.validate({ providerId: definition.id, apiKey: 'valor-SINTETICO-0001', signal })).rejects.toMatchObject({ code: 'INTEGRATION_CREDENTIAL_SET_REQUIRED' });
    }
  });

  it('a autorização vai e volta pelo cofre cifrado, presa à empresa', () => {
    const crypto = new IntegrationCredentialCrypto({ secret: 'segredo-de-teste-SINTETICO-com-mais-de-32', keyId: 'integration-v1' });
    const grant = {
      accessToken: 'acesso-SINTETICO-1', refreshToken: 'renovacao-SINTETICA-1', externalStoreId: '123',
      expiresAt: new Date('2026-12-22T15:00:00.000Z'), refreshExpiresAt: null,
    };
    const a = { tenantId: 't-a', companyId: 'c-a', providerId: 'mercado_livre', connectionId: 'x' };
    const envelope = crypto.encryptCredentialSet(grantToCredentialSet(grant), a);
    expect(JSON.stringify(envelope)).not.toMatch(/SINTETIC/u);
    expect(grantFromCredentialSet(crypto.decryptCredentialSet(envelope, a))).toEqual(grant);
    expect(() => crypto.decryptCredentialSet(envelope, { ...a, companyId: 'c-b' })).toThrow();
  });

  it('credencial gravada pela metade ou com data inválida pede nova conexão', () => {
    const sets: Array<Record<string, string>> = [{}, { accessToken: '' }, { accessToken: 'a', expiresAt: 'ontem' }];
    for (const set of sets) expect(codeOf(() => grantFromCredentialSet(set))).toBe('MARKETPLACE_CONNECTION_REQUIRED');
  });

  it('estado honesto: OPERATIONAL só com jornada real registrada', () => {
    const base = { hasCredential: true, lastFailure: null, realJourneyAt: null, simulated: false } as const;
    const journey = new Date('2026-12-22T12:00:00.000Z');
    expect(marketplaceConnectionState({ ...base, hasCredential: false, realJourneyAt: journey })).toBe('CONNECTION_REQUIRED');
    expect(marketplaceConnectionState(base)).toBe('CONNECTED');
    expect(marketplaceConnectionState({ ...base, realJourneyAt: journey })).toBe('OPERATIONAL');
    expect(marketplaceConnectionState({ ...base, realJourneyAt: journey, simulated: true })).toBe('CONNECTED');
    expect(marketplaceConnectionState({ ...base, realJourneyAt: journey, lastFailure: 'rate_limited' })).toBe('DEGRADED');
    expect(marketplaceConnectionState({ ...base, lastFailure: 'uncertain' })).toBe('DEGRADED');
    expect(marketplaceConnectionState({ ...base, realJourneyAt: journey, lastFailure: 'rejected' })).toBe('FAILED');
  });
});
