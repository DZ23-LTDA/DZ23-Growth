import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { pageOf, rowWindow, type RowWindow } from '../api/src/core/list-page.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleDocumentRepository } from '../api/src/documents/drizzle-document.repository.js';
import { DrizzleInboxRepository } from '../api/src/inbox/drizzle-inbox.repository.js';
import { DrizzleObservabilityRepository } from '../api/src/observability/drizzle-observability.repository.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/* As páginas de conversas, documentos e incidentes no PostgreSQL: empate de data, só as de uma pessoa, o limite exato da página e a outra empresa. Dados SINTETICOS. */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const comBanco = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

comBanco('listas por página (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let inbox: DrizzleInboxRepository;
  let scope: { tenantId: string; companyId: string };
  type Lista = 'conversas' | 'documentos' | 'incidentes';
  const ids: Record<Lista, string[]> = { conversas: [], documentos: [], incidentes: [] };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl! })));
    inbox = new DrizzleInboxRepository(database);
    const { scopes } = await createTenantWithCompanies(admin, 'paginas', 2);
    scope = scopes[0]!;
    for (const empresa of scopes) {
      await adminCompanyScope(admin, empresa);
      const fila = randomUUID();
      await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila SINTETICA')", [fila, empresa.tenantId, empresa.companyId]);
      // Nove da mesma hora (empate) em cada empresa; uma a cada três é da Ana.
      for (let i = 0; i < 9; i += 1) {
        const [id, documento, incidente, envio] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        if (empresa === scope) { ids.conversas.push(id); ids.documentos.push(documento); ids.incidentes.push(incidente); }
        await admin.query(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, queue_id, channel, customer_name, status, assignee_actor_id, updated_at)
          VALUES ($1, $2, $3, $4, 'web_chat', 'Contato SINTETICO', 'open', $5, '2026-12-10T10:00:00Z')`, [id, empresa.tenantId, empresa.companyId, fila, i % 3 === 0 ? 'ana' : 'bia']);
        await admin.query(`INSERT INTO public.document_upload_sessions (id, tenant_id, company_id, idempotency_key_hash, request_fingerprint, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, updated_at)
          VALUES ($1::uuid, $2, $3, encode(sha256($1::text::bytea), 'hex'), repeat('a', 64), $1::text, 'sintetico.pdf', 'application/pdf', 1, repeat('a', 64), 'completed', 'ana', now(), now())`, [envio, empresa.tenantId, empresa.companyId]);
        await admin.query(`INSERT INTO public.tenant_documents (id, tenant_id, company_id, upload_session_id, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
          VALUES ($1, $2, $3, $4::uuid, $4::text, 'sintetico.pdf', 'application/pdf', 1, repeat('a', 64), 'ready', 'ana', '2026-12-10T10:00:00Z')`, [documento, empresa.tenantId, empresa.companyId, envio]);
        await admin.query(`INSERT INTO public.observability_incidents (id, tenant_id, company_id, service, severity, message, source, status, opened_at, opened_by)
          VALUES ($1, $2, $3, 'api', 'info', 'SINTETICO', 'teste', 'open', '2026-12-10T10:00:00Z', 'ana')`, [incidente, empresa.tenantId, empresa.companyId]);
      }
    }
  }, 60_000);
  afterAll(async () => { await database?.shutdown(); await admin.end(); });

  const listas: Record<Lista, (window: RowWindow, pessoa?: string) => Promise<Array<{ id: string }>>> = {
    conversas: (window, pessoa) => inbox.listConversations(scope, { window, ...(pessoa ? { assigneeActorId: pessoa } : {}) }),
    documentos: (window) => new DrizzleDocumentRepository(database).listDocuments(scope, { window }),
    incidentes: (window) => new DrizzleObservabilityRepository(database).listIncidents(scope, window),
  };
  const ler = async (lista: Lista, pageSize: number, pessoa?: string) => {
    const paginas: string[][] = [];
    for (let page = 1; ; page += 1) {
      const { items, meta } = pageOf(await listas[lista](rowWindow({ page, pageSize }), pessoa), { page, pageSize });
      paginas.push(items.map(({ id }) => id));
      if (!meta.hasMore) return paginas;
    }
  };
  /** No empate de data, o código decide: a ordem é uma só, e não a que o banco quiser. */
  const emOrdem = (codigos: string[]): string[] => [...codigos].sort().reverse();

  it.each(['conversas', 'documentos', 'incidentes'] as const)('%s no empate: qualquer tamanho dá todos, uma vez, na mesma ordem, só desta empresa, sem página vazia no limite exato', async (lista) => {
    for (let tamanho = 1; tamanho <= 10; tamanho += 1) {
      const paginas = await ler(lista, tamanho);
      expect(paginas.flat(), `de ${tamanho} em ${tamanho}`).toEqual(emOrdem(ids[lista]));
      expect(paginas, `de ${tamanho} em ${tamanho}`).toHaveLength(Math.ceil(9 / tamanho));
    }
  });

  it('só as de uma pessoa: as dela, e nenhuma outra', async () => {
    const daAna = emOrdem(ids.conversas.filter((_, i) => i % 3 === 0));
    for (const tamanho of [1, 2, 3, 4]) expect((await ler('conversas', tamanho, 'ana')).flat()).toEqual(daAna);
    expect(await ler('conversas', 3, 'ninguem')).toEqual([[]]);
  });
});
