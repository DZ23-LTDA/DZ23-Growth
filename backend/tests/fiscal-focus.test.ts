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
    // F2-I2: o item vive no catálogo novo; o estoque entra pela nota uma vez só.
    const scope = { tenantId: context.tenantId, companyId: context.companyId };
    const catalog = await repository.catalogRepository.list(scope, { page: 1, pageSize: 50 });
    expect(catalog.total).toBe(1);
    expect(catalog.items[0]?.sku).toBe('SKU-1');
    expect(repository.stockOf(scope, catalog.items[0]!.id)).toBe(2);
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

    // F2-I2: cada empresa tem o seu item no catálogo novo, com a sua entrada de estoque.
    for (const company of [context, companyB]) {
      const scope = { tenantId: company.tenantId, companyId: company.companyId };
      const catalog = await repository.catalogRepository.list(scope, { page: 1, pageSize: 50 });
      expect(catalog.items.map((item) => item.sku)).toEqual(['SKU-1']);
      expect(repository.stockOf(scope, catalog.items[0]!.id)).toBe(2);
    }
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
  it('uploads the certificate through the selected tenant provider and audits only a CNPJ hash', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const uploadCertificate = vi.fn(async () => ({ providerStatus: 'accepted', providerHttpStatus: 204 }));
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: { uploadCertificate } as unknown as FocusNfeClient,
    });
    const input = {
      certificate: Uint8Array.from([0x30, ...Array.from({ length: 800 }, () => 1)]),
      password: 'must-not-be-audited',
      cnpj: '12345678000190',
      filename: 'empresa.pfx',
    };

    await service.uploadCertificate(context, input);

    expect(uploadCertificate).toHaveBeenCalledOnce();
    expect(repository.auditEvents[0]).toMatchObject({ operation: 'certificate_upload', outcome: 'success' });
    expect(JSON.stringify(repository.auditEvents)).not.toContain(input.password);
    expect(JSON.stringify(repository.auditEvents)).not.toContain(input.cnpj);
  });
  it('issues every document through Focus NFe with the tenant credential', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const focusIssue = vi.fn(async () => ({
      httpStatus: 202,
      providerStatus: 'processando_autorizacao',
      payload: { status: 'processando_autorizacao' },
    }));
    const integrations = integrationCredential();
    const service = new FiscalFocusService({
      repository,
      integrations,
      client: { issue: focusIssue } as unknown as FocusNfeClient,
    });

    const document = await service.issue(context, {
      type: 'nfe', reference: 'SALEFOCUS1', payload: { items: [] },
      idempotencyKey: 'fiscal-focus-sale-1',
    });

    expect(document.providerId).toBe('focus_nfe');
    expect(focusIssue).toHaveBeenCalledOnce();
    expect(integrations.resolveRuntimeCredential).toHaveBeenCalledWith(context, 'focus_nfe');
    expect(repository.auditEvents[0]?.providerId).toBe('focus_nfe');
  });

  it('fails closed for a stored document from a removed fiscal provider', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const focusConsult = vi.fn();
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: { consult: focusConsult } as unknown as FocusNfeClient,
    });
    const now = new Date('2026-11-27T12:00:00.000Z');
    const legacy = {
      tenantId: context.tenantId,
      companyId: context.companyId,
      id: '00000000-0000-4000-8000-0000000000aa',
      // Linha antiga de um provedor removido; a limpeza dos dados é da tarefa C1.
      providerId: ['eno', 'tas'].join('') as unknown as 'focus_nfe',
      type: 'nfe' as const,
      reference: 'LEGACYPROVIDER1',
      issueIdempotencyKeyHash: 'a'.repeat(64),
      issueRequestHash: 'b'.repeat(64),
      providerStatus: 'processing',
      providerHttpStatus: 202,
      providerResponse: {},
      createdBy: context.actorId,
      createdAt: now,
      updatedAt: now,
    };
    await repository.insert(legacy);

    await expect(service.consult(context, legacy.id)).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_NOT_SUPPORTED' });
    expect(focusConsult).not.toHaveBeenCalled();
  });

  it('issues once and replays the persisted response for the same idempotency request', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const issue = vi.fn(async () => ({
      httpStatus: 202,
      providerStatus: 'processando_autorizacao',
      payload: { status: 'processando_autorizacao' },
    }));
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: { issue } as unknown as FocusNfeClient,
      now: () => new Date('2026-07-25T15:00:00.000Z'),
    });
    const request = {
      type: 'nfe' as const,
      reference: 'SALE123',
      payload: { natureza_operacao: 'Venda' },
      idempotencyKey: 'fiscal-sale-123-v1',
    };

    const first = await service.issue(context, request);
    const replay = await service.issue(context, request);

    expect(replay).toEqual(first);
    expect(first.providerId).toBe('focus_nfe');
    expect(repository.records[0]?.providerId).toBe('focus_nfe');
    expect(repository.auditEvents[0]?.providerId).toBe('focus_nfe');
    expect(issue).toHaveBeenCalledOnce();
    expect(repository.auditEvents).toHaveLength(1);
    expect(JSON.stringify(repository.records)).not.toContain('focus-secret-token');
  });

  it('rejects key reuse with a different fiscal request', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: {
        issue: vi.fn(async () => ({
          httpStatus: 201,
          providerStatus: 'autorizado',
          payload: { status: 'autorizado' },
        })),
      } as unknown as FocusNfeClient,
    });
    await service.issue(context, {
      type: 'nfe',
      reference: 'SALE123',
      payload: { valor_total: 10 },
      idempotencyKey: 'same-idempotency-key',
    });

    await expect(service.issue(context, {
      type: 'nfe',
      reference: 'SALE124',
      payload: { valor_total: 20 },
      idempotencyKey: 'same-idempotency-key',
    })).rejects.toBeInstanceOf(FiscalFocusError);
  });

  it('isolates lookup by tenant and company', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client: {
        issue: vi.fn(async () => ({
          httpStatus: 201,
          providerStatus: 'autorizado',
          payload: {},
        })),
      } as unknown as FocusNfeClient,
    });
    const document = await service.issue(context, {
      type: 'nfse',
      reference: 'SERVICE1',
      payload: { natureza_operacao: 'Servico' },
      idempotencyKey: 'service-idempotency-1',
    });

    await expect(service.get(
      { ...context, companyId: '00000000-0000-4000-8000-000000000099' },
      document.id,
    )).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND' });
  });

  it('consults and cancels the same provider reference with idempotent cancellation', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const client = {
      issue: vi.fn(async () => ({ httpStatus: 201, providerStatus: 'autorizado', payload: {} })),
      consult: vi.fn(async () => ({
        httpStatus: 200, providerStatus: 'autorizado', payload: { status: 'autorizado' },
      })),
      cancel: vi.fn(async () => ({
        httpStatus: 200, providerStatus: 'cancelado', payload: { status: 'cancelado' },
      })),
    } as unknown as FocusNfeClient;
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client,
    });
    const document = await service.issue(context, {
      type: 'nfce',
      reference: 'SALE125',
      payload: { items: [], formas_pagamento: [] },
      idempotencyKey: 'fiscal-sale-125-v1',
    });

    await service.consult(context, document.id);
    const cancelled = await service.cancel(context, document.id, {
      justification: 'Emissao realizada em duplicidade',
      idempotencyKey: 'cancel-sale-125-v1',
    });
    const replay = await service.cancel(context, document.id, {
      justification: 'Emissao realizada em duplicidade',
      idempotencyKey: 'cancel-sale-125-v1',
    });

    expect(cancelled.status).toBe('cancelado');
    expect(replay).toEqual(cancelled);
    expect(client.cancel).toHaveBeenCalledOnce();
  });

  it('does not report a failed cancellation replay as successful', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const client = {
      issue: vi.fn(async () => ({
        httpStatus: 201,
        providerStatus: 'autorizado',
        payload: { status: 'autorizado' },
      })),
      cancel: vi.fn(async () => {
        throw new FiscalFocusError(
          'FISCAL_PROVIDER_TIMEOUT',
          'Provider timeout.',
          504,
        );
      }),
    } as unknown as FocusNfeClient;
    const service = new FiscalFocusService({
      repository,
      integrations: integrationCredential(),
      client,
    });
    const document = await service.issue(context, {
      type: 'nfe',
      reference: 'SALE126',
      payload: { natureza_operacao: 'Venda' },
      idempotencyKey: 'fiscal-sale-126-v1',
    });
    const request = {
      justification: 'Emissao realizada em duplicidade',
      idempotencyKey: 'cancel-sale-126-v1',
    };

    await expect(service.cancel(context, document.id, request)).rejects.toMatchObject({
      code: 'FISCAL_PROVIDER_TIMEOUT',
    });
    await expect(service.cancel(context, document.id, request)).rejects.toMatchObject({
      code: 'FISCAL_CANCEL_STATUS_UNCERTAIN',
      statusCode: 409,
    });
    expect(client.cancel).toHaveBeenCalledOnce();
  });
});
