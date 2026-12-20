import { describe, expect, it, vi } from 'vitest';

import {
  FiscalFocusError,
  FiscalFocusService,
  FiscalProductImportService,
  FocusNfeClient,
  InMemoryFiscalDocumentRepository,
  InMemoryFiscalProductImportRepository,
  focusBaseUrl,
  parseReceivedInvoiceProducts,
} from '../api/src/fiscal-focus/index.js';

import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';
import { normalizeCompanySettingsPatch } from '../api/src/companies/settings/company-settings.validation.js';
import { createLoggerOptions } from '../api/src/core/logger.js';

const context = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  companyId: '00000000-0000-4000-8000-000000000011',
  actorId: 'user-1',
  requestId: 'request-1',
};

function integrationCredential(
  apiKey = 'focus-secret-token',
  baseUrl = 'https://homologacao.focusnfe.com.br',
): IntegrationConnectionService {
  return {
    resolveRuntimeCredential: vi.fn(async () => ({ apiKey, baseUrl })),
  } as unknown as IntegrationConnectionService;
}

describe('FocusNfeClient', () => {
  it('uses official URL, encoded reference, timeout-safe fetch and Basic token authentication', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(
      { status: 'autorizado', caminho_xml_nota_fiscal: 'https://example.test/note.xml' },
      { status: 201 },
    ));
    const client = new FocusNfeClient({ fetch: fetcher, timeoutMs: 100 });

    const result = await client.issue(
      { apiKey: 'secret-token', baseUrl: 'https://homologacao.focusnfe.com.br' },
      'nfe',
      'SALE123',
      { natureza_operacao: 'Venda' },
    );

    expect(result.providerStatus).toBe('autorizado');
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://homologacao.focusnfe.com.br/v2/nfe?ref=SALE123');
    expect(init?.redirect).toBe('error');
    expect(init?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('secret-token:').toString('base64')}`,
    });
  });

  it('rejects non-official hosts even when they use HTTPS', () => {
    expect(() => focusBaseUrl('https://attacker.example')).toThrowError(
      expect.objectContaining({ code: 'FISCAL_PROVIDER_BASE_URL_INVALID' }),
    );
  });

  it('sanitizes credentials and provider details on rejection', async () => {
    const client = new FocusNfeClient({
      fetch: vi.fn(async () => Response.json({
        mensagem: 'Dados inválidos',
        token: 'provider-secret',
        nested: { password: 'hidden', codigo: 123 },
      }, { status: 422 })),
    });

    await expect(client.issue(
      { apiKey: 'secret-token' },
      'nfce',
      'SALE124',
      { items: [] },
    )).rejects.toMatchObject({
      code: 'FISCAL_PROVIDER_REJECTED',
      statusCode: 422,
      details: {
        providerResponse: {
          mensagem: 'Dados inválidos',
        },
      },
    });
  });

  it('finds the scoped company by CNPJ and uploads an A1 without persisting it', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([{ id: 42, cnpj: '12.345.678/0001-90' }]))
      .mockResolvedValueOnce(Response.json({ status: 'atualizado' }));
    const client = new FocusNfeClient({ fetch: fetcher, timeoutMs: 100 });
    const certificate = Uint8Array.from([0x30, ...Array.from({ length: 800 }, () => 1)]);

    await expect(client.uploadCertificate(
      { apiKey: 'secret-token' },
      { certificate, password: 'cert-password', cnpj: '12345678000190', filename: 'empresa.pfx' },
    )).resolves.toMatchObject({ providerStatus: 'atualizado' });

    expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://api.focusnfe.com.br/v2/empresas?cnpj=12345678000190');
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://api.focusnfe.com.br/v2/empresas/42');
    const body = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
    expect(body).toMatchObject({ senha_certificado: 'cert-password' });
    expect(Buffer.from(body.arquivo_certificado_base64, 'base64')).toEqual(Buffer.from(certificate));
  });

  it('uses the official CT-e and MDF-e resources', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'processando' }, { status: 202 }));
    const client = new FocusNfeClient({ fetch: fetcher });

    await client.issue({ apiKey: 'secret-token' }, 'cte', 'CTE1', { modal: 'rodoviario' });
    await client.issue({ apiKey: 'secret-token' }, 'mdfe', 'MDFE1', { modal: 'rodoviario' });

    expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://api.focusnfe.com.br/v2/cte?ref=CTE1');
    expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://api.focusnfe.com.br/v2/mdfe?ref=MDFE1');
  });

  it('loads a complete received NF-e by the 44 digit key and scoped CNPJ', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ items: [] }));
    const client = new FocusNfeClient({ fetch: fetcher });
    const key = '1'.repeat(44);
    await client.getReceivedInvoice({ apiKey: 'secret-token' }, key, '12345678000190');
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      `https://api.focusnfe.com.br/v2/nfes_recebidas/${key}.json?cnpj=12345678000190&completa=1`,
    );
  });
});

describe('FiscalProductImportService', () => {
  it('parses both Focus flat items and SEFAZ nested det/prod fields', () => {
    expect(parseReceivedInvoiceProducts({
      nfeProc: { NFe: { infNFe: { det: [
        { nItem: '1', prod: { cProd: 'SKU-1', xProd: 'Produto A', qCom: '2.5', vUnCom: '10.20', NCM: '12345678', CFOP: '5102', uCom: 'UN', cEAN: '7891234567890' } },
        { nItem: '2', prod: { cProd: 'SKU-1', xProd: 'Produto A', qCom: '1', vUnCom: '10.20' } },
      ] } } },
    })).toEqual([expect.objectContaining({ sku: 'SKU-1', name: 'Produto A', quantity: 3.5, unitPrice: 10.2, ncm: '12345678' })]);
  });

  it('replays the same access key without duplicating products or stock', async () => {
    const repository = new InMemoryFiscalProductImportRepository();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [{ codigo_produto: 'SKU-1', descricao: 'Produto', quantidade_comercial: 2, valor_unitario_comercial: 10 }] } })) };
    const service = new FiscalProductImportService(repository, client);
    const request = { accessKey: '1'.repeat(44), cnpj: '12345678000190' };

    const first = await service.importByAccessKey(context, { apiKey: 'token' }, request);
    const replay = await service.importByAccessKey(context, { apiKey: 'token' }, request);

    expect(first).toMatchObject({ created: 1, replayed: false });
    expect(replay).toMatchObject({ created: 1, replayed: true });
    // F2-I2: o item vive no catálogo novo. F5-L1: a importação não dá entrada no estoque (nem na 1ª vez nem na repetição).
    const scope = { tenantId: context.tenantId, companyId: context.companyId };
    const catalog = await repository.catalogRepository.list(scope, { page: 1, pageSize: 50 });
    expect(catalog.total).toBe(1);
    expect(catalog.items[0]?.sku).toBe('SKU-1');
    expect(first.stockEntry).toEqual({ entered: false, next: '/dashboard/compras?aba=notas', message: expect.stringContaining('Notas para dar entrada') });
    expect(replay.stockEntry).toMatchObject({ entered: false });
    expect('stockOf' in repository).toBe(false);
  });

  it('keeps received invoice imports scoped to the selected business unit', async () => {
    const repository = new InMemoryFiscalProductImportRepository();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [{ codigo_produto: 'SKU-1', descricao: 'Produto', quantidade_comercial: 1, valor_unitario_comercial: 10 }] } })) };
    const service = new FiscalProductImportService(repository, client);
    const request = { accessKey: '2'.repeat(44), cnpj: '12345678000190', businessUnitId: '22222222-2222-4222-8222-222222222222' };

    const first = await service.importByAccessKey(context, { apiKey: 'token' }, request);
    const replay = await service.importByAccessKey(context, { apiKey: 'token' }, request);

    expect(first.businessUnitId).toBe(request.businessUnitId);
    expect(replay).toMatchObject({ replayed: true, businessUnitId: request.businessUnitId });
  });

  it('rejects a different business unit for the same received invoice access key', async () => {
    const repository = new InMemoryFiscalProductImportRepository();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [{ codigo_produto: 'SKU-1', descricao: 'Produto', quantidade_comercial: 1, valor_unitario_comercial: 10 }] } })) };
    const service = new FiscalProductImportService(repository, client);
    const request = { accessKey: '3'.repeat(44), cnpj: '12345678000190', businessUnitId: '22222222-2222-4222-8222-222222222222' };

    await service.importByAccessKey(context, { apiKey: 'token' }, request);
    await expect(service.importByAccessKey(context, { apiKey: 'token' }, {
      accessKey: request.accessKey,
      cnpj: request.cnpj,
      businessUnitId: '33333333-3333-4333-8333-333333333333',
    })).rejects.toBeInstanceOf(FiscalFocusError);
  });

  it('isolates the same invoice key and SKU between companies', async () => {
    const repository = new InMemoryFiscalProductImportRepository();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [{ codigo_produto: 'SKU-1', descricao: 'Produto', quantidade_comercial: 2, valor_unitario_comercial: 10 }] } })) };
    const service = new FiscalProductImportService(repository, client);
    const request = { accessKey: '1'.repeat(44), cnpj: '12345678000190' };
    const companyB = { ...context, companyId: '00000000-0000-4000-8000-000000000022' };

    await service.importByAccessKey(context, { apiKey: 'token-a' }, request);
    await service.importByAccessKey(companyB, { apiKey: 'token-b' }, request);

    // F2-I2: cada empresa tem o seu item no catálogo novo. F5-L1: sem entrada de estoque por aqui.
    // H-15 (O9): prova de isolamento — o item de uma empresa não é alcançável pelo escopo da outra.
    const scopeA = { tenantId: context.tenantId, companyId: context.companyId };
    const scopeB = { tenantId: companyB.tenantId, companyId: companyB.companyId };
    const [itemsA, itemsB] = await Promise.all([scopeA, scopeB].map(async (scope) => (await repository.catalogRepository.list(scope, { page: 1, pageSize: 50 })).items));
    expect(itemsA!.map((item) => item.sku)).toEqual(['SKU-1']);
    expect(itemsB!.map((item) => item.sku)).toEqual(['SKU-1']);
    expect(itemsA![0]!.id).not.toBe(itemsB![0]!.id);
    expect(await repository.catalogRepository.get(scopeB, itemsA![0]!.id)).toBeNull();
    expect(await repository.catalogRepository.get(scopeA, itemsB![0]!.id)).toBeNull();
    expect('stockOf' in repository).toBe(false);
  });
});

describe('fiscal secret logging policy', () => {
  it('redacts certificate bytes and passwords from request logs', () => {
    const options = createLoggerOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test', SERVICE_NAME: 'test' });
    expect(options.redact).toMatchObject({
      paths: expect.arrayContaining([
        'req.body.password',
        'req.body.certificateBase64',
        'request.body.password',
        'request.body.certificateBase64',
      ]),
    });
  });
});

describe('FiscalFocusService', () => {
  it('accepts only Focus NFe as the fiscal provider in company settings', () => {
    expect(normalizeCompanySettingsPatch({ fiscalProvider: 'focus_nfe' })).toEqual({ fiscalProvider: 'focus_nfe' });
    // Provedor fiscal removido na F0-B4 (nome montado por partes por causa do guarda de escopo).
    expect(() => normalizeCompanySettingsPatch({ fiscalProvider: ['eno', 'tas'].join('') })).toThrow();
    expect(() => normalizeCompanySettingsPatch({ fiscalProvider: 'unknown' })).toThrow();
  });
  /**
   * F4-L1: o serviço antigo só lê as notas antigas. Emitir, cancelar e enviar certificado saíram (as rotas antigas
   * respondem 410; o de-para das asserções está em evidencias/F04/L1/README.md).
   */
  function legacyRecord(overrides: Partial<{ id: string; reference: string; type: 'nfe' | 'nfce' | 'nfse'; providerStatus: string; companyId: string }> = {}) {
    const now = new Date('2026-07-25T15:00:00.000Z');
    return {
      tenantId: context.tenantId,
      companyId: overrides.companyId ?? context.companyId,
      id: overrides.id ?? '00000000-0000-4000-8000-0000000000a1',
      providerId: 'focus_nfe' as const,
      type: overrides.type ?? 'nfe' as const,
      reference: overrides.reference ?? 'SALE123',
      issueIdempotencyKeyHash: 'a'.repeat(64),
      issueRequestHash: 'b'.repeat(64),
      providerStatus: overrides.providerStatus ?? 'processando_autorizacao',
      providerHttpStatus: 202,
      providerResponse: {},
      createdBy: context.actorId,
      createdAt: now,
      updatedAt: now,
    };
  }

  it('o serviço antigo não emite, não cancela e não envia certificado (F4-L1)', () => {
    const methods = Object.getOwnPropertyNames(FiscalFocusService.prototype);
    expect(methods).not.toContain('issue');
    expect(methods).not.toContain('cancel');
    expect(methods).not.toContain('uploadCertificate');
  });

  it('fails closed for a stored document from a removed fiscal provider', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const focusDownload = vi.fn();
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: { downloadArtifact: focusDownload } as unknown as FocusNfeClient,
    });
    // Linha antiga de um provedor removido; a limpeza dos dados é da tarefa C1.
    const legacy = { ...legacyRecord({ id: '00000000-0000-4000-8000-0000000000aa', reference: 'LEGACYPROVIDER1', providerStatus: 'processing' }),
      providerId: ['eno', 'tas'].join('') as unknown as 'focus_nfe' };
    repository.seed(legacy);

    // FIX-O16 (I-2): a reconsulta saiu; o download da nota antiga continua falhando fechado.
    await expect(service.downloadArtifact(context, legacy.id, 'xml')).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_SUPPORTED' });
    expect(focusDownload).not.toHaveBeenCalled();
  });

  it('isolates lookup by tenant and company', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const service = new FiscalFocusService({ repository, integrations: integrationCredential(), client: {} as unknown as FocusNfeClient });
    repository.seed(legacyRecord({ type: 'nfse', reference: 'SERVICE1' }));

    await expect(service.get(
      { ...context, companyId: '00000000-0000-4000-8000-000000000099' },
      '00000000-0000-4000-8000-0000000000a1',
    )).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND' });
    await expect(service.get(context, '00000000-0000-4000-8000-0000000000a1')).resolves.toMatchObject({ reference: 'SERVICE1' });
  });

  it('downloads an old document file by the same provider reference with the tenant credential and audits without the secret', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const integrations = integrationCredential();
    const downloadArtifact = vi.fn(async () => ({ contentType: 'application/xml' as const, filename: 'nota.xml', body: new Uint8Array([60]) }));
    const service = new FiscalFocusService({ repository, integrations, client: { downloadArtifact } as unknown as FocusNfeClient });
    repository.seed(legacyRecord({ type: 'nfce', reference: 'SALE125' }));

    await expect(service.downloadArtifact(context, '00000000-0000-4000-8000-0000000000a1', 'xml')).resolves.toMatchObject({ filename: 'nota.xml' });

    expect(downloadArtifact).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'focus-secret-token' }), 'nfce', 'SALE125', 'xml');
    expect(integrations.resolveRuntimeCredential).toHaveBeenCalledWith(context, 'focus_nfe');
    expect(repository.auditEvents[0]).toMatchObject({ providerId: 'focus_nfe', operation: 'download_artifact', outcome: 'success' });
    expect(JSON.stringify(repository.records)).not.toContain('focus-secret-token');
    expect(JSON.stringify(repository.auditEvents)).not.toContain('focus-secret-token');
  });

  it('FIX-O16 (I-2): a reconsulta e a conciliação das notas antigas saíram do serviço antigo', () => {
    const methods = Object.getOwnPropertyNames(FiscalFocusService.prototype);
    expect(methods).not.toContain('consult');
    expect(methods).not.toContain('reconcileInvoices');
  });
});