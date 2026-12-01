import { describe, expect, it, vi } from 'vitest';

import { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import { fiscalCompanyCnpj, fiscalIssueBodySchema } from '../api/src/plugins/public-fiscal-focus.js';

/**
 * F1-FIX2 item 1: a emissão pela Focus NFe não pode apagar as letras do CNPJ
 * alfanumérico (IN RFB 2.229/2024). O CNPJ é normalizado pela regra única de
 * `backend/shared/src/cnpj.ts`; CPF continua só com dígitos.
 */

const ALFANUMERICO = '12ABC34501DE35';
const ALFANUMERICO_COM_MASCARA = '12.ABC.345/01DE-35';
const NUMERICO = '11222333000181';

function nfsePayload(overrides: { prestador?: Record<string, unknown>; tomador?: Record<string, unknown> } = {}) {
  return {
    data_emissao: '2026-11-30T10:00:00-03:00',
    natureza_operacao: '1',
    optante_simples_nacional: true,
    prestador: { cnpj: ALFANUMERICO, inscricao_municipal: '12345', codigo_municipio: 3550308, ...overrides.prestador },
    tomador: {
      cnpj: ALFANUMERICO,
      razao_social: 'Cliente Ltda',
      endereco: { logradouro: 'Rua Um', numero: '10', bairro: 'Centro', codigo_municipio: 3550308, uf: 'SP', cep: '01001000' },
      ...overrides.tomador,
    },
    servico: {
      discriminacao: 'Consultoria', valor_servicos: 100, aliquota: 2, item_lista_servico: '17.01',
      codigo_tributario_municipio: '1701', iss_retido: false,
    },
  };
}

describe('F1-FIX2: CNPJ da empresa para a Focus NFe (emitente)', () => {
  it('mantém as letras do CNPJ alfanumérico, com ou sem máscara e em minúsculas', () => {
    expect(fiscalCompanyCnpj(ALFANUMERICO_COM_MASCARA)).toBe(ALFANUMERICO);
    expect(fiscalCompanyCnpj('12.abc.345/01de-35')).toBe(ALFANUMERICO);
    expect(fiscalCompanyCnpj(ALFANUMERICO)).toBe(ALFANUMERICO);
  });

  it('continua aceitando o CNPJ numérico', () => {
    expect(fiscalCompanyCnpj('11.222.333/0001-81')).toBe(NUMERICO);
  });

  it('recusa CNPJ ausente, incompleto ou com dígito verificador errado', () => {
    expect(fiscalCompanyCnpj(undefined)).toBeNull();
    expect(fiscalCompanyCnpj(null)).toBeNull();
    expect(fiscalCompanyCnpj('')).toBeNull();
    expect(fiscalCompanyCnpj('12ABC34501DE')).toBeNull();
    expect(fiscalCompanyCnpj('12ABC34501DE36')).toBeNull();
  });
});

describe('F1-FIX2: validação do payload enviado à Focus NFe', () => {
  it('NFS-e aceita prestador e tomador com CNPJ alfanumérico', () => {
    const result = fiscalIssueBodySchema.safeParse({ type: 'nfse', reference: 'NFSE1', payload: nfsePayload() });
    expect(result.success).toBe(true);
  });

  it('NFS-e continua aceitando tomador com CPF numérico e prestador com CNPJ numérico', () => {
    const result = fiscalIssueBodySchema.safeParse({
      type: 'nfse',
      reference: 'NFSE2',
      payload: nfsePayload({ prestador: { cnpj: NUMERICO }, tomador: { cnpj: undefined, cpf: '12345678901' } }),
    });
    expect(result.success).toBe(true);
  });

  it('NFS-e recusa CPF com letras e CNPJ com dígito verificador errado', () => {
    const cpfComLetra = fiscalIssueBodySchema.safeParse({
      type: 'nfse', reference: 'NFSE3', payload: nfsePayload({ tomador: { cnpj: undefined, cpf: '1234567890A' } }),
    });
    expect(cpfComLetra.success).toBe(false);
    const cnpjErrado = fiscalIssueBodySchema.safeParse({
      type: 'nfse', reference: 'NFSE4', payload: nfsePayload({ prestador: { cnpj: '12ABC34501DE36' } }),
    });
    expect(cnpjErrado.success).toBe(false);
  });

  it('MDF-e aceita CNPJ alfanumérico do emitente e recusa DV errado', () => {
    const mdfe = (cnpj: string) => fiscalIssueBodySchema.safeParse({
      type: 'mdfe',
      reference: 'MDF1',
      payload: {
        data_emissao: '2026-11-30T10:00:00-03:00',
        cnpj_emitente: cnpj,
        modal_rodoviario: { rntrc: '12345678' },
        veiculo_tracao: { placa: 'ABC1D23' },
      },
    });
    expect(mdfe(ALFANUMERICO).success).toBe(true);
    expect(mdfe(NUMERICO).success).toBe(true);
    expect(mdfe('12ABC34501DE36').success).toBe(false);
  });
});

describe('F1-FIX2: certificado digital encontra a empresa de CNPJ alfanumérico na Focus NFe', () => {
  it('compara o CNPJ devolvido pela Focus sem apagar as letras', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([{ id: 7, cnpj: '12.ABC.345/01DE-35' }]))
      .mockResolvedValueOnce(Response.json({ status: 'atualizado' }));
    const client = new FocusNfeClient({ fetch: fetcher, timeoutMs: 100 });
    const certificate = Uint8Array.from([0x30, ...Array.from({ length: 800 }, () => 1)]);

    await expect(client.uploadCertificate(
      { apiKey: 'secret-token' },
      { certificate, password: 'cert-password', cnpj: ALFANUMERICO, filename: 'empresa.pfx' },
    )).resolves.toMatchObject({ providerStatus: 'atualizado' });

    expect(String(fetcher.mock.calls[0]?.[0])).toBe(`https://api.focusnfe.com.br/v2/empresas?cnpj=${ALFANUMERICO}`);
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://api.focusnfe.com.br/v2/empresas/7');
  });
});
