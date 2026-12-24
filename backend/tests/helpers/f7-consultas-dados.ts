/**
 * F7-FIX-SEG-3 (B6): dados para o vigia das consultas do despacho chegar até o fim onde sai arquivo ou conversa: notas, documentos, fotos, anexos
 * e atendimento. Tudo SINTETICO; o conteúdo fica num armazenamento em memória.
 */
import { createHash, randomUUID } from 'node:crypto';

import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../../api/src/fiscal/archive/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../../api/src/fiscal/tax-engine/calculation.repository.js';
import { companyRows } from './f7-api-v1-real.js';
import { ArchiveFakeProvider, MemoryArchiveStorage, archiveResolver, bytes, openNotasSimulatorXml, syntheticPdf } from './fiscal-archive-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticAccessKey } from './fiscal-issuance-fakes.js';

import type { Client } from 'pg';
import type { DatabaseService } from '../../api/src/database/index.js';

interface Scope { tenantId: string; companyId: string }
export interface VigiaData {
  storage: MemoryArchiveStorage;
  establishmentId: string;
  documentIds: string[];
  receivedId: string;
  exportId: string;
  mediaKey: string;
  threadId: string;
  queueId: string;
  /** Lista ensinada ao vigia: caminho da lista e o id que ela serve às rotas `:id`. */
  lists: [string, string][];
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export async function seedVigiaData(admin: Client, database: DatabaseService, scope: Scope, ownerId: string, refs: { partyId: string; financeDocumentId: string; serviceOrderId: string }, notes = 50): Promise<VigiaData> {
  const { tenantId, companyId } = scope;
  const storage = new MemoryArchiveStorage({ now: () => new Date() });
  const [establishment] = await companyRows(admin, scope, `INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
    VALUES ($1, $2, true, 'Matriz SINTETICA', '12345678000195', 'America/Manaus', 'teste:vigia', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000') RETURNING id::text AS id`, tenantId, companyId) as { id: string }[];
  const establishmentId = establishment!.id;

  // As notas, pelos serviços do produto, com o emissor de mentira; cada uma com o XML e o DANFE guardados.
  let sequence = 0;
  const provider = new FakeFiscalProvider();
  provider.issueScript = (_reference, type) => authorizedOutcome(type, ++sequence);
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({
    backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
    providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date() },
  });
  const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock: { now: () => new Date() }, providers: archiveResolver(new ArchiveFakeProvider()) });
  const documentIds: string[] = [];
  for (let index = 0; index < notes; index += 1) {
    const { document } = await issuance.issue({ ...scope, actorId: ownerId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `vigia-${randomUUID()}`,
    });
    const system = { ...scope, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema' as const, ownOnly: false, audit: async () => undefined };
    await archive.storeNow(system, { documentId: document.id, kind: 'xml_autorizado', body: bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! })), source: 'open_notas_br' });
    await archive.storeNow(system, { documentId: document.id, kind: 'pdf', body: syntheticPdf(), source: 'open_notas_br' });
    documentIds.push(document.id);
  }

  const [receivedId, exportId, receivedFile] = [randomUUID(), randomUUID(), randomUUID()];
  const receivedKey = syntheticAccessKey('55', 801);
  await companyRows(admin, scope, `INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, total_cents, issued_at, provider_status, payload_kind, created_by)
    VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, '99888777000166', 55000, '2026-12-10T15:00:00Z', 'autorizada', 'completo', 'teste')`, receivedId, tenantId, companyId, establishmentId, receivedKey);
  await companyRows(admin, scope, `INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type, size_bytes, sha256, retention_class, retention_policy_version, created_by)
    VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, '2026-12', $6, 'application/xml', 100, $7, 'nota_fiscal', 1, 'teste')`, receivedFile, tenantId, companyId, receivedId, establishmentId,
  `fiscal/${tenantId}/${companyId}/2026-12/${receivedKey}-xml_recebido-${sha(receivedKey).slice(0, 16)}.xml`, sha(receivedKey));
  await companyRows(admin, scope, `INSERT INTO public.fiscal_batch_exports (id, tenant_id, company_id, establishment_id, competence, environment, status, requested_by, finished_at, object_key, sha256, size_bytes, file_count, expires_at)
    VALUES ($1, $2, $3, $4, '2026-12', 'producao', 'pronta', 'teste', now(), $6, $5, 100, 1, now() + interval '7 days')`, exportId, tenantId, companyId, establishmentId, sha(exportId), `fiscal-exports/${tenantId}/${companyId}/${exportId}.zip`);

  // Documento, arquivo da empresa, foto da ordem e anexo da conta.
  const [session, fileId, assetId, photoId, attachmentId, transferable] = Array.from({ length: 6 }, () => randomUUID());
  const place = (module: string, name: string) => `tenants/${tenantId}/companies/${companyId}/${module}/${name}`;
  await companyRows(admin, scope, `INSERT INTO public.document_upload_sessions (id, tenant_id, company_id, idempotency_key_hash, request_fingerprint, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $4, $5, 'contrato.pdf', 'application/pdf', 100, $4, 'reserved', $6, now(), now())`, session, tenantId, companyId, sha(session!), place('documents', `${fileId}.pdf`), ownerId);
  await companyRows(admin, scope, `INSERT INTO public.tenant_documents (id, tenant_id, company_id, upload_session_id, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
    VALUES ($1, $2, $3, $4, $5, 'contrato.pdf', 'application/pdf', 100, $6, 'ready', $7, now())`, fileId, tenantId, companyId, session, place('documents', `${fileId}.pdf`), sha(session!), ownerId);
  await companyRows(admin, scope, `INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
    VALUES ($1, $2, $3, 'attachment', $4, 'logo.png', 'image/png', 100, $5, 'ready', $6, now(), now())`, assetId, tenantId, companyId, place('assets', `${assetId}.png`), sha(assetId!), ownerId);
  await companyRows(admin, scope, `INSERT INTO public.service_order_attachments (id, tenant_id, company_id, service_order_id, kind, mime_type, sha256, size_bytes, object_key, created_by)
    VALUES ($1, $2, $3, $4, 'foto', 'image/png', $5, 100, $7, $6)`, photoId, tenantId, companyId, refs.serviceOrderId, sha(photoId!), ownerId, `service-orders/${tenantId}/${companyId}/${photoId}.png`);
  await companyRows(admin, scope, `INSERT INTO public.fin_document_attachments (id, tenant_id, company_id, document_id, storage_key, file_name, mime, size_bytes, created_by)
    VALUES ($1, $2, $3, $4, $5, 'comprovante.pdf', 'application/pdf', 100, $6)`, attachmentId, tenantId, companyId, refs.financeDocumentId, place('finance', `${attachmentId}.pdf`), ownerId);

  // Atendimento: fila com a pessoa, contato ligado ao cliente, conversa com mensagem, e a conversa antiga do WhatsApp com uma foto recebida.
  const [queueId, contactId, conversationId, threadId] = [randomUUID(), randomUUID(), randomUUID(), transferable!];
  await companyRows(admin, scope, "INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICA', 'manual', 5, 'UTC', true)", queueId, tenantId, companyId);
  await companyRows(admin, scope, `INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, phone, display_name, party_id, party_link_status, party_linked_by, party_linked_at, created_at, updated_at)
    VALUES ($1, $2, $3, 'meta_whatsapp', '5511900000001', '5511900000001', 'Pessoa SINTETICA', $4, 'confirmado', 'teste', now(), now(), now())`, contactId, tenantId, companyId, refs.partyId);
  await companyRows(admin, scope, `INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, version, unread_count, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', 1, 0, now(), now())`, conversationId, tenantId, companyId, contactId, queueId);
  await companyRows(admin, scope, "INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, body, idempotency_key, created_at) VALUES ($1, $2, $3, $4, 'inbound', 'SINTETICO', $5, now())", randomUUID(), tenantId, companyId, conversationId, randomUUID());
  const mediaKey = place('sofia-media', `${randomUUID()}.jpg`);
  await companyRows(admin, scope, "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'teste')", threadId, tenantId, companyId,
    JSON.stringify({ name: 'Conversa SINTETICA', status: 'open', messages: [{ id: 'm1', role: 'user', text: 'Segue a foto', media: { type: 'image', mimeType: 'image/jpeg', objectKey: mediaKey } }] }));

  const [noteFile] = await companyRows(admin, scope, "SELECT id::text AS id FROM public.fiscal_document_files WHERE document_id = $1 AND kind = 'pdf'", documentIds[0]) as { id: string }[];

  return {
    storage, queueId, establishmentId, documentIds, receivedId, exportId, mediaKey, threadId,
    lists: [
      ['/api/fiscal/v2/files', noteFile!.id], ['/api/fiscal/v2/documents', documentIds[0]!],
      ['/api/fiscal/v2/received', receivedId], [`/api/fiscal/v2/received/${receivedId}/downloads`, receivedFile], ['/api/fiscal/v2/exports', exportId], ['/api/establishments', establishmentId],
      ['/api/documents', fileId!], ['/api/assets', assetId!], ['/api/service-orders', refs.serviceOrderId], [`/api/service-orders/${refs.serviceOrderId}/attachments`, photoId!],
      ['/api/finance/documents', refs.financeDocumentId], [`/api/finance/documents/${refs.financeDocumentId}/attachments`, attachmentId!],
      ['/api/inbox/queues', queueId], ['/api/inbox/v2/conversations', conversationId], ['/api/inbox/conversations', conversationId], ['/api/messaging/contacts', contactId], ['/api/whatsapp', threadId],
    ],
  };
}

/**
 * Apaga tudo o que o inquilino do teste deixou, em qualquer tabela: testes que rodam depois no mesmo banco conferem voltas de migração, que recusam
 * quando há dado. Repete enquanto diminuir, porque uma tabela pode depender da outra. Devolve o que sobrou.
 */
export async function wipeTenant(admin: Client, scopes: readonly Scope[]): Promise<string[]> {
  const tables = (await admin.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1")).rows.map((row) => row.name);
  const { tenantId } = scopes[0]!;
  const filled = async () => {
    const found = new Set<string>();
    for (const scope of scopes) {
      const rows = await companyRows(admin, scope, tables.map((name) => `SELECT '${name}' AS name WHERE EXISTS (SELECT 1 FROM public.${name} WHERE tenant_id::text = '${tenantId}')`).join(' UNION ALL ')) as { name: string }[];
      for (const { name } of rows) found.add(name);
    }
    return [...found];
  };
  let left = await filled();
  for (let before = Infinity; left.length > 0 && left.length < before;) {
    before = left.length;
    for (const table of left) {
      await companyRows(admin, scopes[0]!, `ALTER TABLE public.${table} DISABLE TRIGGER USER`).catch(() => undefined);
      for (const scope of scopes) await companyRows(admin, scope, `DELETE FROM public.${table} WHERE tenant_id::text = $1`, tenantId).catch(() => undefined);
      await companyRows(admin, scopes[0]!, `ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    }
    left = await filled();
  }
  if (left.length === 0) await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
  return left;
}
