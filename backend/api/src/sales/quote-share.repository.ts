import { sql } from 'drizzle-orm';

import { QUOTE_SHARE_MAX_DAYS } from './quote-share.service.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  NewQuoteEmailSend,
  NewQuoteShareLink,
  PublicQuoteSeller,
  QuoteDecision,
  QuoteEmailSendRecord,
  QuoteLinkDecisionInput,
  QuoteSellerLookup,
  QuoteShareLink,
  QuoteShareLinksRepository,
} from './quote-share.service.js';
import type { SalesScope } from './sales.types.js';

/**
 * F2-C9: links do orçamento e envios por e-mail no Postgres (migração 20261202001900_f2_link_de_orcamento).
 * SQL explícito; tudo pelo RLS da empresa (`withTenantScope` ou a transação das vendas), menos
 * `resolveScope`, que chama `dz23_private.quote_share_link_scope` (SECURITY DEFINER) para descobrir a
 * empresa do link ATIVO pelo hash — a página pública não tem sessão. Nunca recebe nem grava o token.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[a-f0-9]{64}$/u;

type LinkRow = {
  id: string;
  document_id: string;
  token_hash: string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  viewed_at: Date | string | null;
  decided_at: Date | string | null;
  decision: QuoteDecision | null;
  decision_name: string | null;
  decision_comment: string | null;
  decision_ip_hash: string | null;
  created_by: string;
  created_at: Date | string;
};

type SendRow = {
  id: string;
  document_id: string;
  link_id: string;
  recipient_hash: string;
  recipient_masked: string;
  provider: string;
  provider_message_id: string;
  idempotency_key: string | null;
  created_by: string;
  created_at: Date | string;
};

const LINK_COLUMNS = sql.raw(`id::text AS id, document_id::text AS document_id, token_hash, expires_at, revoked_at, viewed_at, decided_at,
  decision, decision_name, decision_comment, decision_ip_hash, created_by, created_at`);
const SEND_COLUMNS = sql.raw(`id::text AS id, document_id::text AS document_id, link_id::text AS link_id, recipient_hash, recipient_masked,
  provider, provider_message_id, idempotency_key, created_by, created_at`);

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toLink(row: LinkRow): QuoteShareLink {
  return {
    id: row.id,
    documentId: row.document_id,
    tokenHash: row.token_hash,
    expiresAt: iso(row.expires_at),
    ...(row.revoked_at ? { revokedAt: iso(row.revoked_at) } : {}),
    ...(row.viewed_at ? { viewedAt: iso(row.viewed_at) } : {}),
    ...(row.decided_at ? { decidedAt: iso(row.decided_at) } : {}),
    ...(row.decision ? { decision: row.decision } : {}),
    ...(row.decision_name ? { decisionName: row.decision_name } : {}),
    ...(row.decision_comment ? { decisionComment: row.decision_comment } : {}),
    ...(row.decision_ip_hash ? { decisionIpHash: row.decision_ip_hash } : {}),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}

function toSend(row: SendRow): QuoteEmailSendRecord {
  return {
    id: row.id,
    documentId: row.document_id,
    linkId: row.link_id,
    recipientHash: row.recipient_hash,
    recipientMasked: row.recipient_masked,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}

export class DrizzleQuoteShareLinks implements QuoteShareLinksRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async resolveScope(tokenHash: string): Promise<SalesScope | null> {
    if (!HASH.test(tokenHash)) return null;
    const result = await this.database.withRlsContext({}, (tx) => tx.execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.quote_share_link_scope(${tokenHash})
    `));
    const row = result.rows[0] as { tenant_id: string; company_id: string } | undefined;
    return row ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
  }

  async findByTokenHash(scope: SalesScope, tokenHash: string, tx?: DatabaseTransaction, lock = false): Promise<QuoteShareLink | null> {
    if (!HASH.test(tokenHash)) return null;
    return this.read(scope, tx, async (t) => {
      const result = await t.execute(sql`
        SELECT ${LINK_COLUMNS} FROM public.quote_share_links
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
           AND token_hash = ${tokenHash} AND deleted_at IS NULL
         LIMIT 1 ${lock ? sql`FOR UPDATE` : sql``}
      `);
      const row = result.rows[0] as LinkRow | undefined;
      return row ? toLink(row) : null;
    });
  }

  async revokeActive(tx: DatabaseTransaction, scope: SalesScope, documentId: string, actorId: string): Promise<number> {
    if (!UUID.test(documentId)) return 0;
    const result = await tx.execute(sql`
      UPDATE public.quote_share_links
         SET revoked_at = pg_catalog.now(), updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         AND document_id = ${documentId}::uuid AND revoked_at IS NULL AND deleted_at IS NULL
      RETURNING id
    `);
    return result.rows.length;
  }

  async insert(tx: DatabaseTransaction, scope: SalesScope, input: NewQuoteShareLink): Promise<QuoteShareLink> {
    // A validade nunca passa de 60 dias contados pelo relógio do banco (a mesma conta da restrição).
    const result = await tx.execute(sql`
      INSERT INTO public.quote_share_links (id, tenant_id, company_id, document_id, token_hash, expires_at, created_by, updated_by)
      VALUES (${input.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.documentId}::uuid, ${input.tokenHash},
              LEAST(${input.expiresAt.toISOString()}::timestamptz, pg_catalog.now() + ${`${QUOTE_SHARE_MAX_DAYS} days`}::interval),
              ${input.actorId}, ${input.actorId})
      RETURNING ${LINK_COLUMNS}
    `);
    return toLink(result.rows[0] as LinkRow);
  }

  async markViewed(tx: DatabaseTransaction, scope: SalesScope, id: string): Promise<void> {
    await tx.execute(sql`
      UPDATE public.quote_share_links SET viewed_at = pg_catalog.now()
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND viewed_at IS NULL
    `);
  }

  async decide(tx: DatabaseTransaction, scope: SalesScope, id: string, input: QuoteLinkDecisionInput): Promise<QuoteShareLink | null> {
    const result = await tx.execute(sql`
      UPDATE public.quote_share_links
         SET decided_at = pg_catalog.now(), decision = ${input.decision}, decision_name = ${input.name},
             decision_comment = ${input.comment ?? null}, decision_ip_hash = ${input.ipHash ?? null}, updated_by = 'system'
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
         AND decided_at IS NULL AND revoked_at IS NULL AND deleted_at IS NULL
      RETURNING ${LINK_COLUMNS}
    `);
    const row = result.rows[0] as LinkRow | undefined;
    return row ? toLink(row) : null;
  }

  async lockEmailQuota(tx: DatabaseTransaction, scope: SalesScope): Promise<void> {
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`quote_share_email_sends:${scope.tenantId}:${scope.companyId}`}, 0))`);
  }

  async countEmailsSince(tx: DatabaseTransaction, scope: SalesScope, since: Date): Promise<{ count: number; oldest?: Date }> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.count(*)::int AS count, pg_catalog.min(created_at) AS oldest
        FROM public.quote_share_email_sends
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND created_at > ${since.toISOString()}::timestamptz
    `);
    const row = result.rows[0] as { count: number | string; oldest: Date | string | null } | undefined;
    const count = Number(row?.count ?? 0);
    return row?.oldest ? { count, oldest: new Date(row.oldest) } : { count };
  }

  async findEmailSend(scope: SalesScope, id: string, tx?: DatabaseTransaction): Promise<QuoteEmailSendRecord | null> {
    if (!UUID.test(id)) return null;
    return this.read(scope, tx, async (t) => {
      const result = await t.execute(sql`
        SELECT ${SEND_COLUMNS} FROM public.quote_share_email_sends
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
      `);
      const row = result.rows[0] as SendRow | undefined;
      return row ? toSend(row) : null;
    });
  }

  async recordEmailSend(tx: DatabaseTransaction, scope: SalesScope, input: NewQuoteEmailSend): Promise<QuoteEmailSendRecord> {
    const result = await tx.execute(sql`
      INSERT INTO public.quote_share_email_sends (id, tenant_id, company_id, document_id, link_id, recipient_hash, recipient_masked,
        provider, provider_message_id, idempotency_key, created_by, updated_by)
      VALUES (${input.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.documentId}::uuid, ${input.linkId}::uuid,
        ${input.recipientHash}, ${input.recipientMasked}, ${input.provider}, ${input.providerMessageId}, ${input.idempotencyKey ?? null},
        ${input.createdBy}, ${input.createdBy})
      RETURNING ${SEND_COLUMNS}
    `);
    return toSend(result.rows[0] as SendRow);
  }

  private read<T>(scope: SalesScope, tx: DatabaseTransaction | undefined, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }
}

type CompanyRow = { legal_name: string | null; trade_name: string | null; cnpj: string | null; email: string | null; phone: string | null; city: string | null; state: string | null };

/** Cabeçalho público do orçamento a partir das configurações da empresa (nome fantasia, senão razão social). */
export function postgresQuoteSeller(database: DatabaseService): QuoteSellerLookup {
  return {
    seller: (scope) => database.withTenantScope(scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT legal_name, trade_name, cnpj, email, phone, city, state FROM public.company_settings
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         LIMIT 1
      `);
      const row = result.rows[0] as CompanyRow | undefined;
      const seller: PublicQuoteSeller = { name: row?.trade_name?.trim() || row?.legal_name?.trim() || 'Empresa' };
      if (row?.cnpj) seller.document = row.cnpj;
      if (row?.email) seller.email = row.email;
      if (row?.phone) seller.phone = row.phone;
      if (row?.city) seller.city = row.city;
      if (row?.state) seller.state = row.state;
      return seller;
    }),
  };
}
