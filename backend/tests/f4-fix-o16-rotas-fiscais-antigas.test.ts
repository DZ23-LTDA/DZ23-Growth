import { drizzle } from 'drizzle-orm/node-postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DrizzleFiscalDocumentRepository, FiscalFocusService, FocusNfeClient, InMemoryFiscalDocumentRepository } from '../api/src/fiscal-focus/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { Pool } from 'pg';
import type { DatabaseService } from '../api/src/database/index.js';
import type { FiscalDocumentRecord } from '../api/src/fiscal-focus/index.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

/*
 * FIX-O16 / I-2 (revisão independente J3) e M-5. As rotas antigas `/api/fiscal/documents*` só CONSULTAM as notas do sistema
 * anterior (R-F4-21): o repositório antigo fica preso a `model_version = 1` em toda leitura (nota nova = inexistente, 404, sem a
 * resposta crua do emissor); reconsultar (`/:id/refresh`) e conciliar (`/reconcile`) saíram como as outras escritas antigas
 * (410 RESOURCE_MOVED, sem chamar serviço nem emissor). "Só os seus" na nota antiga = quem a emitiu (na nota antiga o dono da
 * origem gravado pela migração é o próprio `created_by`). Mensagens em português. Dados SINTETICOS.
 */
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute, 0));
const V1_DONO = '0f160000-0000-4000-8000-000000000001';
const V1_VENDEDOR = '0f160000-0000-4000-8000-000000000002';
const V2_VENDEDOR = '0f160000-0000-4000-8000-000000000003';
const V2_DONO = '0f160000-0000-4000-8000-000000000004';

function note(id: string, modelVersion: 1 | 2, createdBy: string, minute: number): FiscalDocumentRecord {
  return {
    tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, id, providerId: 'focus_nfe', type: 'nfe',
    reference: `REF-SINTETICO-V${modelVersion}-${minute}`, issueIdempotencyKeyHash: id.replace(/-/gu, '').padEnd(64, 'a'),
    issueRequestHash: 'b'.repeat(64), providerStatus: modelVersion === 2 ? 'processing' : 'autorizado', providerHttpStatus: 200,
    providerResponse: modelVersion === 2 ? { segredoDoEmissor: 'RESPOSTA-CRUA-V2-SINTETICA' } : { numero: String(minute) },
    createdBy, createdAt: at(minute), updatedAt: at(minute), modelVersion,
  };
}

const NOTES = [note(V1_DONO, 1, 'dono-1', 1), note(V1_VENDEDOR, 1, 'vendedor-1', 2), note(V2_VENDEDOR, 2, 'vendedor-1', 3), note(V2_DONO, 2, 'dono-1', 4)];

/** O plugin monta o repositório em memória sozinho (NODE_ENV=test): as notas entram na primeira leitura da instância. */
function seedPluginRepository(): void {
  const seeded = new WeakSet<object>();
  const seedOnce = (repository: InMemoryFiscalDocumentRepository) => {
    if (seeded.has(repository)) return;
    seeded.add(repository);
    for (const record of NOTES) repository.seed(record);
  };
  const prototype = InMemoryFiscalDocumentRepository.prototype;
  const findById = prototype.findById;
  const list = prototype.list;
  vi.spyOn(prototype, 'findById').mockImplementation(function (this: InMemoryFiscalDocumentRepository, ...args) {
    seedOnce(this);
    return findById.apply(this, args);
  });
  vi.spyOn(prototype, 'list').mockImplementation(function (this: InMemoryFiscalDocumentRepository, ...args) {
    seedOnce(this);
    return list.apply(this, args);
  });
}

async function appWithFiscal() {
  return buildTestApp({}, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['fiscal'])),
    ...accessTestMemberData(),
  });
}

function body(raw: string): { data?: Array<{ id: string; providerResponse?: unknown }>; error?: { code?: string; message?: string; details?: { next?: string } } } {
  return JSON.parse(raw) as ReturnType<typeof body>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FIX-O16 (I-2): nota nova (model_version 2) não aparece nas rotas antigas', () => {
  it('lista sem legacy=true, lista com legacy=true e GET :id/artefato: só notas antigas; a nota nova é 404 em português', async () => {
    seedPluginRepository();
    const context = await appWithFiscal();
    try {
      const plain = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/fiscal/documents' });
      expect(plain.statusCode, plain.body).toBe(200);
      expect(body(plain.body).data?.map((item) => item.id).sort()).toEqual([V1_DONO, V1_VENDEDOR].sort());
      expect(plain.body).not.toContain('RESPOSTA-CRUA-V2-SINTETICA');

      const legacy = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/fiscal/documents?legacy=true' });
      expect(body(legacy.body).data?.map((item) => item.id).sort()).toEqual([V1_DONO, V1_VENDEDOR].sort());

      const own = await sendAs(context.app, 'dono-1', { method: 'GET', url: `/api/fiscal/documents/${V1_DONO}` });
      expect(own.statusCode, own.body).toBe(200);

      for (const url of [`/api/fiscal/documents/${V2_DONO}`, `/api/fiscal/documents/${V2_DONO}/artifacts/xml`]) {
        const response = await sendAs(context.app, 'dono-1', { method: 'GET', url });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(404);
        expect(body(response.body).error).toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND', message: 'Nota fiscal não encontrada.' });
        expect(response.body).not.toContain('RESPOSTA-CRUA-V2-SINTETICA');
      }
    } finally {
      await context.app.close();
    }
  });

  it('"só os seus" (vendedor): só a nota antiga que ele emitiu; a antiga de outra pessoa e a nova dele são 404', async () => {
    seedPluginRepository();
    const context = await appWithFiscal();
    try {
      for (const url of ['/api/fiscal/documents', '/api/fiscal/documents?legacy=true']) {
        const response = await sendAs(context.app, 'vendedor-1', { method: 'GET', url });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
        expect(body(response.body).data?.map((item) => item.id), url).toEqual([V1_VENDEDOR]);
      }
      expect((await sendAs(context.app, 'vendedor-1', { method: 'GET', url: `/api/fiscal/documents/${V1_VENDEDOR}` })).statusCode).toBe(200);
      for (const id of [V1_DONO, V2_VENDEDOR]) {
        const response = await sendAs(context.app, 'vendedor-1', { method: 'GET', url: `/api/fiscal/documents/${id}` });
        expect(response.statusCode, id).toBe(404);
        expect(errorCode(response.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
      }
    } finally {
      await context.app.close();
    }
  });
});

describe('FIX-O16 (I-2): reconsultar e conciliar pela rota antiga → 410 RESOURCE_MOVED, sem serviço e sem emissor', () => {
  it('refresh (nota antiga e nota nova) e reconcile respondem 410 com o caminho novo; nada chega à Focus', async () => {
    seedPluginRepository();
    const focusConsult = vi.spyOn(FocusNfeClient.prototype, 'consult');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const context = await appWithFiscal();
    try {
      // FIX-O21 (Q2): a nota NOVA vai para a reconsulta v2 do mesmo id; a nota do sistema ANTERIOR não tem reconsulta v2 (lá ela é
      // 404): o 410 orienta conferir no portal do emissor/autoridade, sem apontar rota que não serve.
      const fresh = await sendAs(context.app, 'dono-1', { method: 'POST', url: `/api/fiscal/documents/${V2_DONO}/refresh`, payload: {} });
      expect(fresh.statusCode, fresh.body).toBe(410);
      expect(body(fresh.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: `/api/fiscal/v2/documents/${V2_DONO}/refresh` } });
      const old = await sendAs(context.app, 'dono-1', { method: 'POST', url: `/api/fiscal/documents/${V1_DONO}/refresh`, payload: {} });
      expect(old.statusCode, old.body).toBe(410);
      expect(body(old.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { legacy: true } });
      expect(body(old.body).error?.details?.next).toBeUndefined();
      expect(body(old.body).error?.message).toMatch(/portal do emissor ou da autoridade fiscal/u);
      expect(old.body).not.toContain('/api/fiscal/v2/');
      const malformed = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/fiscal/documents/nao-e-id/refresh', payload: {} });
      expect(malformed.statusCode).toBe(410);
      expect(body(malformed.body).error?.details?.next).toBe('/api/fiscal/v2/documents/:id/refresh');

      const reconcile = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/fiscal/documents/reconcile', payload: {} });
      expect(reconcile.statusCode, reconcile.body).toBe(410);
      expect(body(reconcile.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/fiscal/v2/documents' } });
      expect(body(reconcile.body).error?.message).toMatch(/caminho antigo/u);

      expect(focusConsult).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await context.app.close();
    }
  });

  it('FIX-O22 (P3): a leitura do repositório antigo falha → o 410 sai com o caminho padrão (nunca 500)', async () => {
    vi.spyOn(InMemoryFiscalDocumentRepository.prototype, 'findById').mockRejectedValue(new Error('banco fora SINTETICO'));
    const context = await appWithFiscal();
    try {
      const response = await sendAs(context.app, 'dono-1', { method: 'POST', url: `/api/fiscal/documents/${V1_DONO}/refresh`, payload: {} });
      expect(response.statusCode, response.body).toBe(410);
      expect(body(response.body).error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: `/api/fiscal/v2/documents/${V1_DONO}/refresh` } });
      expect(response.body).not.toContain('banco fora');
    } finally {
      await context.app.close();
    }
  });

  it('o perfil continua decidindo antes: sem fiscal.edit (vendedor) → 403, não 410', async () => {
    const context = await appWithFiscal();
    try {
      const response = await sendAs(context.app, 'vendedor-1', { method: 'POST', url: `/api/fiscal/documents/${V1_VENDEDOR}/refresh`, payload: {} });
      expect(response.statusCode).toBe(403);
      expect(errorCode(response.body)).not.toBe('RESOURCE_MOVED');
    } finally {
      await context.app.close();
    }
  });

  it('o serviço e o repositório antigos não reconsultam nem gravam nota (consult, reconcileInvoices e update saíram)', () => {
    const service = Object.getOwnPropertyNames(FiscalFocusService.prototype);
    for (const removed of ['consult', 'reconcileInvoices']) expect(service, removed).not.toContain(removed);
    for (const repository of [DrizzleFiscalDocumentRepository.prototype, InMemoryFiscalDocumentRepository.prototype]) {
      expect(Object.getOwnPropertyNames(repository)).not.toContain('update');
    }
  });
});

describe('FIX-O16 (I-2): o repositório antigo prende model_version = 1 em toda leitura', () => {
  function capture() {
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
    return { queries, repository: new DrizzleFiscalDocumentRepository(database) };
  }
  const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

  it('findById e list (com e sem filtro) levam "model_version = 1" no WHERE, antes do LIMIT', async () => {
    const { queries, repository } = capture();
    await repository.findById(scope, V1_DONO);
    await repository.list(scope, 100);
    await repository.list(scope, 100, { createdBy: 'vendedor-1' });
    expect(queries).toHaveLength(3);
    for (const query of queries) expect(query.text).toMatch(/where .*"fiscal_documents"\.model_version = 1.* limit \$\d+/iu);
  });

  it('em memória: nota nova nunca sai da lista nem do findById', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    for (const record of NOTES) repository.seed(record);
    expect((await repository.list(scope, 100)).map((row) => row.id).sort()).toEqual([V1_DONO, V1_VENDEDOR].sort());
    expect(await repository.findById(scope, V2_DONO)).toBeNull();
  });

  it('M-5: sem a conexão da Focus, o download da nota antiga responde em português', async () => {
    const repository = new InMemoryFiscalDocumentRepository();
    repository.seed(note(V1_DONO, 1, 'dono-1', 1));
    const service = new FiscalFocusService({
      repository,
      integrations: { resolveRuntimeCredential: vi.fn(async () => undefined) } as unknown as IntegrationConnectionService,
      client: {} as unknown as FocusNfeClient,
    });
    await expect(service.downloadArtifact({ ...scope, actorId: 'dono-1' }, V1_DONO, 'xml')).rejects.toMatchObject({
      code: 'FISCAL_PROVIDER_NOT_CONNECTED', statusCode: 409,
      message: 'Conecte e valide a Focus NFe para baixar o arquivo das notas do sistema anterior.',
    });
  });
});
