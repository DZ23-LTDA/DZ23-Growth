import { describe, expect, it, vi } from 'vitest';

import {
  FiscalFocusService,
  FocusNfeClient,
  InMemoryFiscalDocumentRepository,
  focusBaseUrl,
  sanitizeProviderPayload,
} from '../api/src/fiscal-focus/index.js';
import { requireIntegrationScope } from '../api/src/plugins/public-integration-connections.js';

import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';
import type { FastifyRequest } from 'fastify';

const tenantA = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  companyId: '00000000-0000-4000-8000-000000000011',
  actorId: 'actor-a',
};
const tenantB = {
  tenantId: '00000000-0000-4000-8000-000000000002',
  companyId: '00000000-0000-4000-8000-000000000022',
  actorId: 'actor-b',
};

describe('Focus NFe fiscal security boundaries', () => {
  it('requires authentication and an administrator role for fiscal mutations', () => {
    expect(() => requireIntegrationScope({ authenticated: false } as FastifyRequest, true))
      .toThrowError(expect.objectContaining({ code: 'AUTH_REQUIRED' }));

    const request = {
      authenticated: true,
      actor: { id: 'actor-a' },
      membershipContext: {
        actorId: 'actor-a',
        tenantId: tenantA.tenantId,
        companyId: tenantA.companyId,
        allowedCompanyIds: [tenantA.companyId],
        companyRole: 'company_member',
        tenantRole: 'tenant_member',
      },
    } as unknown as FastifyRequest;
    expect(() => requireIntegrationScope(request, true)).toThrowError(
      expect.objectContaining({ code: 'INTEGRATION_MANAGEMENT_FORBIDDEN', statusCode: 403 }),
    );
  });

  it.each([
    'http://api.focusnfe.com.br',
    'https://api.focusnfe.com.br.attacker.example',
    'https://attacker.example/?next=https://api.focusnfe.com.br',
    ['https://user:', 'password', '@api.focusnfe.com.br'].join(''),
    'https://api.focusnfe.com.br:444',
    'https://api.focusnfe.com.br#@attacker.example',
  ])('rejects an unsafe Focus NFe endpoint: %s', (url) => {
    expect(() => focusBaseUrl(url)).toThrowError(
      expect.objectContaining({ code: 'FISCAL_PROVIDER_BASE_URL_INVALID' }),
    );
  });

  it('removes credential-like fields recursively before persistence or API output', () => {
    const sanitized = sanitizeProviderPayload({
      status: 'autorizado',
      token: 'raw-token',
      api_key: 'raw-api-key',
      certificado: 'raw-certificate',
      nested: {
        authorization: 'Basic secret',
        password: 'raw-password',
        safe: 'visible',
      },
    });

    expect(sanitized).toEqual({
      status: 'autorizado',
      nested: { safe: 'visible' },
    });
    expect(JSON.stringify(sanitized)).not.toMatch(
      /raw-token|raw-api-key|raw-certificate|Basic secret|raw-password/,
    );
  });

  /** F4-L1: nota antiga (de antes do corte) com a mesma referência nas duas empresas. */
  function legacyRecord(scope: typeof tenantA, id: string) {
    const now = new Date('2026-07-25T15:00:00.000Z');
    return {
      tenantId: scope.tenantId, companyId: scope.companyId, id, providerId: 'focus_nfe' as const, type: 'nfe' as const, reference: 'SAME123',
      issueIdempotencyKeyHash: 'a'.repeat(64), issueRequestHash: 'b'.repeat(64), providerStatus: 'processando_autorizacao', providerHttpStatus: 202,
      providerResponse: {}, createdBy: scope.actorId, createdAt: now, updatedAt: now,
    };
  }

  it('scopes equal references independently per tenant and company and never stores the credential (F4-L1: leitura antiga)', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    repository.seed(legacyRecord(tenantA, '00000000-0000-4000-8000-0000000000a1'));
    repository.seed(legacyRecord(tenantB, '00000000-0000-4000-8000-0000000000b1'));
    const resolveRuntimeCredential = vi.fn(async (context: typeof tenantA) => ({
      apiKey: context.tenantId === tenantA.tenantId ? 'tenant-a-secret' : 'tenant-b-secret',
      baseUrl: 'https://homologacao.focusnfe.com.br',
    }));
    // FIX-O16 (I-2): a reconsulta antiga saiu; o download do arquivo da nota antiga usa a credencial de cada empresa.
    const downloadArtifact = vi.fn(async (credential: { apiKey: string }) => ({
      contentType: 'application/xml' as const, filename: `${credential.apiKey.slice(0, 8)}.xml`, body: new Uint8Array([60]),
    }));
    const service = new FiscalFocusService({
      repository,
      integrations: { resolveRuntimeCredential } as unknown as IntegrationConnectionService,
      client: { downloadArtifact } as unknown as FocusNfeClient,
    });

    const first = await service.downloadArtifact(tenantA, '00000000-0000-4000-8000-0000000000a1', 'xml');
    const second = await service.downloadArtifact(tenantB, '00000000-0000-4000-8000-0000000000b1', 'xml');

    expect(first.filename).toBe('tenant-a.xml');
    expect(second.filename).toBe('tenant-b.xml');
    expect(downloadArtifact).toHaveBeenCalledTimes(2);
    expect(resolveRuntimeCredential).toHaveBeenNthCalledWith(1, tenantA, 'focus_nfe');
    expect(resolveRuntimeCredential).toHaveBeenNthCalledWith(2, tenantB, 'focus_nfe');
    expect(await service.list(tenantA)).toHaveLength(1);
    expect(await service.list(tenantB)).toHaveLength(1);
    expect(JSON.stringify(repository.records)).not.toMatch(/tenant-a-secret|tenant-b-secret/);
    expect(JSON.stringify(repository.auditEvents)).not.toMatch(/tenant-a-secret|tenant-b-secret/);
  });

  it('does not let another tenant read or download a known fiscal document id (F4-L1: o cancelamento é o da v2)', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    repository.seed(legacyRecord(tenantA, '00000000-0000-4000-8000-0000000000a2'));
    const client = { downloadArtifact: vi.fn() };
    const service = new FiscalFocusService({
      repository,
      integrations: {
        resolveRuntimeCredential: vi.fn(async () => ({
          apiKey: 'tenant-secret',
          baseUrl: 'https://api.focusnfe.com.br',
        })),
      } as unknown as IntegrationConnectionService,
      client: client as unknown as FocusNfeClient,
    });

    await expect(service.get(tenantB, '00000000-0000-4000-8000-0000000000a2')).rejects.toMatchObject({
      code: 'FISCAL_DOCUMENT_NOT_FOUND',
    });
    await expect(service.downloadArtifact(tenantB, '00000000-0000-4000-8000-0000000000a2', 'xml')).rejects.toMatchObject({
      code: 'FISCAL_DOCUMENT_NOT_FOUND',
    });
    expect(client.downloadArtifact).not.toHaveBeenCalled();
  });
  it('rejects oversized provider responses without returning their contents', async () => {
    const marker = 'provider-secret-marker';
    const client = new FocusNfeClient({
      fetch: vi.fn(async () => new Response(JSON.stringify({
        mensagem: marker,
        padding: 'x'.repeat(1_048_576),
      }), { status: 200 })),
    });

    await expect(client.consult(
      { apiKey: 'focus-api-secret' },
      'nfe',
      'OVERLIMIT1',
    )).rejects.toMatchObject({
      code: 'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
      message: 'The fiscal provider response exceeded the safe limit.',
    });
  });
});
