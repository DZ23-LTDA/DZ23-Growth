import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CNPJ_LOOKUP_DEFAULT_BASE_URL,
  CnpjLookupCache,
  CnpjUserRateLimiter,
  lookupCnpj,
} from '../api/src/public-lookups/cnpj.lookup.js';

// Nenhum teste chama a BrasilAPI de verdade: o `fetch` é sempre falso e injetado.
const BASE_URL = 'https://cnpj.provedor.test/api/cnpj/v1';

function brasilApiPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cnpj: '11222333000181',
    razao_social: 'Mercadinho Bom Preço Ltda',
    nome_fantasia: 'Bom Preço',
    descricao_situacao_cadastral: 'ATIVA',
    data_inicio_atividade: '2015-03-10',
    cnae_fiscal: 4712100,
    cnae_fiscal_descricao: 'Comércio varejista de mercadorias em geral, com predominância de produtos alimentícios',
    cnaes_secundarios: [
      { codigo: 4721102, descricao: 'Padaria e confeitaria com predominância de revenda' },
      { codigo: 0, descricao: '' },
    ],
    natureza_juridica: 'Sociedade Empresária Limitada',
    opcao_pelo_simples: true,
    opcao_pelo_mei: true,
    logradouro: 'Rua das Flores',
    numero: '100',
    complemento: 'Loja 2',
    bairro: 'Centro',
    municipio: 'São Paulo',
    codigo_municipio_ibge: 3550308,
    uf: 'SP',
    cep: '01001000',
    email: 'Contato@BomPreco.test',
    ddd_telefone_1: '1133334444',
    campo_desconhecido: 'não deve vazar',
    ...overrides,
  };
}

function okFetch(payload: Record<string, unknown> = brasilApiPayload()) {
  return vi.fn<typeof fetch>(async () => Response.json(payload));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('consulta de CNPJ pelo backend (F1-A3)', () => {
  it('usa a BrasilAPI como provedor padrão', () => {
    expect(CNPJ_LOOKUP_DEFAULT_BASE_URL).toBe('https://brasilapi.com.br/api/cnpj/v1');
  });

  it('mapeia a resposta 200 com CNAE em código, regime e ramo sugerido', async () => {
    const fetcher = okFetch();
    const result = await lookupCnpj('11.222.333/0001-81', { fetch: fetcher, baseUrl: BASE_URL });

    expect(result).toEqual({
      cnpj: '11222333000181',
      legalName: 'Mercadinho Bom Preço Ltda',
      tradeName: 'Bom Preço',
      status: 'ATIVA',
      openedAt: '2015-03-10',
      cnaePrimary: {
        code: '4712100',
        description: 'Comércio varejista de mercadorias em geral, com predominância de produtos alimentícios',
      },
      cnaeSecondary: [{ code: '4721102', description: 'Padaria e confeitaria com predominância de revenda' }],
      legalNature: 'Sociedade Empresária Limitada',
      taxRegimeHint: 'mei',
      address: {
        street: 'Rua das Flores',
        number: '100',
        complement: 'Loja 2',
        district: 'Centro',
        city: 'São Paulo',
        cityIbge: '3550308',
        state: 'SP',
        postalCode: '01001000',
      },
      email: 'contato@bompreco.test',
      phone: '1133334444',
      branchSuggestion: expect.objectContaining({ branch: 'comercio', subtype: 'alimentacao_varejo', confidence: 'alta' }),
    });
    expect(JSON.stringify(result)).not.toContain('não deve vazar');

    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${BASE_URL}/11222333000181`);
    expect(init?.headers).toMatchObject({ accept: 'application/json' });
    expect(init?.redirect).toBe('error');
  });

  it('preenche com zero à esquerda o CNAE numérico curto e mapeia o regime do Simples', async () => {
    const result = await lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ cnae_fiscal: 111301, opcao_pelo_mei: false, opcao_pelo_simples: true })),
      baseUrl: BASE_URL,
    });
    expect(result.cnaePrimary.code).toBe('0111301');
    expect(result.taxRegimeHint).toBe('simples');
    expect(result.branchSuggestion).toBeNull();
  });

  it('distingue não optante e regime desconhecido', async () => {
    const naoOptante = await lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ opcao_pelo_mei: false, opcao_pelo_simples: false })),
      baseUrl: BASE_URL,
    });
    expect(naoOptante.taxRegimeHint).toBe('nao_optante');

    const desconhecido = await lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ opcao_pelo_mei: null, opcao_pelo_simples: null })),
      baseUrl: BASE_URL,
    });
    expect(desconhecido.taxRegimeHint).toBeNull();
  });

  it('404 do provedor vira CNPJ_NOT_FOUND com orientação para preencher na mão', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ message: 'CNPJ não encontrado' }, { status: 404 }));
    await expect(lookupCnpj('11222333000181', { fetch: fetcher, baseUrl: BASE_URL })).rejects.toMatchObject({
      code: 'CNPJ_NOT_FOUND',
      statusCode: 404,
      message: 'Não encontramos este CNPJ na base pública. Preencha os dados.',
    });
  });

  it('400 do provedor para CNPJ que já validamos também vira CNPJ_NOT_FOUND (base pública não conhece)', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ message: 'CNPJ inválido' }, { status: 400 }));
    await expect(lookupCnpj('12.ABC.345/01DE-35', { fetch: fetcher, baseUrl: BASE_URL })).rejects.toMatchObject({
      code: 'CNPJ_NOT_FOUND',
      statusCode: 404,
    });
  });

  it('atraso maior que 8 s vira CNPJ_PROVIDER_TIMEOUT', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const pending = lookupCnpj('11222333000181', { fetch: fetcher, baseUrl: BASE_URL });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_TIMEOUT', statusCode: 504 });

    await vi.advanceTimersByTimeAsync(7_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    await assertion;
  });

  it('falha de rede ou 5xx do provedor vira CNPJ_PROVIDER_UNAVAILABLE', async () => {
    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed'); }),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE', statusCode: 502 });

    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response('erro', { status: 503 })),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE', statusCode: 502 });
  });

  it('limite do provedor vira CNPJ_RATE_LIMITED', async () => {
    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response('', { status: 429 })),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_RATE_LIMITED', statusCode: 429 });
  });

  it('erros 5xx são feitos para chegar ao cliente (expose), sem esconder a próxima ação', async () => {
    const error = await lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response('erro', { status: 500 })),
      baseUrl: BASE_URL,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ expose: true });
    expect((error as Error).message).toMatch(/Preencha/u);
  });

  it('FIX1: sem content-length, lê o corpo em stream e aborta ao passar de 256 KB (não baixa o resto)', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(120);
    let pulled = 0;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 10 * 1024 * 1024) return controller.close();
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    }, { highWaterMark: 0 });
    const response = new Response(body, { headers: { 'content-type': 'application/json' } });
    expect(response.headers.get('content-length')).toBeNull();

    await expect(lookupCnpj('11222333000181', { fetch: vi.fn<typeof fetch>(async () => response), baseUrl: BASE_URL }))
      .rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });
    expect(pulled).toBeLessThanOrEqual(256 * 1024 + 2 * chunk.byteLength);
    expect(canceled).toBe(true);
  });

  it('não aceita resposta maior que 256 KB, JSON quebrado nem CNPJ diferente do pedido', async () => {
    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response('{}', { headers: { 'content-length': String(300_000) } })),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });

    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response(`{"razao_social":"${'x'.repeat(300_000)}"}`)),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });

    await expect(lookupCnpj('11222333000181', {
      fetch: vi.fn<typeof fetch>(async () => new Response('não é json')),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });

    await expect(lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ cnpj: '19131243000197' })),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });

    await expect(lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ razao_social: '' })),
      baseUrl: BASE_URL,
    })).rejects.toMatchObject({ code: 'CNPJ_PROVIDER_UNAVAILABLE' });
  });

  it('CNPJ alfanumérico válido chega ao provedor normalizado', async () => {
    const fetcher = okFetch(brasilApiPayload({ cnpj: '12ABC34501DE35' }));
    const result = await lookupCnpj('12.abc.345/01de-35', { fetch: fetcher, baseUrl: BASE_URL });
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(`${BASE_URL}/12ABC34501DE35`);
    expect(result.cnpj).toBe('12ABC34501DE35');
  });

  it('CNPJ inválido nem chama o provedor', async () => {
    const fetcher = okFetch();
    for (const input of ['11222333000182', '', '123', '00000000000000', '12ABC34501DE34']) {
      await expect(lookupCnpj(input, { fetch: fetcher, baseUrl: BASE_URL })).rejects.toMatchObject({
        code: 'CNPJ_INVALID',
        statusCode: 400,
      });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('limpa caracteres de controle e corta textos longos do provedor', async () => {
    const result = await lookupCnpj('11222333000181', {
      fetch: okFetch(brasilApiPayload({ razao_social: '  Empresa\nCom\u0000Quebra  ', nome_fantasia: 'y'.repeat(1_000) })),
      baseUrl: BASE_URL,
    });
    expect(result.legalName).toBe('Empresa Com Quebra');
    expect(result.tradeName?.length).toBeLessThanOrEqual(240);
  });

  it('guarda em cache só respostas 200, por 24 h', async () => {
    let now = Date.parse('2026-12-01T00:00:00.000Z');
    const cache = new CnpjLookupCache({ now: () => now });
    const fetcher = okFetch();

    await lookupCnpj('11222333000181', { fetch: fetcher, baseUrl: BASE_URL, cache });
    await lookupCnpj('11.222.333/0001-81', { fetch: fetcher, baseUrl: BASE_URL, cache });
    expect(fetcher).toHaveBeenCalledTimes(1);

    now += 24 * 60 * 60 * 1000 + 1;
    await lookupCnpj('11222333000181', { fetch: fetcher, baseUrl: BASE_URL, cache });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const notFound = vi.fn<typeof fetch>(async () => new Response('', { status: 404 }));
    await expect(lookupCnpj('19131243000197', { fetch: notFound, baseUrl: BASE_URL, cache })).rejects.toMatchObject({ code: 'CNPJ_NOT_FOUND' });
    await expect(lookupCnpj('19131243000197', { fetch: notFound, baseUrl: BASE_URL, cache })).rejects.toMatchObject({ code: 'CNPJ_NOT_FOUND' });
    expect(notFound).toHaveBeenCalledTimes(2);
  });

  it('o cache é LRU limitado (descarta o menos usado)', () => {
    const cache = new CnpjLookupCache({ maxEntries: 2 });
    const value = (cnpj: string) => ({ cnpj } as never);
    cache.set('A', value('A'));
    cache.set('B', value('B'));
    expect(cache.get('A')).toMatchObject({ cnpj: 'A' });
    cache.set('C', value('C'));
    expect(cache.get('B')).toBeUndefined();
    expect(cache.get('A')).toMatchObject({ cnpj: 'A' });
    expect(cache.get('C')).toMatchObject({ cnpj: 'C' });
    expect(new CnpjLookupCache().maxEntries).toBe(1_000);
  });

  it('limita 10 consultas por minuto por usuário', () => {
    let now = 0;
    const limiter = new CnpjUserRateLimiter({ now: () => now });
    for (let index = 0; index < 10; index += 1) expect(limiter.consume('user-1')).toBe(true);
    expect(limiter.consume('user-1')).toBe(false);
    expect(limiter.consume('user-2')).toBe(true);
    now += 60_000;
    expect(limiter.consume('user-1')).toBe(true);
  });
});
