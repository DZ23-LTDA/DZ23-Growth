import { describe, expect, it, vi } from 'vitest';

import { assertExtractionEnv, extractionEnvIssues, readExtractionEnv } from '../api/src/ai/extraction/extraction-env.js';
import { externalReadingDecision, mediaReaderFor } from '../api/src/ai/extraction/media-reader.port.js';
import { SIMULATED_MEDIA_MARK, createSimulatedMediaReader } from '../api/src/ai/extraction/media-reader.simulator.js';

import type { MediaReaderPort } from '../api/src/ai/extraction/media-reader.port.js';

/* F7-C4: contrato da porta de foto e áudio. Só o simulador: nenhum provedor está contratado (PEND-102). */
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const photo = (text: string) => Buffer.concat([PNG, Buffer.from(`${SIMULATED_MEDIA_MARK}${text}`, 'utf8')]);
const simulator = createSimulatedMediaReader();

describe('F7-C4: quando o arquivo pode sair', () => {
  const allowed = { reader: simulator, media: 'foto', documentKind: 'nota_ou_recibo', authorized: true } as const;
  it('só sai com leitor ligado, tipo que pode sair e autorização da pessoa naquele envio', () => {
    expect(externalReadingDecision(allowed)).toEqual({ allowed: true });
    expect(externalReadingDecision({ ...allowed, reader: null })).toEqual({ allowed: false, reason: 'sem_leitor' });
    expect(externalReadingDecision({ ...allowed, authorized: false })).toEqual({ allowed: false, reason: 'sem_autorizacao' });
    expect(externalReadingDecision({ ...allowed, documentKind: null })).toEqual({ allowed: false, reason: 'tipo_nao_informado' });
  });

  it.each(['boleto', 'comprovante', 'extrato', 'cartao', 'cheque'] as const)('%s nunca sai, em foto ou áudio, mesmo autorizado', (documentKind) => {
    for (const media of ['foto', 'audio'] as const) {
      expect(externalReadingDecision({ ...allowed, media, documentKind })).toEqual({ allowed: false, reason: 'documento_bancario' });
    }
  });

  it('provedor de verdade fora da lista fechada da política de dados é recusado', () => {
    const real: MediaReaderPort = { provider: 'provedor-inventado', simulated: false, read: vi.fn() };
    expect(externalReadingDecision({ ...allowed, reader: real })).toEqual({ allowed: false, reason: 'provedor_nao_autorizado' });
  });
});

describe('F7-C4: contrato do leitor (simulador)', () => {
  it('devolve o texto do arquivo marcado e nada quando não há marca', async () => {
    const signal = AbortSignal.timeout(1_000);
    await expect(simulator.read({ media: 'foto', type: 'image/png', content: photo('Valor: R$ 10,00\nVencimento 20/01/2027') }, signal)).resolves.toEqual({ lines: ['Valor: R$ 10,00', 'Vencimento 20/01/2027'] });
    await expect(simulator.read({ media: 'foto', type: 'image/png', content: PNG }, signal)).resolves.toEqual({ lines: [] });
  });

  it('respeita o cancelamento e simula a queda do provedor', async () => {
    await expect(simulator.read({ media: 'foto', type: 'image/png', content: photo('x') }, AbortSignal.abort())).rejects.toThrow();
    await expect(simulator.read({ media: 'audio', type: 'audio/ogg', content: photo('#falha') }, AbortSignal.timeout(1_000))).rejects.toThrow('SIMULATED_MEDIA_READER_FAILURE');
  });
});

describe('F7-C4: ambiente', () => {
  it('nasce desligado', () => {
    expect(readExtractionEnv({})).toMatchObject({ SOFIA_MEDIA_READER: 'none' });
    expect(readExtractionEnv({ SOFIA_MEDIA_READER: '' })).toMatchObject({ SOFIA_MEDIA_READER: 'none' });
    expect(mediaReaderFor('none')).toBeNull();
    expect(mediaReaderFor('simulador')).toMatchObject({ provider: 'simulador', simulated: true });
  });

  it('produção recusa o simulador e valor desconhecido não aparece no erro', () => {
    expect(extractionEnvIssues({ NODE_ENV: 'production', SOFIA_MEDIA_READER: 'simulador' })).toEqual([expect.objectContaining({ code: 'SOFIA_MEDIA_SIMULATOR_IN_PRODUCTION' })]);
    expect(() => assertExtractionEnv({ NODE_ENV: 'production', SOFIA_MEDIA_READER: 'simulador' })).toThrow('produção');
    expect(() => assertExtractionEnv({ NODE_ENV: 'production', SOFIA_MEDIA_READER: 'none' })).not.toThrow();
    expect(() => readExtractionEnv({ SOFIA_MEDIA_READER: 'valor-estranho' })).toThrow(expect.objectContaining({ code: 'SOFIA_EXTRACTION_ENV_INVALID', message: expect.not.stringContaining('valor-estranho') }));
  });
});
