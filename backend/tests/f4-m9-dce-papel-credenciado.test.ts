import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertDceRoleCredentialed, liveDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, CNPJ_SINTETICO_B } from './fixtures/open-notas/documentos-v2.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-M9 (achado no navegador): a DC-e nunca saía pelo app — a porta do papel credenciado (ONB-181, `papeis` no item `dce` de
 * `/v2/capacidades`) ficava no padrão "pendente" porque ninguém lia as capacidades do emissor, e o simulador não declarava o
 * papel de nenhum tenant. Agora: o simulador declara os papéis do tenant que a pilha credencia, o adaptador v2 devolve os papéis
 * lidos e a porta da DC-e pergunta ao emissor do modelo pelo roteador (falha fechada: erro ou outro emissor = pendente).
 */
const KEY_CREDENCIADA = 'onb-SINTETICO-dce-credenciada-0001';
const KEY_PENDENTE = 'onb-SINTETICO-dce-pendente-0002';
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-dce' };

describe('F4-M9: papel da DC-e credenciado no emissor (ONB-181)', () => {
  let simulator: OpenNotasSimulator;

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({
      tenants: [{ apiKey: KEY_CREDENCIADA, cnpj: CNPJ_SINTETICO, dcePapeis: ['emissao_propria'] }, { apiKey: KEY_PENDENTE, cnpj: CNPJ_SINTETICO_B }],
      slowDelayMs: 0,
    });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const ctx = (apiKey: string, cnpj: string): ProviderContext => ({
    tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-dce', emitterCnpj: cnpj, environment: 'simulacao', credential: { apiKey },
  });
  const router = (apiKey: string, cnpj: string, providerId: 'open_notas_br' | 'focus_nfe' = 'open_notas_br') => ({
    forIssue: async () => ({ providerId, client: adapter(), context: ctx(apiKey, cnpj) }),
  });

  it('o simulador declara os papéis só do tenant credenciado; o adaptador devolve o que leu (sem a lista = null)', async () => {
    expect((await adapter().loadCapabilities(ctx(KEY_CREDENCIADA, CNPJ_SINTETICO))).dceRoles).toEqual(['emissao_propria']);
    expect((await adapter().loadCapabilities(ctx(KEY_PENDENTE, CNPJ_SINTETICO_B))).dceRoles).toBeNull();
  });

  it('a porta da DC-e pergunta ao emissor do modelo: credenciado passa; sem a declaração continua pendente (409)', async () => {
    const credentialed = liveDceRoleCapabilities(router(KEY_CREDENCIADA, CNPJ_SINTETICO));
    expect(await credentialed.rolesFor(SCOPE, 'estab-dce')).toEqual(['proprio']);
    await expect(assertDceRoleCredentialed(credentialed, SCOPE, 'estab-dce', 'proprio')).resolves.toBeUndefined();
    await expect(assertDceRoleCredentialed(credentialed, SCOPE, 'estab-dce', 'marketplace')).rejects.toMatchObject({ code: 'FISCAL_CAPABILITY_UNAVAILABLE' });

    const pending = liveDceRoleCapabilities(router(KEY_PENDENTE, CNPJ_SINTETICO_B));
    expect(await pending.rolesFor(SCOPE, 'estab-dce')).toBeNull();
    await expect(assertDceRoleCredentialed(pending, SCOPE, 'estab-dce', 'proprio')).rejects.toMatchObject({ code: 'FISCAL_CAPABILITY_UNAVAILABLE' });
  });

  // FIX-O16: roteador que recusa ou emissor fora do ar = INDISPONÍVEL (≠ pendente); continua bloqueando (DCE_EMITTER_UNAVAILABLE).
  it('falha fechada: emissor que não é o open_notas_br = pendente; roteador que recusa ou emissor fora do ar = indisponível', async () => {
    expect(await liveDceRoleCapabilities(router(KEY_CREDENCIADA, CNPJ_SINTETICO, 'focus_nfe')).rolesFor(SCOPE, 'estab-dce')).toBeNull();
    expect(await liveDceRoleCapabilities({ forIssue: async () => { throw new Error('FISCAL_PROVIDER_NOT_CONNECTED'); } }).rolesFor(SCOPE, 'estab-dce')).toBe('unavailable');
    const offline = { forIssue: async () => ({ providerId: 'open_notas_br' as const, client: new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:9' }), context: ctx(KEY_CREDENCIADA, CNPJ_SINTETICO) }) };
    expect(await liveDceRoleCapabilities(offline).rolesFor(SCOPE, 'estab-dce')).toBe('unavailable');
  });
});
