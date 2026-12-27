import type { Client } from 'pg';
import type { StorageService } from '../storage.service.js';

/*
 * SEG-13: arquivos do armazenamento que nenhuma linha do banco conhece. Só o que é gravado ANTES da linha dele pode ficar assim, numa queda no
 * meio: o arquivo que a Sofia recebia até a migração 20261229000700, o anexo de título e a exportação de relatório feita na hora. Os outros
 * nascem com a linha (anexo, documento, exportação em segundo plano, pacote fiscal) ou têm rotina própria (foto da ordem de serviço); XML e PDF
 * fiscais são regravados na mesma chave e nunca saem por aqui. O que não é destes três aparece na lista e fica onde está.
 */
export const REMOVABLE_KINDS = ['sofia-media', 'finance', 'reports'] as const;

export interface StoredObjectKey { key: string; tenantId: string; companyId: string; kind: string }
export interface OrphanReport { objects: number; orphans: StoredObjectKey[]; unknown: number }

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

async function inCompany<T>(admin: Client, scope: Pick<StoredObjectKey, 'tenantId' | 'companyId'>, work: () => Promise<T>): Promise<T> {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    return await work();
  } finally {
    await admin.query('ROLLBACK');
  }
}

/** Destes, os que nenhuma linha da empresa conhece. */
export async function withoutOwner(admin: Client, objects: readonly StoredObjectKey[]): Promise<StoredObjectKey[]> {
  const groups = new Map<string, StoredObjectKey[]>();
  for (const object of objects) groups.set(`${object.tenantId}/${object.companyId}`, [...(groups.get(`${object.tenantId}/${object.companyId}`) ?? []), object]);
  const orphans: StoredObjectKey[] = [];
  for (const group of groups.values()) {
    const { tenantId, companyId } = group[0]!;
    const owned = new Set(await inCompany(admin, group[0]!, async () => (await admin.query<{ key: string }>(OWNED, [tenantId, companyId, group.map(({ key }) => rowKey(key))])).rows.map((row) => row.key)));
    orphans.push(...group.filter(({ key }) => !owned.has(rowKey(key))));
  }
  return orphans;
}

const PAGE = 1000;
/** Percorre o armazenamento inteiro, por partes, e devolve o que não tem dono. Só lê. */
export async function findOrphans(admin: Client, storage: Pick<StorageService, 'listObjects'>): Promise<OrphanReport> {
  const report: OrphanReport = { objects: 0, orphans: [], unknown: 0 };
  let startAfter: string | undefined;
  for (;;) {
    const keys = await storage.listObjects({ limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) });
    if (keys.length === 0) return report;
    const known = keys.map(readKey).filter((object) => object !== null);
    report.objects += keys.length;
    report.unknown += keys.length - known.length;
    report.orphans.push(...await withoutOwner(admin, known));
    startAfter = keys.at(-1)!;
  }
}

/** Apaga os da lista que continuam sem dono. Com processo aberto na empresa nada dela sai: não dá para saber de quem é cada arquivo. */
export async function removeOrphans(admin: Client, storage: Pick<StorageService, 'deleteObject'>, listed: readonly StoredObjectKey[]): Promise<{ removed: number; ownedNow: number; held: number; failed: number }> {
  const orphans = await withoutOwner(admin, listed);
  const result = { removed: 0, ownedNow: listed.length - orphans.length, held: 0, failed: 0 };
  for (const orphan of orphans) {
    const held = await inCompany(admin, orphan, async () => ((await admin.query('SELECT 1 FROM public.privacy_legal_holds WHERE tenant_id = $1 AND company_id = $2 AND released_at IS NULL LIMIT 1', [orphan.tenantId, orphan.companyId])).rowCount ?? 0) > 0);
    if (held) { result.held += 1; continue; }
    try {
      await storage.deleteObject(orphan.key);
      result.removed += 1;
    } catch {
      // Continua na lista: repetir o comando tenta de novo.
      result.failed += 1;
    }
  }
  return result;
}
