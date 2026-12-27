import { isArchivedAddress } from '../../omnichannel/previous-owner.js';

import type { Client } from 'pg';
import type { StorageService } from '../storage.service.js';

/*
 * SEG-13: arquivos do armazenamento que nenhuma linha do banco conhece. Só o que é gravado ANTES da linha dele pode ficar assim, numa queda no
 * meio: o arquivo que a Sofia recebia até a migração 20261229000700, o anexo de título e a exportação de relatório feita na hora. Os outros
 * nascem com a linha (anexo, documento, exportação em segundo plano, pacote fiscal) ou têm rotina própria (foto da ordem de serviço); XML e PDF
 * fiscais são regravados na mesma chave e nunca saem por aqui. O que não é destes três aparece na lista e fica onde está.
 *
 * Arquivo sem linha, mas citado numa conversa que não foi excluída, está em uso: não é "sem dono", não entra na lista e não sai. A conversa o
 * cita pelo endereço ou pela mensagem, cujo identificador começa o nome do arquivo que a Sofia recebia antes da migração 20261229000700.
 */
export const REMOVABLE_KINDS = ['sofia-media', 'finance', 'reports'] as const;

export interface StoredObjectKey { key: string; tenantId: string; companyId: string; kind: string }
/** Citado numa conversa; `origin`: a mensagem dele, quando ela diz tudo o que a linha de dono precisa. */
export interface CitedObject extends StoredObjectKey { origin?: { provider: string; messageId: string; contactWaId: string; mimeType: string; filename: string; receivedAt: Date } }
export interface OrphanReport { objects: number; orphans: StoredObjectKey[]; cited: CitedObject[]; unknown: number }

const COMPANY_KEY = /^tenants\/([a-zA-Z0-9_-]+)\/companies\/([a-zA-Z0-9_-]+)\/([a-z0-9-]+)\//u;
const OTHER_KEY = /^(service-orders|fiscal|fiscal-exports)\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\//u;

export function readKey(key: string): StoredObjectKey | null {
  const own = COMPANY_KEY.exec(key);
  if (own) return { key, tenantId: own[1]!, companyId: own[2]!, kind: own[3]! };
  const other = OTHER_KEY.exec(key);
  return other ? { key, tenantId: other[2]!, companyId: other[3]!, kind: other[1]! } : null;
}

/** Toda coluna que guarda o endereço de um arquivo ($1 e $2: empresa; $3: os endereços). Tabela nova com arquivo entra aqui. */
export const OWNER_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['tenant_assets', 'object_key'], ['tenant_documents', 'object_key'], ['document_upload_sessions', 'object_key'], ['fin_document_attachments', 'storage_key'],
  ['report_exports', 'storage_key'], ['service_order_attachments', 'object_key'], ['fiscal_document_files', 'object_key'], ['fiscal_batch_exports', 'object_key'],
];
const OWNED = OWNER_COLUMNS.map(([table, column]) => `SELECT ${column} AS key FROM public.${table} WHERE tenant_id::text = $1 AND company_id::text = $2 AND ${column} = ANY ($3::text[])`).join(' UNION ');
const STAGING = '.pending-upload';
const rowKey = (key: string): string => (key.endsWith(STAGING) ? key.slice(0, -STAGING.length) : key);

/** O começo do nome do arquivo antigo é a mensagem, com o que não é letra ou número trocado por "_". O nome também pode ter "-": vale cada corte. */
function messageMarks({ kind, key }: StoredObjectKey): string[] {
  const name = kind === 'sofia-media' ? key.slice(key.lastIndexOf('/') + 1) : '';
  return [...name.matchAll(/-/gu)].map(({ index }) => name.slice(0, index)).filter(Boolean);
}
const MARK = (id: string): string => `pg_catalog.left(pg_catalog.regexp_replace(${id}, '[^a-zA-Z0-9_-]', '_', 'g'), 64)`;
const ADDRESSES = (text: string): string => `pg_catalog.regexp_matches(${text}, 'tenants/[a-zA-Z0-9._/-]+', 'g')`;
/** ($1, $2: empresa; $3: marcas das mensagens; $4: endereços.) O que a conversa ou outro registro que não foi excluído cita. */
const CITED = `
  SELECT ${MARK("message ->> 'id'")} AS mark, NULL AS key, record.data ->> 'provider' AS provider, message ->> 'id' AS message_id, message ->> 'at' AS at,
         record.data ->> 'contactWaId' AS contact, message -> 'media' ->> 'mimeType' AS mime, message -> 'media' ->> 'filename' AS filename
    FROM public.workspace_records AS record
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(record.data -> 'messages') = 'array' THEN record.data -> 'messages' ELSE '[]'::jsonb END) AS message
   WHERE record.tenant_id = $1 AND record.company_id = $2 AND record.deleted_at IS NULL AND ${MARK("message ->> 'id'")} = ANY ($3::text[])
  UNION ALL SELECT ${MARK('provider_message_id')}, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM public.inbox_messages
   WHERE tenant_id = $1 AND company_id = $2 AND ${MARK('provider_message_id')} = ANY ($3::text[])
  UNION ALL SELECT NULL, address[1], NULL, NULL, NULL, NULL, NULL, NULL FROM public.workspace_records AS record CROSS JOIN LATERAL ${ADDRESSES('record.data::text')} AS address
   WHERE record.tenant_id = $1 AND record.company_id = $2 AND record.deleted_at IS NULL AND address[1] = ANY ($4::text[])
  UNION ALL SELECT NULL, address[1], NULL, NULL, NULL, NULL, NULL, NULL FROM public.inbox_messages AS message CROSS JOIN LATERAL ${ADDRESSES('message.body')} AS address
   WHERE message.tenant_id = $1 AND message.company_id = $2 AND address[1] = ANY ($4::text[])`;
type Citation = { mark: string | null; key: string | null; provider: string | null; message_id: string | null; at: string | null; contact: string | null; mime: string | null; filename: string | null };

/** Destes, já sem dono, os que uma conversa cita. Dentro da transação da empresa. */
async function citedAmong(admin: Client, group: readonly StoredObjectKey[]): Promise<Map<string, CitedObject>> {
  const { tenantId, companyId } = group[0]!;
  const marks = new Map(group.map((object) => [object.key, messageMarks(object)]));
  const { rows } = await admin.query<Citation>(CITED, [tenantId, companyId, [...new Set([...marks.values()].flat())], group.map(({ key }) => rowKey(key))]);
  const found = new Map<string, CitedObject>();
  for (const object of group) {
    const own = rows.filter((row) => row.key === rowKey(object.key) || (row.mark !== null && marks.get(object.key)!.includes(row.mark)));
    if (own.length === 0) continue;
    // Uma mensagem só, com arquivo, e de um número que não mudou de dono: a linha de dono pode nascer dela.
    const messages = own.filter((row) => row.message_id !== null);
    const [first] = messages;
    const sure = first?.mime && first.provider && first.message_id && first.contact && !isArchivedAddress(first.contact) && !object.key.endsWith(STAGING)
      && messages.every((row) => row.message_id === first.message_id && row.provider === first.provider && row.contact === first.contact);
    const at = new Date(first?.at ?? '');
    found.set(object.key, { ...object, ...(sure ? { origin: { provider: first.provider!, messageId: first.message_id!, contactWaId: first.contact!, mimeType: first.mime!,
      filename: first.filename ?? object.key.slice(object.key.lastIndexOf('/') + 1), receivedAt: at.getTime() <= Date.now() ? at : new Date() } } : {}) });
  }
  return found;
}

async function inCompany<T>(admin: Client, scope: Pick<StoredObjectKey, 'tenantId' | 'companyId'>, work: () => Promise<T>): Promise<T> {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    return await work();
  } finally {
    await admin.query('ROLLBACK');
  }
}

/** Destes, os que nenhuma linha da empresa conhece, separados dos que uma conversa ainda cita. */
export async function withoutOwner(admin: Client, objects: readonly StoredObjectKey[]): Promise<{ orphans: StoredObjectKey[]; cited: CitedObject[] }> {
  const groups = new Map<string, StoredObjectKey[]>();
  for (const object of objects) groups.set(`${object.tenantId}/${object.companyId}`, [...(groups.get(`${object.tenantId}/${object.companyId}`) ?? []), object]);
  const [orphans, cited]: [StoredObjectKey[], CitedObject[]] = [[], []];
  for (const group of groups.values()) {
    const loose = await inCompany(admin, group[0]!, () => looseAmong(admin, group));
    orphans.push(...loose.orphans);
    cited.push(...loose.cited);
  }
  return { orphans, cited };
}

async function looseAmong(admin: Client, group: readonly StoredObjectKey[]): Promise<{ orphans: StoredObjectKey[]; cited: CitedObject[] }> {
  const { tenantId, companyId } = group[0]!;
  const owned = new Set((await admin.query<{ key: string }>(OWNED, [tenantId, companyId, group.map(({ key }) => rowKey(key))])).rows.map((row) => row.key));
  const loose = group.filter(({ key }) => !owned.has(rowKey(key)));
  if (loose.length === 0) return { orphans: [], cited: [] };
  const cited = await citedAmong(admin, loose);
  return { orphans: loose.filter(({ key }) => !cited.has(key)), cited: [...cited.values()] };
}

const PAGE = 1000;
/** Percorre o armazenamento inteiro, por partes, e devolve o que não tem dono. Só lê. */
export async function findOrphans(admin: Client, storage: Pick<StorageService, 'listObjects'>): Promise<OrphanReport> {
  const report: OrphanReport = { objects: 0, orphans: [], cited: [], unknown: 0 };
  let startAfter: string | undefined;
  for (;;) {
    const keys = await storage.listObjects({ limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) });
    if (keys.length === 0) return report;
    const known = keys.map(readKey).filter((object) => object !== null);
    report.objects += keys.length;
    report.unknown += keys.length - known.length;
    const { orphans, cited } = await withoutOwner(admin, known);
    report.orphans.push(...orphans);
    report.cited.push(...cited);
    startAfter = keys.at(-1)!;
  }
}

export interface OrphanRemoval { removed: number; ownedNow: number; inConversation: number; held: number; failed: number }
/**
 * Apaga os da lista que continuam sem dono e fora de conversa, um a um: a conferência e o pedido ao armazenamento ficam na mesma transação, com a
 * trava dos processos. Com processo aberto na empresa nada dela sai: não dá para saber de quem é cada arquivo.
 */
export async function removeOrphans(admin: Client, storage: Pick<StorageService, 'deleteObject'>, listed: readonly StoredObjectKey[]): Promise<OrphanRemoval> {
  const result: OrphanRemoval = { removed: 0, ownedNow: 0, inConversation: 0, held: 0, failed: 0 };
  for (const object of listed) {
    result[await inCompany(admin, object, async (): Promise<keyof OrphanRemoval> => {
      // A mesma trava de `lockLegalHolds`: processo registrado agora espera, e o já registrado aparece.
      await admin.query('SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))', [`dz23:legal_holds:${object.tenantId}:${object.companyId}`]);
      const { orphans, cited } = await looseAmong(admin, [object]);
      if (cited.length > 0) return 'inConversation';
      if (orphans.length === 0) return 'ownedNow';
      if (((await admin.query('SELECT 1 FROM public.privacy_legal_holds WHERE tenant_id = $1 AND company_id = $2 AND released_at IS NULL LIMIT 1', [object.tenantId, object.companyId])).rowCount ?? 0) > 0) return 'held';
      // Falhou: continua na lista, e repetir o comando tenta de novo.
      return storage.deleteObject(object.key).then(() => 'removed' as const, () => 'failed' as const);
    })] += 1;
  }
  return result;
}
