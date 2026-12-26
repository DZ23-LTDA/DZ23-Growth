import { afterEach, describe, expect, it, vi } from 'vitest';

import { cnpjNatureLookup } from '../api/src/fiscal/origins/buyer-nature.js';

/* R27: a consulta da natureza jurídica feita pela venda. Usa uma base local falsa; nada sai para a internet. Dados SINTETICOS. */
const ENV = { NODE_ENV: 'test', CNPJ_LOOKUP_BASE_URL: 'https://127.0.0.1:9/cnpj', CNPJ_LOOKUP_ALLOW_LOOPBACK: true };
const RELOGIO = { now: () => new Date('2027-01-04T12:00:00.000Z') };
const CNPJ = '11222333000181';
const corpo = { cnpj: CNPJ, razao_social: 'AUTARQUIA SINTETICO', cnae_fiscal: 8411600, natureza_juridica: 'Autarquia Municipal', uf: 'SP' };

afterEach(() => vi.unstubAllGlobals());

describe('consulta da natureza jurídica na venda', () => {
  it('responde e guarda: a mesma empresa não é consultada duas vezes', async () => {
    const rede = vi.fn(async () => new Response(JSON.stringify(corpo), { status: 200 }));
    vi.stubGlobal('fetch', rede);
    const consulta = cnpjNatureLookup(ENV, RELOGIO)!;
    expect(await consulta(CNPJ)).toMatchObject({ legalNature: 'Autarquia Municipal', address: { state: 'SP' } });
    await consulta(CNPJ);
    expect(rede).toHaveBeenCalledTimes(1);
  });

  it('base fora do ar: espera dez minutos antes de tentar de novo a mesma empresa', async () => {
    const rede = vi.fn(async () => new Response('', { status: 503 }));
    vi.stubGlobal('fetch', rede);
    let agora = 1_000_000;
    const consulta = cnpjNatureLookup(ENV, { now: () => new Date(agora) })!;
    await expect(consulta(CNPJ)).rejects.toThrow();
    await expect(consulta(CNPJ)).rejects.toThrow();
    expect(rede).toHaveBeenCalledTimes(1);
    agora += 10 * 60_000;
    await expect(consulta(CNPJ)).rejects.toThrow();
    expect(rede).toHaveBeenCalledTimes(2);
  });

  it('sem a base local, teste não consulta; em produção a base local não vale', () => {
    expect(cnpjNatureLookup({ ...ENV, CNPJ_LOOKUP_ALLOW_LOOPBACK: false }, RELOGIO)).toBeNull();
    expect(cnpjNatureLookup({ ...ENV, NODE_ENV: 'production' }, RELOGIO)).not.toBeNull();
  });
});