import { randomBytes } from 'node:crypto';

import { hashSecret } from './account-flow.service.js';

import type { AccountFlowRepository } from './account-flow.types.js';
import type { OutboxTokenIssuer } from './password-reset-outbox.worker.js';

export type TokenIssuerDeps = {
  /** Busca o usuário pelo e-mail. Precisa de SELECT em `dz23_api.users`. */
  findUserByEmail(email: string): Promise<{ id: string; email: string } | undefined>;
  /** Repositório do fluxo de contas (cria/revoga tokens, com o scope de RLS). */
  repository: AccountFlowRepository;
  /** TTL do token de reset. */
  ttlMs: number;
  maxAttempts: number;
  /** Relógio injetável para teste. */
  now?: () => Date;
};

/**
 * Emissor de token de reset a partir de uma linha do outbox.
 *
 * Fluxo: acha o usuário -> revoga os pendentes -> cria o token novo -> devolve o
 * token em claro para o e-mail. O token em claro **nunca** é logado.
 */
export class OutboxPasswordResetTokenIssuer implements OutboxTokenIssuer {
  constructor(private readonly deps: TokenIssuerDeps) {}

  async issue(input: { recipientEmail: string; now: Date }): Promise<
    | { ok: true; token: string; expiresAt: Date }
    | { ok: false; reasonCode: 'RECIPIENT_NOT_FOUND' | 'TOKEN_ISSUE_FAILED' }
  > {
    const user = await this.deps.findUserByEmail(input.recipientEmail).catch(() => undefined);

    if (!user) {
      // O remetente pediu "esqueci a senha" para um e-mail que não existe: a
      // resposta pública é genérica, mas o outbox marca `ignored` para não
      // retentar para sempre um destinatário inválido.
      return { ok: false, reasonCode: 'RECIPIENT_NOT_FOUND' };
    }

    const token = randomBytes(48).toString('base64url');
    const tokenHash = hashSecret(token);
    const expiresAt = new Date(input.now.getTime() + this.deps.ttlMs);

    try {
      await this.deps.repository.revokePendingPasswordResetTokensForUser(user.id, input.now);
      await this.deps.repository.createPasswordResetToken({
        userId: user.id,
        tokenHash,
        expiresAt,
        maxAttempts: this.deps.maxAttempts,
      });
    } catch {
      return { ok: false, reasonCode: 'TOKEN_ISSUE_FAILED' };
    }

    return { ok: true, token, expiresAt };
  }
}
