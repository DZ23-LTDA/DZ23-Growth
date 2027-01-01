import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { ObjectKeyBuilder } from '../../../../storage/index.js';

import type { DatabaseService } from '../../../../database/index.js';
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
    const { tenantId, companyId, provider, messageId, contactWaId } = origin;
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => {
      // A mesma mensagem entregue duas vezes ao mesmo tempo: a segunda espera e usa a linha da primeira.
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:sofia_media:${tenantId}:${companyId}:${provider}:${messageId}`}, 0))`);
      const known = (await tx.execute(sql`SELECT a.id::text AS id, a.object_key, a.status FROM public.sofia_media_files AS m
          JOIN public.tenant_assets AS a ON a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.id
         WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.provider = ${provider} AND m.message_id = ${messageId}`)).rows[0] as { id: string; object_key: string; status: string } | undefined;
      if (known) return { id: known.id, objectKey: known.object_key, ready: known.status === 'ready' };

      const id = randomUUID();
      const now = this.now();
      const objectKey = this.keys.build({ tenantId, companyId, module: 'sofia-media', filename: media.filename, uuid: id, date: now });
      await tx.execute(sql`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
        VALUES (${id}, ${tenantId}, ${companyId}, 'attachment', ${objectKey}, ${media.filename}, ${media.mimeType}, ${media.bytes.byteLength}, ${createHash('sha256').update(media.bytes).digest('hex')}, 'pending', ${ACTOR}, ${now.toISOString()})`);
      await tx.execute(sql`INSERT INTO public.tenant_asset_audit_events (id, tenant_id, company_id, asset_id, actor_id, action, request_id, occurred_at)
        VALUES (${randomUUID()}, ${tenantId}, ${companyId}, ${id}, ${ACTOR}, 'asset.upload_requested', 'sofia-media', ${now.toISOString()})`);
      await tx.execute(sql`INSERT INTO public.sofia_media_files (id, tenant_id, company_id, provider, message_id, contact_wa_id, created_at, keep_until)
        VALUES (${id}, ${tenantId}, ${companyId}, ${provider}, ${messageId}, ${contactWaId}, ${now.toISOString()}, ${new Date(now.getTime() + SOFIA_MEDIA_KEEP_DAYS * 86_400_000).toISOString()})`);
      return { id, objectKey, ready: false };
    });
  }

  async ready({ tenantId, companyId }: SofiaMediaOrigin, id: string): Promise<boolean> {
    return this.database.withTenantScope({ tenantId, companyId }, async (tx) => (await tx.execute(sql`UPDATE public.tenant_assets SET status = 'ready', completed_at = pg_catalog.now()
      WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND id = ${id}::uuid AND status IN ('pending', 'ready') RETURNING id`)).rows.length > 0);
  }
}
