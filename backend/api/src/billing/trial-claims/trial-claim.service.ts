import { createHmac, randomInt } from 'node:crypto';

import { canonicalTrialDocument } from './trial-identity.js';

import type { TrialClaimRepository } from './trial-claim.repository.js';
import type { TrialHasher } from './trial-identity.js';

const CODE_TTL_MS = 15 * 60_000;
/** A sessão de checkout da Stripe vence em 24 h; depois disso o documento volta a ficar livre. */
const RESERVATION_TTL_MS = 24 * 60 * 60_000;

export interface TrialCodeSender {
  sendTrialCode(input: { to: string; code: string }): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }>;
}

export class TrialClaimError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'TrialClaimError';
  }
}

/** Chave própria, se houver; senão, uma derivada do segredo do servidor (trocar aquele segredo esquece os testes já usados). */
export function trialHmacKey(ownKey: string | undefined, serverSecret: string): string {
  return ownKey ?? createHmac('sha256', serverSecret).update('dz23:teste-gratis:chave:v1').digest('hex');
}

/**
 * Um teste grátis por pessoa (e-mail confirmado) e por empresa (CNPJ ou CPF), decidido no servidor.
 * Nada depende de cookie, localStorage, IP ou aparelho: escritório de contabilidade e loja com vários caixas usam o mesmo IP.
 */
export class TrialClaimService {
  constructor(private readonly options: {
    repository: TrialClaimRepository;
    sender: TrialCodeSender;
    hasher: TrialHasher;
    now?: () => Date;
  }) {}

  /** A resposta é a mesma para quem já usou, para quem nunca usou e para quem pediu códigos demais: não revela cliente. */
  async requestCode(input: { ownerEmail: string; document: string }): Promise<{ verificationId: string; expiresAt: string }> {
    const document = this.requireDocument(input.document);
    const now = this.now();
    const id = crypto.randomUUID();
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
    const started = await this.options.repository.start({
      id,
      emailHmac: this.options.hasher.email(input.ownerEmail),
      documentHmac: this.options.hasher.document(document),
      codeHash: this.options.hasher.code(id, code),
      now,
      expiresAt,
    });
    if (started) {
      const delivery = await this.options.sender.sendTrialCode({ to: input.ownerEmail.trim(), code });
      if (delivery.status !== 'sent') {
        throw new TrialClaimError('BILLING_TRIAL_EMAIL_UNAVAILABLE', 'Trial verification e-mail could not be sent.', 503);
      }
    }
    return { verificationId: id, expiresAt: expiresAt.toISOString() };
  }

  /** Código certo e identidade nunca usada: devolve a reserva. Vale uma vez. */
  async reserve(input: { ownerEmail: string; document: string | undefined; verification: { id: string; code: string } | undefined }): Promise<string> {
    if (!input.document || !input.verification) {
      throw new TrialClaimError('BILLING_TRIAL_VERIFICATION_REQUIRED', 'Free trial requires a verified e-mail and a company document.', 400);
    }
    const now = this.now();
    const result = await this.options.repository.reserve({
      id: input.verification.id,
      emailHmac: this.options.hasher.email(input.ownerEmail),
      documentHmac: this.options.hasher.document(this.requireDocument(input.document)),
      codeHash: this.options.hasher.code(input.verification.id, input.verification.code),
      now,
      reservedUntil: new Date(now.getTime() + RESERVATION_TTL_MS),
    });
    if (result === 'used') {
      throw new TrialClaimError('BILLING_TRIAL_NOT_AVAILABLE', 'Free trial is not available for this registration.', 409);
    }
    if (result !== 'reserved') {
      throw new TrialClaimError('BILLING_TRIAL_CODE_INVALID', 'Trial verification code is invalid or expired.', 400);
    }
    return input.verification.id;
  }

  bindCheckout(id: string, checkoutSessionId: string): Promise<void> {
    return this.options.repository.bindCheckout({ id, checkoutSessionId });
  }

  release(id: string): Promise<void> {
    return this.options.repository.release(id);
  }

  /** Na confirmação da Stripe: só a sessão que tem a reserva vira conta com teste. */
  async grant(id: string, checkoutSessionId: string): Promise<void> {
    if (!await this.options.repository.grant({ id, checkoutSessionId, now: this.now() })) {
      throw new TrialClaimError('BILLING_TRIAL_NOT_AVAILABLE', 'Free trial is not available for this registration.', 409);
    }
  }

  private requireDocument(value: string): string {
    const document = canonicalTrialDocument(value);
    if (!document) throw new TrialClaimError('BILLING_TRIAL_DOCUMENT_INVALID', 'Company document (CNPJ or CPF) is invalid.', 400);
    return document;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}
