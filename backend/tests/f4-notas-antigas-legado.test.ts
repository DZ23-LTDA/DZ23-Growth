import { describe, expect, it, vi } from 'vitest';

import { FiscalFocusService, InMemoryFiscalDocumentRepository } from '../api/src/fiscal-focus/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

/*
 * FIX-O9 (item 9): "Notas do sistema anterior". Com `?legacy=true`: só `model_version = 1`, da mais nova para a mais antiga,
 * paginada por cursor opaco (`meta.nextCursor`, padrão do projeto; `null` no fim). FIX-O16 (I-2): sem o parâmetro, a lista
 * (no máximo 200, sem cursor) também só traz as notas antigas — a nota nova nunca aparece pela rota antiga. Dados SINTETICOS.
 */
const context = { tenantId: '00000000-0000-4000-8000-000000000001', companyId: '00000000-0000-4000-8000-000000000011', actorId: 'dono-1', requestId: 'r-1' };
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute, 0));

function record(index: number, modelVersion: 1 | 2, createdBy = 'dono-1') {
  return {
    tenantId: context.tenantId, companyId: context.companyId, id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    providerId: 'focus_nfe' as const, type: 'nfe' as const, reference: `REF-SINTETICO-${modelVersion}-${index}`,
    issueIdempotencyKeyHash: String(index).padStart(64, 'a'), issueRequestHash: 'b'.repeat(64), providerStatus: 'autorizado', providerHttpStatus: 200,
    providerResponse: {}, createdBy, createdAt: at(index), updatedAt: at(index), modelVersion,
  };
}

function service() {
  const repository = new InMemoryFiscalDocumentRepository();
  for (let index = 1; index <= 5; index += 1) repository.seed(record(index, 1, index === 2 ? 'outra-pessoa' : 'dono-1'));
  repository.seed(record(6, 2));
  repository.seed(record(7, 2));
  return new FiscalFocusService({
    repository, integrations: { resolveRuntimeCredential: vi.fn() } as unknown as IntegrationConnectionService, client: {} as unknown as FocusNfeClient,
  });
}

describe('FIX-O9 (9): notas do sistema anterior (model_version 1) com cursor', () => {
  it('só as antigas, da mais nova para a mais antiga, em páginas com nextCursor até o fim', async () => {
    const fiscal = service();
    const first = await fiscal.listLegacyPage(context, 2, null);
    expect(first.items.map((item) => item.reference)).toEqual(['REF-SINTETICO-1-5', 'REF-SINTETICO-1-4']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await fiscal.listLegacyPage(context, 2, first.nextCursor);
    expect(second.items.map((item) => item.reference)).toEqual(['REF-SINTETICO-1-3', 'REF-SINTETICO-1-2']);
    const last = await fiscal.listLegacyPage(context, 2, second.nextCursor);
    expect(last).toMatchObject({ items: [{ reference: 'REF-SINTETICO-1-1' }], nextCursor: null });
  });

  it('"só os seus" filtra antes da página; cursor adulterado → 400 FISCAL_LEGACY_CURSOR_INVALID', async () => {
    const fiscal = service();
    const own = await fiscal.listLegacyPage(context, 10, null, { ownOnly: true });
    expect(own.items.map((item) => item.reference)).toEqual(['REF-SINTETICO-1-5', 'REF-SINTETICO-1-4', 'REF-SINTETICO-1-3', 'REF-SINTETICO-1-1']);
    await expect(fiscal.listLegacyPage(context, 2, 'nao-e-cursor')).rejects.toMatchObject({ code: 'FISCAL_LEGACY_CURSOR_INVALID', statusCode: 400 });
  });

  it('FIX-O16 (I-2): sem o filtro, a lista antiga também só traz as notas do sistema anterior (as novas não aparecem)', async () => {
    const all = await service().list(context, 100);
    expect(all.map((item) => item.reference)).toEqual(['REF-SINTETICO-1-5', 'REF-SINTETICO-1-4', 'REF-SINTETICO-1-3', 'REF-SINTETICO-1-2',
      'REF-SINTETICO-1-1']);
  });
});

describe('FIX-O9 (9): rota GET /api/fiscal/documents?legacy=true', () => {
  it('responde a página com meta.nextCursor; cursor inválido → 400; sem o parâmetro, a lista sem cursor', async () => {
    const app = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['fiscal'])),
      ...accessTestMemberData(),
    });
    try {
      const headers = { authorization: `Bearer ${await accessTestToken('dono-1')}` };
      const legacy = await app.app.inject({ method: 'GET', url: '/api/fiscal/documents?legacy=true&limit=20', headers });
      expect(legacy.statusCode, legacy.body).toBe(200);
      expect(JSON.parse(legacy.body)).toMatchObject({ success: true, data: [], meta: { nextCursor: null } });
      const bad = await app.app.inject({ method: 'GET', url: '/api/fiscal/documents?legacy=true&cursor=abc', headers });
      expect(bad.statusCode).toBe(400);
      expect(errorCode(bad.body)).toBe('FISCAL_LEGACY_CURSOR_INVALID');
      const plain = await app.app.inject({ method: 'GET', url: '/api/fiscal/documents', headers });
      expect(JSON.parse(plain.body)).toMatchObject({ success: true, data: [] });
      expect(JSON.parse(plain.body).meta?.nextCursor).toBeUndefined();
    } finally {
      await app.app.close();
    }
  });
});

describe('FIX-O9 (22): cancelar pela rota antiga responde 410 sem validar o :id', () => {
  it('id malformado → 410 RESOURCE_MOVED (não 400); id válido → 410 com o caminho novo; sem perfil → 403 antes', async () => {
    const app = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['fiscal'])),
      ...accessTestMemberData(),
    });
    try {
      const headers = { authorization: `Bearer ${await accessTestToken('dono-1')}` };
      const malformed = await app.app.inject({ method: 'POST', url: '/api/fiscal/documents/nao-e-um-id/cancel', headers, payload: {} });
      expect(malformed.statusCode, malformed.body).toBe(410);
      expect(JSON.parse(malformed.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/fiscal/v2/documents/:id/cancel' } });
      const id = '0c5a0000-0000-4000-8000-0000000f0022';
      const valid = await app.app.inject({ method: 'POST', url: `/api/fiscal/documents/${id}/cancel`, headers, payload: {} });
      expect(valid.statusCode).toBe(410);
      expect(JSON.parse(valid.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: `/api/fiscal/v2/documents/${id}/cancel` } });
      // O papel continua conferido antes: quem não pode excluir nota recebe 403, mesmo com id malformado.
      const seller = { authorization: `Bearer ${await accessTestToken('vendedor-1')}` };
      const refused = await app.app.inject({ method: 'POST', url: '/api/fiscal/documents/nao-e-um-id/cancel', headers: seller, payload: {} });
      expect(refused.statusCode).toBe(403);
    } finally {
      await app.app.close();
    }
  });
});