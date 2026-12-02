import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BCB_SGS_DEFAULT_BASE_URL,
  BCB_SGS_TIMEOUT_MS,
  BcbSgsAdapter,
  IndexRateProviderError,
  SGS_SERIES,
} from '../api/src/integrations/index-rates/index.js';
import { startBcbSgsSimulator, type BcbSgsSimulator } from '../scripts/simuladores/bcb-sgs-simulador.js';

/*
 * F2-D2: teste de CONTRATO do adaptador do SGS do Banco Central. Roda contra o simulador local
 * (HTTP de verdade em 127.0.0.1, nada sai da máquina), que responde no MESMO contrato da API pública
 * conferida em 2026-12-01 (evidencias/F02/D2/00-contrato-bcb-real.txt):
 *   GET {base}/dados/serie/bcdata.sgs.{serie}/dados?formato=json&dataInicial=dd/MM/aaaa&dataFinal=dd/MM/aaaa
 *   200 → [{ "data": "01/01/2027", "valor": "0.42" }]  (valor em TEXTO; pode ser negativo)
 *   404 → { "erro": { "statusCode": 404, "detail": "...Value(s) not found" } }  (série inexistente OU
 *         período sem valor publicado — o BCB não distingue)
 *   400 → { "erro": "dataInicial invalida. ..." }
 * O mesmo bloco roda contra a API real só com BCB_SGS_CONTRACT_REAL=1 (manual; nunca no CI).
 */

const FIXTURES = {
  433: { '2027-01': '0.42', '2027-02': '0.83', '2027-03': '-0.02' },
  189: { '2027-01': '1,23' },
  188: { '2027-01': '0.57' },
  990: { '2027-01': 'abc' },
} as const;

let simulator: BcbSgsSimulator;

beforeAll(async () => {
  simulator = await startBcbSgsSimulator({ fixtures: FIXTURES });
});

afterAll(async () => {
  await simulator.close();
});

function adapter(options: { timeoutMs?: number } = {}) {
  return new BcbSgsAdapter({ baseUrl: simulator.url, network: 'loopback', ...options });
}

async function errorOf(promise: Promise<unknown>): Promise<IndexRateProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IndexRateProviderError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

describe('contrato BCB SGS (simulador local)', () => {
  it('séries oficiais: IPCA 433, IGP-M 189, INPC 188; base pública https; prazo de 8 s', () => {
    expect(SGS_SERIES).toEqual({ ipca: 433, igpm: 189, inpc: 188 });
    expect(BCB_SGS_DEFAULT_BASE_URL).toBe('https://api.bcb.gov.br');
    expect(BCB_SGS_TIMEOUT_MS).toBe(8_000);
  });

  it('chama o caminho e os parâmetros do contrato e mapeia data e valor (texto, sem float)', async () => {
    const before = simulator.requests.length;
    const months = await adapter().monthly('ipca', '2027-01', '2027-03');
    expect(months).toEqual([
      { month: '2027-01', percent: '0.42' },
      { month: '2027-02', percent: '0.83' },
      { month: '2027-03', percent: '-0.02' },
    ]);
    const request = simulator.requests[before]!;
    expect(request.path).toBe('/dados/serie/bcdata.sgs.433/dados');
    expect(request.query).toEqual({ formato: 'json', dataInicial: '01/01/2027', dataFinal: '31/03/2027' });
  });

  it('período parcial devolve só os meses publicados (o que falta fica de fora, nunca zero)', async () => {
    expect(await adapter().monthly('ipca', '2027-02', '2027-06')).toEqual([
      { month: '2027-02', percent: '0.83' },
      { month: '2027-03', percent: '-0.02' },
    ]);
  });

  it('valor com vírgula ("1,23") é aceito e normalizado para ponto', async () => {
    expect(await adapter().monthly('igpm', '2027-01', '2027-01')).toEqual([{ month: '2027-01', percent: '1.23' }]);
  });

  it('série 999 → 404 do provedor → INDEX_SERIES_NOT_FOUND', async () => {
    const error = await errorOf(adapter().fetchSeries(999, '2027-01', '2027-03'));
    expect(error.code).toBe('INDEX_SERIES_NOT_FOUND');
    expect(error.statusCode).toBe(404);
  });

  it('série conhecida sem valor no período (404 "Value(s) not found") → lista vazia: mês ausente, nunca zero', async () => {
    expect(await adapter().monthly('inpc', '2030-01', '2030-03')).toEqual([]);
  });

  it('provedor lento → INDEX_PROVIDER_TIMEOUT (atraso do simulador maior que o prazo)', async () => {
    simulator.setDelay(1_000);
    try {
      const error = await errorOf(adapter({ timeoutMs: 150 }).monthly('ipca', '2027-01', '2027-01'));
      expect(error.code).toBe('INDEX_PROVIDER_TIMEOUT');
      expect(error.statusCode).toBe(504);
    } finally {
      simulator.setDelay(0);
    }
  });

  it('o simulador aceita ?atraso= (ms) no próprio pedido, como o plano pede', async () => {
    const started = Date.now();
    const response = await fetch(`${simulator.url}/dados/serie/bcdata.sgs.433/dados?formato=json&dataInicial=01/01/2027&dataFinal=31/01/2027&atraso=300`);
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it('o simulador responde 400 como o real para data fora de dd/mm/aaaa', async () => {
    const response = await fetch(`${simulator.url}/dados/serie/bcdata.sgs.433/dados?formato=json&dataInicial=2027-01-01&dataFinal=31/01/2027`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ erro: 'dataInicial invalida. Informe uma data existente no formato dd/mm/aaaa.' });
  });

  it('o simulador responde 404 no corpo do real para série desconhecida', async () => {
    const response = await fetch(`${simulator.url}/dados/serie/bcdata.sgs.999/dados?formato=json&dataInicial=01/01/2027&dataFinal=31/01/2027`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ erro: { statusCode: 404, detail: 'br.gov.bcb.pec.sgs.comum.excecoes.SGSNegocioException: Value(s) not found' } });
  });

  it('valor que não é número → INDEX_PROVIDER_INVALID_RESPONSE (nada vira zero)', async () => {
    const error = await errorOf(adapter().fetchSeries(990, '2027-01', '2027-01'));
    expect(error.code).toBe('INDEX_PROVIDER_INVALID_RESPONSE');
  });

  it('falha do provedor (500) → INDEX_PROVIDER_UNAVAILABLE', async () => {
    simulator.failNext(500);
    const error = await errorOf(adapter().monthly('ipca', '2027-01', '2027-01'));
    expect(error.code).toBe('INDEX_PROVIDER_UNAVAILABLE');
    expect(error.statusCode).toBe(502);
  });

  it('pedido inválido é recusado antes da rede (mês fora de AAAA-MM, início depois do fim)', async () => {
    const before = simulator.requests.length;
    expect((await errorOf(adapter().monthly('ipca', '2027-13', '2027-12'))).code).toBe('INDEX_PROVIDER_INVALID_REQUEST');
    expect((await errorOf(adapter().monthly('ipca', '2027-05', '2027-04'))).code).toBe('INDEX_PROVIDER_INVALID_REQUEST');
    expect(simulator.requests.length).toBe(before);
  });
});

describe('adaptador na rede pública (sem tocar a rede real)', () => {
  it('modo público exige https', () => {
    expect(() => new BcbSgsAdapter({ baseUrl: 'http://api.bcb.gov.br', network: 'public' })).toThrow('BCB_SGS_BASE_URL_MUST_USE_HTTPS');
  });

  it('modo loopback só aceita 127.0.0.1, localhost ou ::1', () => {
    expect(() => new BcbSgsAdapter({ baseUrl: 'http://10.0.0.5:3456', network: 'loopback' })).toThrow('BCB_SGS_SIMULATOR_REQUIRES_LOOPBACK');
  });

  it('modo público recusa endereço que não é público (recusa antes de abrir conexão)', async () => {
    const error = await errorOf(new BcbSgsAdapter({ baseUrl: 'https://127.0.0.1:9', network: 'public' }).monthly('ipca', '2027-01', '2027-01'));
    expect(error.code).toBe('INDEX_PROVIDER_UNAVAILABLE');
  });
});

describe.runIf(process.env.BCB_SGS_CONTRACT_REAL === '1')('contrato contra a API pública real do BCB (manual)', () => {
  const real = () => new BcbSgsAdapter({ baseUrl: BCB_SGS_DEFAULT_BASE_URL, network: 'public' });

  it('IPCA de 2024 tem 12 meses com valor em texto', async () => {
    const months = await real().monthly('ipca', '2024-01', '2024-12');
    expect(months.map((item) => item.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2024-${String(i + 1).padStart(2, '0')}`));
    expect(months[0]).toEqual({ month: '2024-01', percent: '0.42' });
    expect(months[7]).toEqual({ month: '2024-08', percent: '-0.02' });
  });

  it('período futuro sem valor → lista vazia', async () => {
    expect(await real().monthly('ipca', '2030-01', '2030-03')).toEqual([]);
  });

  it('série 999 → INDEX_SERIES_NOT_FOUND', async () => {
    expect((await errorOf(real().fetchSeries(999, '2024-01', '2024-03'))).code).toBe('INDEX_SERIES_NOT_FOUND');
  });
});
