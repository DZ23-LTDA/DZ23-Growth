import { describe, expect, it, vi } from 'vitest';

import { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import { fiscalCompanyCnpj } from '../api/src/plugins/public-fiscal-focus.js';

/**
 * F1-FIX2 item 1: a emissão pela Focus NFe não pode apagar as letras do CNPJ
 * alfanumérico (IN RFB 2.229/2024). O CNPJ é normalizado pela regra única de
 * `backend/shared/src/cnpj.ts`; CPF continua só com dígitos.
 */

const ALFANUMERICO = '12ABC34501DE35';
const ALFANUMERICO_COM_MASCARA = '12.ABC.345/01DE-35';
const NUMERICO = '11222333000181';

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

// F4-L1: a validação do payload cru (NFS-e e MDF-e) saiu com a rota antiga de emissão (410). O CNPJ alfanumérico do
// emitente, do tomador e do destinatário agora é conferido no cadastro do estabelecimento e na montagem do documento pelo
// servidor (establishments-service.test.ts "aceita CNPJ alfanumérico normalizado" / "recusa CNPJ com dígito errado…";
// open-notas-mapper.test.ts "são válidos (numérico e alfanumérico)" / "CNPJ alfanumérico do emitente é aceito na chave").
describe('F1-FIX2 → F4-L1: a rota antiga não valida mais payload cru', () => {
  it('o esquema do corpo de emissão antigo saiu do plugin', async () => {
    expect(Object.keys(await import('../api/src/plugins/public-fiscal-focus.js'))).not.toContain('fiscalIssueBodySchema');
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
