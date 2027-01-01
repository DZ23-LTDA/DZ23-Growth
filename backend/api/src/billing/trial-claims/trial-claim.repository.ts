import { timingSafeEqual } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

export const TRIAL_CODE_ATTEMPTS = 5;
export const TRIAL_CODES_PER_HOUR = 5;

export type TrialClaimStatus = 'pending' | 'reserved' | 'granted' | 'released';
/** Testes começados do mesmo domínio próprio e da mesma origem, cada um na sua janela. O 4º e o 11º são recusados. */
export const TRIALS_PER_DOMAIN = { max: 3, windowMs: 30 * 24 * 3_600_000 } as const;
export const TRIALS_PER_ORIGIN = { max: 10, windowMs: 24 * 3_600_000 } as const;
export type TrialReservation = 'reserved' | 'invalid' | 'used' | 'limited';
export type NewTrialClaim = { id: string; emailHmac: string; documentHmac: string; codeHash: string; now: Date; expiresAt: Date };
export type TrialCodeInput = { id: string; emailHmac: string; documentHmac: string; codeHash: string; now: Date };
export type TrialReserveInput = TrialCodeInput & {
  reservedUntil: Date;
  /** Ausente = não conta (provedor comum de e-mail, domínio liberado, endereço interno). */
  domainHmac?: string; originHmac?: string;
};

/** Quem já usou o teste grátis. Só HMAC; ver trial-identity.ts. Cada operação é atômica. */
export interface TrialClaimRepository {
  /** False = muitos códigos pedidos na última hora para este e-mail. */
  start(claim: NewTrialClaim): Promise<boolean>;
  /** Só confere o código; o errado gasta uma tentativa. Nada mais muda. */
  confirm(input: TrialCodeInput): Promise<boolean>;
  /** Sessões de checkout das reservas em vigor deste e-mail: reservar de novo tira a reserva delas. */
  heldCheckouts(emailHmac: string): Promise<string[]>;
  /** Confere o código (gasta uma tentativa) e reserva o teste para esta pessoa e este documento, uma vez só. */
  reserve(input: TrialReserveInput): Promise<TrialReservation>;
  /** false = a reserva não vale mais: nada foi ligado, e concluir esta sessão não daria conta. */
  bindCheckout(input: { id: string; checkoutSessionId: string }): Promise<boolean>;
  release(id: string): Promise<void>;
  /** A sessão de checkout desta reserva terminou: o teste foi usado, para sempre. false = a reserva não vale mais. */
  grant(input: { id: string; checkoutSessionId: string; now: Date }): Promise<boolean>;
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class DrizzleTrialClaimRepository implements TrialClaimRepository {
  constructor(private readonly database: DatabaseService) {}

  async start(claim: NewTrialClaim): Promise<boolean> {
    return this.database.withRlsContext({ keys: { 'dz23.trial_claim_id': claim.id, 'dz23.trial_email_hmac': claim.emailHmac } }, async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`teste:${claim.emailHmac}`}, 0))`);
      // Pedido de código que não virou teste não precisa ficar guardado.
      await tx.execute(sql`
        DELETE FROM public.billing_trial_claims
        WHERE email_hmac = ${claim.emailHmac} AND status IN ('pending', 'released')
          AND created_at < ${claim.now.toISOString()}::timestamptz - interval '1 day'
      `);
      const recent = await tx.execute(sql`
        SELECT count(*)::int AS total FROM public.billing_trial_claims
        WHERE email_hmac = ${claim.emailHmac} AND created_at > ${claim.now.toISOString()}::timestamptz - interval '1 hour'
      `);
      if (Number((recent.rows[0] as { total: number }).total) >= TRIAL_CODES_PER_HOUR) return false;
      await tx.execute(sql`
        INSERT INTO public.billing_trial_claims (id, email_hmac, document_hmac, code_hash, status, created_at, expires_at)
        VALUES (${claim.id}::uuid, ${claim.emailHmac}, ${claim.documentHmac}, ${claim.codeHash}, 'pending',
          ${claim.now.toISOString()}::timestamptz, ${claim.expiresAt.toISOString()}::timestamptz)
      `);
      return true;
    });
  }

  async confirm(input: TrialCodeInput): Promise<boolean> {
    const tried = await this.byId(input.id, sql`
      UPDATE public.billing_trial_claims SET attempts = attempts + CASE WHEN code_hash = ${input.codeHash} THEN 0 ELSE 1 END
      WHERE id = ${input.id}::uuid AND status = 'pending' AND expires_at > ${input.now.toISOString()}::timestamptz
        AND attempts < ${TRIAL_CODE_ATTEMPTS} AND email_hmac = ${input.emailHmac} AND document_hmac = ${input.documentHmac}
      RETURNING code_hash
    `);
    const row = tried.rows[0] as { code_hash: string } | undefined;
    return row !== undefined && sameHash(row.code_hash, input.codeHash);
  }

  async heldCheckouts(emailHmac: string): Promise<string[]> {
    const held = await this.database.withRlsContext({ keys: { 'dz23.trial_email_hmac': emailHmac } }, (tx) => tx.execute(sql`
      SELECT checkout_session_id FROM public.billing_trial_claims
      WHERE email_hmac = ${emailHmac} AND status = 'reserved' AND checkout_session_id IS NOT NULL
    `));
    return (held.rows as Array<{ checkout_session_id: string }>).map((row) => row.checkout_session_id);
  }

  async reserve(input: TrialReserveInput): Promise<TrialReservation> {
    const keys = {
      'dz23.trial_claim_id': input.id, 'dz23.trial_email_hmac': input.emailHmac, 'dz23.trial_document_hmac': input.documentHmac,
      ...(input.domainHmac ? { 'dz23.trial_domain_hmac': input.domainHmac } : {}), ...(input.originHmac ? { 'dz23.trial_origin_hmac': input.originHmac } : {}),
    };
    return this.database.withRlsContext({ keys }, async (tx) => {
      // Ordem fixa das travas: dois pedidos com e-mail e documento cruzados não travam um ao outro.
      for (const key of [input.emailHmac, input.documentHmac, input.domainHmac, input.originHmac].filter((item) => item !== undefined).sort()) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`teste:${key}`}, 0))`);
      }
      const now = input.now.toISOString();
      const tried = await tx.execute(sql`
        UPDATE public.billing_trial_claims SET attempts = attempts + 1
        WHERE id = ${input.id}::uuid AND status = 'pending' AND expires_at > ${now}::timestamptz
          AND attempts < ${TRIAL_CODE_ATTEMPTS} AND email_hmac = ${input.emailHmac} AND document_hmac = ${input.documentHmac}
        RETURNING code_hash
      `);
      const row = tried.rows[0] as { code_hash: string } | undefined;
      if (!row || !sameHash(row.code_hash, input.codeHash)) return 'invalid';
      const used = await tx.execute(sql`
        SELECT 1 FROM public.billing_trial_claims
        WHERE (email_hmac = ${input.emailHmac} OR document_hmac = ${input.documentHmac})
          AND (status = 'granted' OR status = 'reserved' AND expires_at > ${now}::timestamptz AND email_hmac <> ${input.emailHmac})
        LIMIT 1
      `);
      if (used.rows.length > 0) return 'used';
      for (const [column, hmac, limit] of [['domain_hmac', input.domainHmac, TRIALS_PER_DOMAIN], ['origin_hmac', input.originHmac, TRIALS_PER_ORIGIN]] as const) {
        if (!hmac) continue;
        const counted = await tx.execute(sql`
          SELECT count(*)::int AS total FROM public.billing_trial_claims
          WHERE ${sql.identifier(column)} = ${hmac} AND created_at > ${new Date(input.now.getTime() - limit.windowMs).toISOString()}::timestamptz
            AND (status = 'granted' OR status = 'reserved' AND expires_at > ${now}::timestamptz)
            AND email_hmac <> ${input.emailHmac} AND document_hmac <> ${input.documentHmac}
        `);
        if (Number((counted.rows[0] as { total: number }).total) >= limit.max) return 'limited';
      }
      // A própria pessoa recomeçou (ou a reserva venceu): a anterior deixa de valer, e o checkout dela não dá mais teste.
      await tx.execute(sql`
        UPDATE public.billing_trial_claims SET status = 'released'
        WHERE status = 'reserved' AND (email_hmac = ${input.emailHmac} OR document_hmac = ${input.documentHmac})
      `);
      await tx.execute(sql`
        UPDATE public.billing_trial_claims SET status = 'reserved', expires_at = ${input.reservedUntil.toISOString()}::timestamptz,
          domain_hmac = ${input.domainHmac ?? null}, origin_hmac = ${input.originHmac ?? null}
        WHERE id = ${input.id}::uuid
      `);
      return 'reserved';
    });
  }

  async bindCheckout(input: { id: string; checkoutSessionId: string }): Promise<boolean> {
    const bound = await this.byId(input.id, sql`
      UPDATE public.billing_trial_claims SET checkout_session_id = ${input.checkoutSessionId}
      WHERE id = ${input.id}::uuid AND status = 'reserved'
      RETURNING id
    `);
    return bound.rows.length > 0;
  }

  async release(id: string): Promise<void> {
    await this.byId(id, sql`UPDATE public.billing_trial_claims SET status = 'released' WHERE id = ${id}::uuid AND status = 'reserved'`);
  }

  async grant(input: { id: string; checkoutSessionId: string; now: Date }): Promise<boolean> {
    const updated = await this.byId(input.id, sql`
      UPDATE public.billing_trial_claims SET status = 'granted', granted_at = ${input.now.toISOString()}::timestamptz
      WHERE id = ${input.id}::uuid AND checkout_session_id = ${input.checkoutSessionId} AND status = 'reserved'
      RETURNING id
    `);
    if (updated.rows.length > 0) return true;
    // Reentrega do mesmo checkout (a linha 'granted' não muda mais, nem pela RLS).
    const granted = await this.byId(input.id, sql`
      SELECT id FROM public.billing_trial_claims
      WHERE id = ${input.id}::uuid AND checkout_session_id = ${input.checkoutSessionId} AND status = 'granted'
    `);
    return granted.rows.length > 0;
  }

  private byId(id: string, statement: ReturnType<typeof sql>) {
    return this.database.withRlsContext({ keys: { 'dz23.trial_claim_id': id } }, (tx) => tx.execute(statement));
  }
}

type StoredClaim = NewTrialClaim & { status: TrialClaimStatus; attempts: number; checkoutSessionId?: string; domainHmac?: string; originHmac?: string };

export class InMemoryTrialClaimRepository implements TrialClaimRepository {
  readonly claims = new Map<string, StoredClaim>();

  async start(claim: NewTrialClaim): Promise<boolean> {
    const recent = [...this.claims.values()].filter((item) => item.emailHmac === claim.emailHmac && item.now.getTime() > claim.now.getTime() - 3_600_000);
    if (recent.length >= TRIAL_CODES_PER_HOUR) return false;
    this.claims.set(claim.id, { ...claim, status: 'pending', attempts: 0 });
    return true;
  }

  private usable(input: TrialCodeInput): StoredClaim | undefined {
    const claim = this.claims.get(input.id);
    return claim && claim.status === 'pending' && claim.expiresAt > input.now && claim.attempts < TRIAL_CODE_ATTEMPTS
      && claim.emailHmac === input.emailHmac && claim.documentHmac === input.documentHmac ? claim : undefined;
  }

  async confirm(input: TrialCodeInput): Promise<boolean> {
    const claim = this.usable(input);
    if (!claim) return false;
    if (sameHash(claim.codeHash, input.codeHash)) return true;
    claim.attempts += 1;
    return false;
  }

  async heldCheckouts(emailHmac: string): Promise<string[]> {
    return [...this.claims.values()].flatMap((claim) => (
      claim.emailHmac === emailHmac && claim.status === 'reserved' && claim.checkoutSessionId ? [claim.checkoutSessionId] : []));
  }

  async reserve(input: TrialReserveInput): Promise<TrialReservation> {
    const claim = this.usable(input);
    if (!claim) return 'invalid';
    claim.attempts += 1;
    if (!sameHash(claim.codeHash, input.codeHash)) return 'invalid';
    const same = [...this.claims.values()].filter((item) => item.emailHmac === input.emailHmac || item.documentHmac === input.documentHmac);
    if (same.some((item) => item.status === 'granted'
      || (item.status === 'reserved' && item.expiresAt > input.now && item.emailHmac !== input.emailHmac))) return 'used';
    const full = (field: 'domainHmac' | 'originHmac', limit: { max: number; windowMs: number }) => input[field] !== undefined
      && [...this.claims.values()].filter((item) => item[field] === input[field] && !same.includes(item)
        && item.now.getTime() > input.now.getTime() - limit.windowMs
        && (item.status === 'granted' || (item.status === 'reserved' && item.expiresAt > input.now))).length >= limit.max;
    if (full('domainHmac', TRIALS_PER_DOMAIN) || full('originHmac', TRIALS_PER_ORIGIN)) return 'limited';
    for (const item of same) if (item.status === 'reserved') item.status = 'released';
    if (input.domainHmac) claim.domainHmac = input.domainHmac;
    if (input.originHmac) claim.originHmac = input.originHmac;
    claim.status = 'reserved';
    claim.expiresAt = input.reservedUntil;
    return 'reserved';
  }

  async bindCheckout(input: { id: string; checkoutSessionId: string }): Promise<boolean> {
    const claim = this.claims.get(input.id);
    if (claim?.status !== 'reserved') return false;
    claim.checkoutSessionId = input.checkoutSessionId;
    return true;
  }

  async release(id: string): Promise<void> {
    const claim = this.claims.get(id);
    if (claim?.status === 'reserved') claim.status = 'released';
  }

  async grant(input: { id: string; checkoutSessionId: string }): Promise<boolean> {
    const claim = this.claims.get(input.id);
    if (!claim || claim.checkoutSessionId !== input.checkoutSessionId || !['reserved', 'granted'].includes(claim.status)) return false;
    claim.status = 'granted';
    return true;
  }
}
