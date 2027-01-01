import { createHmac, randomInt } from 'node:crypto';

import { isUnsafeInternalServiceToken } from '../../config/internal-service-token.js';
import { canonicalTrialDocument, ownMailDomain, registrableDomain, trialOrigin } from './trial-identity.js';

import type { TrialClaimRepository } from './trial-claim.repository.js';
import type { TrialHasher } from './trial-identity.js';

const CODE_TTL_MS = 15 * 60_000;
/** A sessão de checkout da Stripe vence em 24 h; a hora a mais é para o aviso da que foi concluída no fim do prazo. Depois o documento fica livre. */
const RESERVATION_TTL_MS = 25 * 60 * 60_000;

export interface TrialCodeSender {
  sendTrialCode(input: { to: string; code: string }): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }>;
}

export class TrialClaimError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'TrialClaimError';
  }
}

const invalidCode = () => new TrialClaimError('BILLING_TRIAL_CODE_INVALID', 'O código não confere ou venceu. Peça outro.', 400);

/** Os passos do teste grátis dentro de um pedido de checkout; cada um lança quando não pode seguir. */
export interface TrialStart {
  readonly id: string;
  confirm(): Promise<void>;
  heldCheckouts(): Promise<string[]>;
  reserve(): Promise<void>;
  bind(checkoutSessionId: string): Promise<void>;
  release(): Promise<void>;
}

/**
 * Em produção, chave própria e forte: derivada de outro segredo, a troca daquele esqueceria quem já usou o teste, e a chave de
 * exemplo é pública. Fora de produção, sem chave própria vale uma derivada.
 */
export function trialHmacKey(ownKey: string | undefined, serverSecret: string, nodeEnv?: string): string {
  if (nodeEnv === 'production' && (!ownKey || isUnsafeInternalServiceToken(ownKey) || new Set(ownKey).size < 8)) {
    throw new Error('BILLING_TRIAL_HMAC_KEY_REQUIRED: em produção, defina BILLING_TRIAL_HMAC_KEY com 32 ou mais caracteres aleatórios (nunca o valor de exemplo).');
  }
  return ownKey ?? createHmac('sha256', serverSecret).update('dz23:teste-gratis:chave:v1').digest('hex');
}

/**
 * Um teste grátis por pessoa (e-mail confirmado) e por empresa (CNPJ ou CPF), decidido no servidor.
 * Nada depende de cookie, localStorage ou aparelho. Por cima disso, um teto por domínio próprio de e-mail e por rede, em janela
 * de tempo, para quem inventa caixas e documentos: quem bate nele contrata sem teste ou pede a liberação ao suporte
 * (BILLING_TRIAL_LIMIT_EXEMPT_DOMAINS). O teto da rede é folgado: escritório e loja com vários caixas saem pelo mesmo IP.
 */
export class TrialClaimService {
  constructor(private readonly options: {
    repository: TrialClaimRepository;
    sender: TrialCodeSender;
    hasher: TrialHasher;
    /** Domínios que o suporte liberou do teto por domínio. */
    exemptDomains?: readonly string[];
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
        throw new TrialClaimError('BILLING_TRIAL_EMAIL_UNAVAILABLE', 'Não foi possível enviar o código para o seu e-mail. Tente de novo em instantes.', 503);
      }
    }
    return { verificationId: id, expiresAt: expiresAt.toISOString() };
  }

  /**
   * O teste grátis de um pedido de checkout, em passos: conferir o código, ver quais sessões perderiam a reserva, reservar, ligar à sessão nova
   * e, se algo falhar, soltar. Quem chama encerra as sessões antigas antes de reservar (StripeCheckoutService), com o e-mail travado.
   */
  begin(input: { ownerEmail: string; document: string | undefined; verification: { id: string; code: string } | undefined; ip?: string }): TrialStart {
    if (!input.document || !input.verification) {
      throw new TrialClaimError('BILLING_TRIAL_VERIFICATION_REQUIRED', 'Para o teste grátis, confirme o e-mail e informe o CNPJ da empresa ou o seu CPF.', 400);
    }
    const { repository, hasher } = this.options;
    const { id, code } = input.verification;
    const claim = { id, emailHmac: hasher.email(input.ownerEmail), documentHmac: hasher.document(this.requireDocument(input.document)), codeHash: hasher.code(id, code) };
    return {
      id,
      confirm: async () => {
        if (!await repository.confirm({ ...claim, now: this.now() })) throw invalidCode();
      },
      heldCheckouts: () => repository.heldCheckouts(claim.emailHmac),
      reserve: () => this.reserve(claim, input),
      bind: async (checkoutSessionId) => {
        if (!await repository.bindCheckout({ id, checkoutSessionId })) {
          throw new TrialClaimError('BILLING_TRIAL_RESERVATION_LOST', 'Não foi possível abrir o seu teste grátis agora. Nada foi cobrado; peça outro código e tente de novo.', 503);
        }
      },
      release: () => repository.release(id),
    };
  }

  /** Identidade nunca usada e dentro dos tetos: o teste fica reservado para esta pessoa, uma vez só. */
  private async reserve(claim: { id: string; emailHmac: string; documentHmac: string; codeHash: string }, input: { ownerEmail: string; ip?: string }): Promise<void> {
    const now = this.now();
    const domain = ownMailDomain(input.ownerEmail);
    const exempt = domain !== undefined && (this.options.exemptDomains ?? []).some((item) => registrableDomain(item) === domain);
    const origin = trialOrigin(input.ip);
    const result = await this.options.repository.reserve({
      ...claim,
      ...(domain && !exempt ? { domainHmac: this.options.hasher.domain(domain) } : {}),
      ...(origin && !exempt ? { originHmac: this.options.hasher.origin(origin) } : {}),
      now,
      reservedUntil: new Date(now.getTime() + RESERVATION_TTL_MS),
    });
    if (result === 'used') {
      throw new TrialClaimError('BILLING_TRIAL_NOT_AVAILABLE', 'O teste grátis não está disponível para este cadastro. Você pode contratar um plano.', 409);
    }
    if (result === 'limited') {
      throw new TrialClaimError('BILLING_TRIAL_LIMIT_REACHED',
        'O limite de testes grátis deste domínio de e-mail ou desta rede foi atingido. Contrate sem teste ou peça a liberação ao suporte.', 409);
    }
    if (result !== 'reserved') throw invalidCode();
  }

  /** Na confirmação da Stripe: só a sessão que tem a reserva vira conta com teste. */
  async grant(id: string, checkoutSessionId: string): Promise<void> {
    if (!await this.options.repository.grant({ id, checkoutSessionId, now: this.now() })) {
      throw new TrialClaimError('BILLING_TRIAL_NOT_AVAILABLE', 'O teste grátis não está disponível para este cadastro. Você pode contratar um plano.', 409);
    }
  }

  private requireDocument(value: string): string {
    const document = canonicalTrialDocument(value);
    if (!document) throw new TrialClaimError('BILLING_TRIAL_DOCUMENT_INVALID', 'O CNPJ ou CPF informado não é válido.', 400);
    return document;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}
