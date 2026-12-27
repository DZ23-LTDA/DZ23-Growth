import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { ObjectKeyBuilder } from '../../../../storage/index.js';

import type { DatabaseService, DatabaseTransaction } from '../../../../database/index.js';
import type { SofiaMediaOrigin, SofiaFetchedMedia } from './sofia-multimodal.types.js';

const ACTOR = 'sistema:sofia';
/** Prazo proposto do arquivo recebido (a validar, docs/security/politica-de-retencao.md). */
export const SOFIA_MEDIA_KEEP_DAYS = 365;

export interface SofiaMediaRegistry {
  /** Abre (ou acha) a linha do arquivo desta mensagem, antes de ele ser gravado. `ready`: já está guardado. */
  open(origin: SofiaMediaOrigin, media: SofiaFetchedMedia): Promise<{ id: string; objectKey: string; ready: boolean }>;
  /** O arquivo foi gravado. `false`: a linha foi apagada nesse meio-tempo, e o arquivo não pode ficar. */
  ready(origin: SofiaMediaOrigin, id: string): Promise<boolean>;
}

/**
 * SEG-13: o arquivo que o cliente manda à Sofia só é gravado depois de ter linha no banco, com a mensagem e o contato dele. Queda no meio deixa
 * uma linha sem arquivo, que o apagamento também encontra; nunca um arquivo sem linha.
 */
export class DrizzleSofiaMediaRegistry implements SofiaMediaRegistry {
  private readonly keys = new ObjectKeyBuilder();

  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>, private readonly now: () => Date = () => new Date()) {}

  async open(origin: SofiaMediaOrigin, media: SofiaFetchedMedia): Promise<{ id: string; objectKey: string; ready: boolean }> {
    const { tenantId, companyId, provider, messageId } = origin;
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => {
      // A mesma mensagem entregue duas vezes ao mesmo tempo: a segunda espera e usa a linha da primeira.
      await lockMessage(tx, origin);
      const known = (await tx.execute(sql`SELECT a.id::text AS id, a.object_key, a.status FROM public.sofia_media_files AS m
          JOIN public.tenant_assets AS a ON a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.id
         WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.provider = ${provider} AND m.message_id = ${messageId}`)).rows[0] as { id: string; object_key: string; status: string } | undefined;
      if (known) return { id: known.id, objectKey: known.object_key, ready: known.status === 'ready' };

      const id = randomUUID();
      const now = this.now();
      const objectKey = this.keys.build({ tenantId, companyId, module: 'sofia-media', filename: media.filename, uuid: id, date: now });
      await insertFile(tx, origin, { id, objectKey, filename: media.filename, mimeType: media.mimeType, bytes: media.bytes, status: 'pending', receivedAt: now });
      return { id, objectKey, ready: false };
    });
  }

  /**
   * Dá dono a um arquivo que já estava guardado, de quando a Sofia ainda não anotava, e que uma conversa cita. `false`: a mensagem já tem
   * arquivo com dono. Quem chama confere que ninguém é dono deste endereço.
   */
  async adopt(origin: SofiaMediaOrigin, file: Pick<SofiaFetchedMedia, 'bytes' | 'mimeType' | 'filename'> & { objectKey: string; receivedAt: Date }): Promise<boolean> {
    const { tenantId, companyId, provider, messageId } = origin;
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => {
      await lockMessage(tx, origin);
      const known = (await tx.execute(sql`SELECT 1 FROM public.sofia_media_files WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND provider = ${provider} AND message_id = ${messageId}
        UNION ALL SELECT 1 FROM public.tenant_assets WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND object_key = ${file.objectKey}`)).rows.length > 0;
      if (known) return false;
      await insertFile(tx, origin, { ...file, id: randomUUID(), status: 'ready' });
      return true;
    });
  }

  async ready({ tenantId, companyId }: SofiaMediaOrigin, id: string): Promise<boolean> {
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => (await tx.execute(sql`UPDATE public.tenant_assets SET status = 'ready', completed_at = pg_catalog.now()
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND id = ${id}::uuid AND status IN ('pending', 'ready') RETURNING id`)).rows.length > 0);
  }
}

async function lockMessage(tx: DatabaseTransaction, { tenantId, companyId, provider, messageId }: SofiaMediaOrigin): Promise<void> {
  await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:sofia_media:${tenantId}:${companyId}:${provider}:${messageId}`}, 0))`);
}

async function insertFile(tx: DatabaseTransaction, { tenantId, companyId, provider, messageId, contactWaId }: SofiaMediaOrigin,
  file: { id: string; objectKey: string; filename: string; mimeType: string; bytes: Uint8Array; status: 'pending' | 'ready'; receivedAt: Date }): Promise<void> {
  const received = file.receivedAt.toISOString();
  await tx.execute(sql`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
    VALUES (${file.id}, ${tenantId}, ${companyId}, 'attachment', ${file.objectKey}, ${file.filename}, ${file.mimeType}, ${file.bytes.byteLength}, ${createHash('sha256').update(file.bytes).digest('hex')}, ${file.status}, ${ACTOR}, ${received},
      ${file.status === 'ready' ? received : null})`);
  await tx.execute(sql`INSERT INTO public.tenant_asset_audit_events (id, tenant_id, company_id, asset_id, actor_id, action, request_id, occurred_at)
    VALUES (${randomUUID()}, ${tenantId}, ${companyId}, ${file.id}, ${ACTOR}, ${file.status === 'ready' ? 'asset.completed' : 'asset.upload_requested'}, 'sofia-media', pg_catalog.now())`);
  await tx.execute(sql`INSERT INTO public.sofia_media_files (id, tenant_id, company_id, provider, message_id, contact_wa_id, created_at, keep_until)
    VALUES (${file.id}, ${tenantId}, ${companyId}, ${provider}, ${messageId}, ${contactWaId}, ${received}, ${new Date(file.receivedAt.getTime() + SOFIA_MEDIA_KEEP_DAYS * 86_400_000).toISOString()})`);
}
