import { describe, expect, it } from 'vitest';

import { normalizeCnpj } from '../shared/src/cnpj.js';
import {
  OPEN_NOTAS_STATUSES,
  OPEN_NOTAS_STATUS_VOCABULARY,
  OpenNotasDocumentError,
  mapOpenNotasSefinError,
  mapOpenNotasStatus,
  parseNfseAccessKey,
  sanitizeOpenNotasPayload,
  toOpenNotasCancellation,
  toOpenNotasEmission,
} from '../api/src/fiscal/providers/open-notas/open-notas.mapper.js';

/*
 * F4-D3: mapeamento do `open_notas_br` 0.7.0 (StatusFatura: pending, processing, authorized, rejected,
 * error, cancelled) para o estado canônico da D1, e do documento do DZ23 para o `EmissaoIn`.
 * Chave de acesso da NFS-e Nacional: XSD v1.02 `TSChaveNFSe` (50 posições). Dados SINTÉTICOS.
 */
const CNPJ_A = '11222333000181';
const CNPJ_B = '12ABC34501DE35';

/** Chave SINTÉTICA no formato oficial: mun(7) ambGer(1) tpInsc(1) inscrição(14) nNFSe(13) AAMM(4) série(5) aleatório(4) DV(1). */
function key(cnpj = CNPJ_A, number = 42): string {
  return `9900001${'2'}${'2'}${cnpj}${String(number).padStart(13, '0')}2612${'00001'}AB12${'7'}`;
}

function authorized(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const chave = key();
  return {
    invoice_id: '6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f',
    status: 'authorized',
    valor: '1500.75',
    idempotency_key: 'D3SINTETICO000001XXXXXXXXXXXXXXX',
    chave,
    documento: { id: '7f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f', tipo_documento: 'nfse', ambiente: 'homologacao', chave, emitido_em: '2026-12-10T12:00:00Z', tem_xml_autorizado: true },
    erro: null,
    ja_existia: false,
    ...overrides,
  };
}

describe('CNPJs sintéticos usados nos testes da D3', () => {
  it('são válidos (numérico e alfanumérico)', () => {
    expect(normalizeCnpj(CNPJ_A)).toBe(CNPJ_A);
    expect(normalizeCnpj(CNPJ_B)).toBe(CNPJ_B);
  });
});

describe('vocabulário de status do open_notas_br (definido pela D3)', () => {
  it('cobre exatamente o enum StatusFatura do openapi 0.7.0', () => {
    expect(Object.keys(OPEN_NOTAS_STATUS_VOCABULARY).sort()).toEqual([...OPEN_NOTAS_STATUSES].sort());
  });

  it.each([
    ['authorized com chave do emitente, documento nfse em homologação', authorized(), 200, 'simulacao', 'autorizada'],
    ['authorized com 201', authorized(), 201, 'homologacao', 'autorizada'],
    ['authorized sem chave', authorized({ chave: null, documento: null }), 200, 'simulacao', 'situacao_incerta'],
    ['authorized com chave fora do formato oficial (44 dígitos de NF-e)', authorized({ chave: '3'.repeat(44), documento: null }), 200, 'simulacao', 'situacao_incerta'],
    ['authorized com chave de OUTRO CNPJ', authorized({ chave: key(CNPJ_B), documento: null }), 200, 'simulacao', 'situacao_incerta'],
    ['authorized com documento de chave diferente', authorized({ documento: { id: 'x', tipo_documento: 'nfse', ambiente: 'homologacao', chave: key(CNPJ_A, 43) } }), 200, 'simulacao', 'situacao_incerta'],
    ['authorized em homologação quando a nota é de produção', authorized(), 200, 'producao', 'situacao_incerta'],
    ['authorized de documento que não é NFS-e', authorized({ documento: { id: 'x', tipo_documento: 'nfe', ambiente: 'homologacao', chave: key() } }), 200, 'simulacao', 'situacao_incerta'],
    ['authorized com número zerado na chave', authorized({ chave: key(CNPJ_A, 0), documento: null }), 200, 'simulacao', 'situacao_incerta'],
    ['pending', { status: 'pending' }, 200, 'simulacao', 'processando'],
    ['processing', { status: 'processing' }, 200, 'simulacao', 'processando'],
    ['rejected', { status: 'rejected', erro: '[E0312] serviço não administrado (SINTETICO)' }, 200, 'simulacao', 'rejeitada'],
    ['error (não diz se a SEFIN recebeu)', { status: 'error', erro: 'falha qualquer' }, 200, 'simulacao', 'situacao_incerta'],
    ['cancelled com a chave do emitente', authorized({ status: 'cancelled' }), 200, 'simulacao', 'cancelada'],
    ['cancelled sem chave', { status: 'cancelled' }, 200, 'simulacao', 'situacao_incerta'],
    ['status não documentado "accepted"', { status: 'accepted', chave: key() }, 200, 'simulacao', 'situacao_incerta'],
    ['status ausente', {}, 200, 'simulacao', 'situacao_incerta'],
    ['corpo de sucesso com HTTP 500', authorized(), 500, 'simulacao', 'situacao_incerta'],
    ['status numérico', { status: 1 }, 200, 'simulacao', 'situacao_incerta'],
  ] as const)('%s → %s', (_name, raw, http, environment, expected) => {
    expect(mapOpenNotasStatus(raw as Record<string, unknown>, http, environment, CNPJ_A).status).toBe(expected);
  });

  it('autorizada traz número (da chave, sem zeros), chave, verificação = chave, data e id da fatura', () => {
    const mapped = mapOpenNotasStatus(authorized(), 201, 'simulacao', CNPJ_A);
    expect(mapped).toEqual({
      status: 'autorizada',
      invoiceId: '6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f',
      accessKey: key(),
      number: '42',
      verificationCode: key(),
      authorizedAt: '2026-12-10T12:00:00Z',
    });
  });

  it('rejeitada leva o código do prefixo "[E0312]" e o motivo', () => {
    expect(mapOpenNotasStatus({ status: 'rejected', erro: '[E0312] serviço não administrado (SINTETICO)' }, 200, 'simulacao', CNPJ_A).rejection)
      .toEqual({ code: 'E0312', message: '[E0312] serviço não administrado (SINTETICO)' });
    expect(mapOpenNotasStatus({ status: 'rejected' }, 200, 'simulacao', CNPJ_A).rejection!.code).toBe('rejected');
  });

  it('CNPJ alfanumérico do emitente é aceito na chave', () => {
    expect(mapOpenNotasStatus(authorized({ chave: key(CNPJ_B), documento: null }), 200, 'simulacao', CNPJ_B).status).toBe('autorizada');
  });
});

describe('erro da SEFIN no 502 da emissão (ErroSefin.as_dict)', () => {
  it.each([
    [{ tipo: 'rejeicao', mensagens: [{ codigo: 'E0312', descricao: 'Serviço SINTETICO', complemento: 'dica' }], pode_ter_sido_processada: false }, 'rejeitada'],
    [{ tipo: 'ambiguo', pode_ter_sido_processada: true }, 'situacao_incerta'],
    [{ tipo: 'resposta_invalida', pode_ter_sido_processada: false }, 'situacao_incerta'],
    [{ tipo: 'indisponivel', pode_ter_sido_processada: false }, 'erro_envio'],
    [{ tipo: 'autenticacao', pode_ter_sido_processada: false }, 'erro_envio'],
    [{ tipo: 'validacao_local', pode_ter_sido_processada: false }, 'erro_envio'],
    [{ tipo: 'rejeicao', pode_ter_sido_processada: true }, 'situacao_incerta'],
    [{ tipo: 'novo_tipo' }, 'situacao_incerta'],
    [{}, 'situacao_incerta'],
  ] as const)('%o → %s', (raw, expected) => {
    expect(mapOpenNotasSefinError(raw as Record<string, unknown>).status).toBe(expected);
  });

  it('a recusa traz o código da SEFIN e "descrição — complemento"', () => {
    expect(mapOpenNotasSefinError({ tipo: 'rejeicao', mensagens: [{ codigo: 'E0312', descricao: 'Serviço SINTETICO', complemento: 'dica' }] }).rejection)
      .toEqual({ code: 'E0312', message: 'Serviço SINTETICO — dica' });
  });
});

describe('chave de acesso da NFS-e Nacional (TSChaveNFSe)', () => {
  it('lê a regra de formação do XSD v1.02', () => {
    expect(parseNfseAccessKey(key(CNPJ_B, 1234))).toEqual({
      key: key(CNPJ_B, 1234),
      municipalityIbge: '9900001',
      generatorEnvironment: '2',
      federalIdType: '2',
      federalId: CNPJ_B,
      number: '1234',
      yearMonth: '2612',
      dpsSeries: '00001',
    });
  });

  it.each([
    ['44 dígitos (chave de NF-e)', '3'.repeat(44)],
    ['51 posições', `${key()}1`],
    ['minúsculas', key().toLowerCase()],
    ['letra onde o XSD exige número', `A${key().slice(1)}`],
    ['vazio', ''],
    ['não texto', 12345],
  ])('%s → null', (_name, value) => {
    expect(parseNfseAccessKey(value)).toBeNull();
  });
});

describe('documento do DZ23 → EmissaoIn do open_notas_br', () => {
  const doc = {
    serviceAmountCents: 150_075,
    description: 'Consultoria SINTETICO',
    competence: '2026-12',
    municipalityIbge: '9900001',
    taker: { document: '11.222.333/0001-81', name: 'Cliente SINTETICO', email: 'cliente@exemplo.test' },
    externalReference: 'venda-sintetica-1',
  };

  it('centavos viram texto decimal (nunca float); simulação vai como homologação; origem dz23; tomador sem máscara', () => {
    expect(toOpenNotasEmission(doc, 'simulacao')).toEqual({
      valor: '1500.75',
      descricao: 'Consultoria SINTETICO',
      competencia: '2026-12',
      municipio_ibge: '9900001',
      origem: 'dz23',
      ambiente: 'homologacao',
      tomador_documento: '11222333000181',
      tomador_nome: 'Cliente SINTETICO',
      tomador_email: 'cliente@exemplo.test',
      referencia_externa: 'venda-sintetica-1',
    });
    expect(toOpenNotasEmission(doc, 'producao').ambiente).toBe('producao');
    expect(typeof toOpenNotasEmission(doc, 'homologacao').valor).toBe('string');
  });

  it.each([
    [1, '0.01'],
    [100, '1.00'],
    [99_999_999_999_999, '999999999999.99'],
  ])('%i centavos → "%s" (ida e volta sem perda)', (cents, decimal) => {
    expect(toOpenNotasEmission({ ...doc, serviceAmountCents: cents }, 'simulacao').valor).toBe(decimal);
  });

  it.each([
    ['valor fracionado (float)', { serviceAmountCents: 10.5 }],
    ['valor zero', { serviceAmountCents: 0 }],
    ['valor negativo', { serviceAmountCents: -1 }],
    ['sem competência (o provedor usaria o relógio dele)', { competence: undefined }],
    ['competência com mês 13', { competence: '2026-13' }],
    ['município de 6 dígitos', { municipalityIbge: '990001' }],
    ['campo desconhecido (extra="forbid" no provedor)', { aliquota: 0.05 }],
    ['descrição vazia', { description: '   ' }],
    ['tomador com campo desconhecido', { taker: { document: '1', endereco: 'x' } }],
  ])('%s → OpenNotasDocumentError', (_name, override) => {
    expect(() => toOpenNotasEmission({ ...doc, ...override }, 'simulacao')).toThrow(OpenNotasDocumentError);
  });

  it('nenhum campo de segredo no corpo', () => {
    expect(JSON.stringify(toOpenNotasEmission(doc, 'simulacao'))).not.toMatch(/api.?key|token|senha|certificado/iu);
  });
});

describe('cancelamento → CancelamentoIn', () => {
  it('motivo 9 (Outros) por padrão; 1 e 2 aceitos; justificativa de 15 a 255 (TSMotivo)', () => {
    expect(toOpenNotasCancellation('  Serviço SINTETICO duplicado  ')).toEqual({ c_motivo: '9', x_motivo: 'Serviço SINTETICO duplicado' });
    expect(toOpenNotasCancellation('Erro SINTETICO na emissão', '1').c_motivo).toBe('1');
    expect(() => toOpenNotasCancellation('curta')).toThrow(OpenNotasDocumentError);
    expect(() => toOpenNotasCancellation('x'.repeat(256))).toThrow(OpenNotasDocumentError);
    expect(() => toOpenNotasCancellation('Justificativa SINTETICO longa', '3' as Parameters<typeof toOpenNotasCancellation>[1])).toThrow(OpenNotasDocumentError);
  });
});

describe('sanitização do corpo do provedor', () => {
  it('tira chave de API, token, senha e o XML autorizado; mantém status e chave de acesso', () => {
    const clean = sanitizeOpenNotasPayload({ status: 'authorized', chave: key(), api_key: 'segredo', token: 'x', xml_autorizado: '<NFSe/>', nested: { senha: 'y', ok: 1 } });
    expect(clean).toEqual({ status: 'authorized', chave: key(), nested: { ok: 1 } });
  });
});
