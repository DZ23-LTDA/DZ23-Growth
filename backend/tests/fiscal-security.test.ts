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

  it('scopes equal idempotency keys and references independently per tenant and company', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const resolveRuntimeCredential = vi.fn(async (context: typeof tenantA) => ({
      apiKey: context.tenantId === tenantA.tenantId ? 'tenant-a-secret' : 'tenant-b-secret',
      baseUrl: 'https://homologacao.focusnfe.com.br',
    }));
    const issue = vi.fn(async (credential: { apiKey: string }) => ({
      httpStatus: 201,
      providerStatus: 'autorizado',
      payload: { status: 'autorizado', credentialMarker: credential.apiKey.slice(0, 8) },
    }));
    const service = new FiscalFocusService({
      repository,
      integrations: { resolveRuntimeCredential } as unknown as IntegrationConnectionService,
      client: { issue } as unknown as FocusNfeClient,
    });
    const request = {
      type: 'nfe' as const,
      reference: 'SAME123',
      payload: { valor_total: 100 },
      idempotencyKey: 'same-idempotency-key',
    };

    const first = await service.issue(tenantA, request);
    const second = await service.issue(tenantB, request);

    expect(first.id).not.toBe(second.id);
    expect(issue).toHaveBeenCalledTimes(2);
    expect(resolveRuntimeCredential).toHaveBeenNthCalledWith(1, tenantA, 'focus_nfe');
    expect(resolveRuntimeCredential).toHaveBeenNthCalledWith(2, tenantB, 'focus_nfe');
    expect(await service.list(tenantA)).toHaveLength(1);
    expect(await service.list(tenantB)).toHaveLength(1);
    expect(JSON.stringify(repository.records)).not.toMatch(/tenant-a-secret|tenant-b-secret/);
    expect(JSON.stringify(repository.auditEvents)).not.toMatch(/tenant-a-secret|tenant-b-secret/);
  });

  it('does not let another tenant consult or cancel a known fiscal document id', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const client = {
      issue: vi.fn(async () => ({
        httpStatus: 201,
        providerStatus: 'autorizado',
        payload: { status: 'autorizado' },
      })),
      consult: vi.fn(),
      cancel: vi.fn(),
    };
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
    const document = await service.issue(tenantA, {
      type: 'nfce',
      reference: 'ISOLATED1',
      payload: { valor_total: 100 },
      idempotencyKey: 'isolated-idempotency-key',
    });

    await expect(service.consult(tenantB, document.id)).rejects.toMatchObject({
      code: 'FISCAL_DOCUMENT_NOT_FOUND',
    });
    await expect(service.cancel(tenantB, document.id, {
      justification: 'Documento emitido para outro tenant',
      idempotencyKey: 'isolated-cancel-key',
    })).rejects.toMatchObject({
      code: 'FISCAL_DOCUMENT_NOT_FOUND',
    });
    expect(client.consult).not.toHaveBeenCalled();
    expect(client.cancel).not.toHaveBeenCalled();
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
