import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import type { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFiscalDocumentRepository } from '../api/src/fiscal-focus/drizzle-fiscal-focus.repository.js';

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

  it('FIX-O1: o filtro "só os seus" vem antes do limite (150 notas de outra pessoa + 2 do vendedor, limite 100)', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    const service = new FiscalFocusService({
      repository,
      integrations: { resolveRuntimeCredential: vi.fn() } as unknown as IntegrationConnectionService,
      client: {} as unknown as FocusNfeClient,
    });
    // As 2 do vendedor são as mais ANTIGAS: com o filtro depois do limite, sairiam da janela das 100 mais novas.
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute, 0));
    await repository.insert({ ...documentBy('vendedor-1', '00000000-0000-4000-8000-000000000a01', 'PROPRIA-SINTETICO-1'), createdAt: at(0), updatedAt: at(0) });
    await repository.insert({ ...documentBy('vendedor-1', '00000000-0000-4000-8000-000000000a02', 'PROPRIA-SINTETICO-2'), createdAt: at(1), updatedAt: at(1) });
    for (let index = 0; index < 150; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      await repository.insert({ ...documentBy('outra-pessoa', id, `ALHEIA-SINTETICO-${index}`), createdAt: at(10 + index), updatedAt: at(10 + index) });
    }
    const own = await service.list(context, 100, { ownOnly: true });
    expect(own.map((doc) => doc.reference)).toEqual(['PROPRIA-SINTETICO-2', 'PROPRIA-SINTETICO-1']);
    const all = await service.list(context, 100);
    expect(all).toHaveLength(100);
    expect(all.every((doc) => doc.reference.startsWith('ALHEIA-SINTETICO-'))).toBe(true);
  });

  it('FIX-O1: o repositório em memória filtra por createdBy antes do limite', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    for (let index = 0; index < 5; index += 1) {
      await repository.insert(documentBy('outra-pessoa', `00000000-0000-4000-8000-0000000000c${index}`, `ALHEIA-SINTETICO-R${index}`));
    }
    await repository.insert(documentBy('vendedor-1', '00000000-0000-4000-8000-0000000000d1', 'PROPRIA-SINTETICO-R1'));
    const rows = await repository.list(context, 2, { createdBy: 'vendedor-1' });
    expect(rows.map((row) => row.reference)).toEqual(['PROPRIA-SINTETICO-R1']);
    expect(await repository.list(context, 2)).toHaveLength(2);
  });

  it('FIX-O1: o repositório do banco põe created_by no WHERE (antes do LIMIT), com valor parametrizado', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const client = {
      query: async (config: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
        const text = typeof config === 'string' ? config : config.text;
        queries.push({ text, values: params ?? (typeof config === 'string' ? [] : config.values ?? []) });
        return { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
      },
    };
    const db = drizzle({ client: client as unknown as Pool });
    const database = { withTenantScope: (_scope: unknown, work: (tx: unknown) => unknown) => work(db) } as unknown as DatabaseService;
    const repository = new DrizzleFiscalDocumentRepository(database);

    await repository.list(context, 100, { createdBy: 'vendedor-1' });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toMatch(/where .*"created_by" = \$\d+.* order by .* limit \$\d+/iu);
    expect(queries[0]!.values).toContain('vendedor-1');

    await repository.list(context, 100);
    expect(queries[1]!.text).not.toMatch(/"created_by" =/iu);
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
