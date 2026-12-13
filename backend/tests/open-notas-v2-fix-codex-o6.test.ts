import { describe, expect, it } from 'vitest';

import { OpenNotasV2Adapter, readOpenNotasV2Problem } from '../api/src/fiscal/providers/open-notas/index.js';
import { CNPJ_SINTETICO, chave44Sintetica, documentoV2 } from './fixtures/open-notas/documentos-v2.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * FIX-CODEX-O6 (C3): o "documento não encontrado" do open_notas_br só libera a tentativa quando o problema declara
 * `pode_ter_sido_processada: false` (booleano, ONB-080). Campo ausente, nulo ou de outro tipo mantém a nota incerta — e o
 * mesmo vale para a classe: 5xx sem o "não foi processada" explícito nunca vira "não saiu". Dados SINTETICOS, sem rede.
 */
const reference = 'C3SINTETICO' + 'X'.repeat(21);
const ctx: ProviderContext = {
  tenantId: 'tenant-sintetico', companyId: 'empresa-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: 'onb-SINTETICO-chave-c3-0001' },
};
const stubbed = (status: number, body: unknown) => new OpenNotasV2Adapter({
  mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
  fetch: (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/problem+json' } })) as typeof fetch,
});
const notFound = (extra: Record<string, unknown>) => ({ codigo: 'DOCUMENTO_NAO_ENCONTRADO', status: 404, mensagem: 'Documento não encontrado (SINTETICO).', ...extra });

describe('FIX-CODEX-O6 C3: 404 do open_notas_br sem o "não foi processada" explícito', () => {
  it.each([
    ['ausente', {}],
    ['nulo', { pode_ter_sido_processada: null }],
    ['texto "false"', { pode_ter_sido_processada: 'false' }],
    ['texto "true"', { pode_ter_sido_processada: 'true' }],
    ['número 0', { pode_ter_sido_processada: 0 }],
  ] as const)('pode_ter_sido_processada %s → situacao_incerta (nunca libera a tentativa)', async (_label, extra) => {
    const outcome = await stubbed(404, notFound(extra)).consult(ctx, { type: 'nfe', reference });
    expect(outcome.status).toBe('situacao_incerta');
  });

  it('pode_ter_sido_processada: false (booleano) → erro_envio com nao_localizada', async () => {
    const outcome = await stubbed(404, notFound({ pode_ter_sido_processada: false })).consult(ctx, { type: 'nfe', reference });
    expect(outcome).toMatchObject({ status: 'erro_envio', providerStatus: 'nao_localizada', httpStatus: 404 });
  });

  it('o problema guarda a declaração como veio: só o booleano conta', () => {
    expect(readOpenNotasV2Problem({ codigo: 'X_SINTETICO' })?.processedDeclared).toBeNull();
    expect(readOpenNotasV2Problem({ codigo: 'X_SINTETICO', pode_ter_sido_processada: 'false' })?.processedDeclared).toBeNull();
    expect(readOpenNotasV2Problem({ codigo: 'X_SINTETICO', pode_ter_sido_processada: false })?.processedDeclared).toBe(false);
    expect(readOpenNotasV2Problem({ codigo: 'X_SINTETICO', pode_ter_sido_processada: true })?.processedDeclared).toBe(true);
  });
});

describe('FIX-CODEX-O6 C5 (varredura no open_notas_br v2): prova do evento que declara outra nota ou outro ambiente', () => {
  const chave = chave44Sintetica('55', 77);
  const cancelled = (evento: Record<string, unknown>) => stubbed(200, {
    estado: 'cancelado', referencia: reference, ambiente: 'simulacao', autoridade: 'simulador',
    prova: { chave, nProt: '135260000000077', cStat: '100', tpAmb: '2', dhRecbto: '2026-12-11T10:00:00-03:00' },
    prova_evento: { tpEvento: '110111', nProt: '135260000000078', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00', ...evento },
  }).consult(ctx, { type: 'nfe', reference });

  it('tpAmb do evento de produção numa nota de simulação → não é cancelada', async () => {
    expect((await cancelled({ tpAmb: '1' })).status).not.toBe('cancelada');
  });

  it('chave do evento de outra nota → não é cancelada', async () => {
    expect((await cancelled({ chave: chave44Sintetica('55', 78) })).status).not.toBe('cancelada');
  });

  it('evento da nota certa e do ambiente certo → cancelada (controle)', async () => {
    expect((await cancelled({ tpAmb: '2', chave })).status).toBe('cancelada');
  });

  it.each([
    ['1', 'situacao_incerta'],
    ['2', 'registrado'],
  ] as const)('pedido de evento: prova com tpAmb %s numa nota de simulação → %s', async (tpAmb, expected) => {
    // F4-FIX-O8 (item 6): NF-e tem chave de acesso; a prova traz a chave da nota, conferida com a do `documento`.
    const outcome = await stubbed(200, {
      estado: 'registrado', prova: { tpEvento: '110110', nSeqEvento: 1, nProt: '135260000000079', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00', tpAmb, chave },
      documento: { ambiente: 'simulacao', prova: { chave } },
    }).registerEvent(ctx, { type: 'nfe', reference, kind: 'carta_correcao', idempotencyKey: 'cce-SINTETICO-c5-0001', data: { xCorrecao: 'Correção SINTETICA do endereço' } });
    expect(outcome.status).toBe(expected);
  });
});

describe('FIX-CODEX-O6 C3 (mesma classe): 5xx na emissão sem o "não foi processada" explícito', () => {
  const document = documentoV2('nfe');

  it.each([
    ['AUTORIZADOR_INACESSIVEL sem o campo', { codigo: 'AUTORIZADOR_INACESSIVEL', status: 504 }],
    ['código desconhecido 500 sem o campo', { codigo: 'ERRO_INTERNO_SINTETICO', status: 500 }],
  ] as const)('%s → situacao_incerta (pode ter saído)', async (_label, body) => {
    const outcome = await stubbed(body.status, body).issue(ctx, { type: 'nfe', reference, document }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ status: 'situacao_incerta' });
  });

  it('AUTORIZADOR_INACESSIVEL com pode_ter_sido_processada: false → erro de "não saiu" (controle)', async () => {
    const error = await stubbed(504, { codigo: 'AUTORIZADOR_INACESSIVEL', status: 504, pode_ter_sido_processada: false })
      .issue(ctx, { type: 'nfe', reference, document }).then(() => null, (failure: { code?: string }) => failure);
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE' });
  });
});
