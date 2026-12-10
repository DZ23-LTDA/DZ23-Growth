import { describe, expect, it, vi } from 'vitest';

import type {
  FocusNfeClient} from '../api/src/fiscal-focus/index.js';
import {
  FiscalFocusService,
  InMemoryFiscalDocumentRepository,
} from '../api/src/fiscal-focus/index.js';

import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

// F4 onda 0 (auditoria, ALTO): o vendedor ganhou `fiscal` view com "só os seus". As rotas fiscais
// antigas não filtravam pelo autor; o serviço passa a filtrar quando a rota pede (falha fechada).
const context = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  companyId: '00000000-0000-4000-8000-000000000011',
  actorId: 'vendedor-1',
  requestId: 'request-1',
};

function documentBy(createdBy: string, id: string, reference: string) {
  const now = new Date('2026-12-10T12:00:00.000Z');
  return {
    tenantId: context.tenantId,
    companyId: context.companyId,
    id,
    providerId: 'focus_nfe' as const,
    type: 'nfe' as const,
    reference,
    issueIdempotencyKeyHash: reference.toLowerCase().padEnd(64, 'a'),
    issueRequestHash: 'b'.repeat(64),
    providerStatus: 'autorizado',
    providerHttpStatus: 200,
    providerResponse: {},
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
}

async function setup() {
  const repository = new InMemoryFiscalDocumentRepository();
  const downloadArtifact = vi.fn(async () => ({ contentType: 'application/xml', filename: 'n.xml', body: new Uint8Array([1]) }));
  const service = new FiscalFocusService({
    repository,
    integrations: {
      resolveRuntimeCredential: vi.fn(async () => ({ apiKey: 'k', baseUrl: 'https://homologacao.focusnfe.com.br' })),
    } as unknown as IntegrationConnectionService,
    client: { downloadArtifact } as unknown as FocusNfeClient,
  });
  await repository.insert(documentBy('vendedor-1', '00000000-0000-4000-8000-0000000000a1', 'PROPRIA1'));
  await repository.insert(documentBy('outra-pessoa', '00000000-0000-4000-8000-0000000000b1', 'ALHEIA1'));
  return { service, downloadArtifact };
}

describe('fiscal com "só os seus" (F4 onda 0, ALTO da auditoria)', () => {
  it('lista só as notas emitidas pela própria pessoa', async () => {
    const { service } = await setup();
    const own = await service.list(context, 100, { ownOnly: true });
    expect(own.map((doc) => doc.reference)).toEqual(['PROPRIA1']);
    const all = await service.list(context, 100);
    expect(all.map((doc) => doc.reference).sort()).toEqual(['ALHEIA1', 'PROPRIA1']);
  });

  it('nota de outra pessoa responde não encontrada no detalhe', async () => {
    const { service } = await setup();
    await expect(service.get(context, '00000000-0000-4000-8000-0000000000b1', { ownOnly: true }))
      .rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND', statusCode: 404 });
    await expect(service.get(context, '00000000-0000-4000-8000-0000000000a1', { ownOnly: true }))
      .resolves.toMatchObject({ reference: 'PROPRIA1' });
  });

  it('não baixa XML/PDF de nota de outra pessoa nem chama o provedor', async () => {
    const { service, downloadArtifact } = await setup();
    await expect(service.downloadArtifact(context, '00000000-0000-4000-8000-0000000000b1', 'xml', { ownOnly: true }))
      .rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND' });
    expect(downloadArtifact).not.toHaveBeenCalled();
  });
});
