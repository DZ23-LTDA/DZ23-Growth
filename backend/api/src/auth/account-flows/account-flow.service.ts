import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';

import { InMemoryAccountFlowRepository } from './in-memory-account-flow.repository.js';
import { authPasswordResetRequestOutbox } from './password-reset-outbox.schema.js';
import { AccountChangeRejected } from '../account-changes/account-change.service.js';
import { checkNewPassword } from '../password/breached-password.js';

import type { BreachedPasswordChecker } from '../password/breached-password.js';
import type { AccountChangeService } from '../account-changes/account-change.service.js';
import type { AuthAttemptsService, CredentialsService } from '../index.js';
import type { TotpService } from '../totp/totp.service.js';
import type { PasswordVerifier } from '../password/index.js';
import type {
  AccountFlowHealthStatus,
  AccountFlowRepositoryFactory,
} from './account-flow.factory.js';
import type {
  AccountFlowRepository,
  ClaimToken,
  OtpChallenge,
  PasswordResetToken,
  TeamInvitation,
} from './account-flow.types.js';
import type {
  ClaimAcceptInput,
  OtpRequestInput,
  OtpVerifyInput,
  PasswordResetConfirmInput,
  PasswordResetRequestInput,
  RegisterAccountInput,
} from './account-flow.schemas.js';
import type { UsersService } from '../../users/index.js';
import type { DatabaseService } from '../../database/index.js';

export type AccountFlowServices = {
  users: UsersService;
  credentials: CredentialsService;
  attempts: AuthAttemptsService;
  passwordVerifier: PasswordVerifier;
  database: DatabaseService;
  accounts: AccountChangeService;
  secondFactor: Pick<TotpService, 'isEnabled' | 'verifyCode'>;
  breachedPasswords: BreachedPasswordChecker;
};

export class AccountFlowService {
  private resolvedRepository?: AccountFlowRepository;
  private readonly registeredEmails = new Set<string>();
  private readonly resetTtlMs = 30 * 60 * 1000;
  private readonly otpTtlMs = 10 * 60 * 1000;
  private readonly claimTtlMs = 7 * 24 * 60 * 60 * 1000;
  private readonly teamInvitationTtlMs = 7 * 24 * 60 * 60 * 1000;
  private readonly maxResetAttempts = 5;
  private readonly maxOtpAttempts = 5;

  constructor(private readonly source: AccountFlowRepository | AccountFlowRepositoryFactory = new InMemoryAccountFlowRepository()) {}

  async register(input: RegisterAccountInput, services: AccountFlowServices) {
    // F0-B8: sem o registro de tentativas o cadastro não segue (o handler converte em 503).
    // Lê o registro ANTES de gravar a credencial, para que a indisponibilidade não deixe conta
    // meio criada; a gravação da tentativa continua depois do sucesso, como antes.
    await services.attempts.countRecentFailures({ email: input.email, since: new Date() });

    const policy = await checkNewPassword(services.breachedPasswords, { password: input.password, email: input.email, userName: input.name });
    if (!policy.allowed) {
      return { ok: false as const, code: policy.code, message: policy.message };
    }

    const existing = await services.users.getUserByEmail(input.email);
    const userId = randomUUID();
    const passwordHash = await services.passwordVerifier.hashPassword(input.password);
    // E-mail que já tem conta: a resposta é a mesma de um cadastro novo e nada é gravado na conta. Só created,
    // que não sai na resposta, separa os dois casos.
    const created = !existing && !this.registeredEmails.has(input.email);
    try {
      if (created) {
        await services.credentials.savePasswordHash({
          userId,
          passwordHash,
          passwordAlgorithm: 'argon2id',
          passwordVersion: 1,
          status: 'active',
        });
      }
    } catch {
      return {
        ok: false as const,
        code: 'AUTH_REGISTER_FAILED',
        message: 'Nao foi possivel concluir o cadastro.',
      };
    }

    this.registeredEmails.add(input.email);
    await services.attempts.recordAttempt({
      email: input.email,
      status: 'success',
      reason: 'LOGIN_REQUESTED',
      passwordProvided: true,
    });

    return {
      ok: true as const,
      created,
      user: {
        userId,
        email: input.email,
        name: input.name,
        status: 'pending',
      },
      tenant: input.tenantSlug ? { slug: input.tenantSlug, status: 'pending' } : null,
      company: input.companySlug ? { slug: input.companySlug, status: 'pending' } : null,
    };
  }

  async requestPasswordReset(input: PasswordResetRequestInput, services: AccountFlowServices) {
    const user = await services.users.getUserByEmail(input.email);
    if (user) {
      try {
        const now = new Date();
        await services.database.getClient()
          .insert(authPasswordResetRequestOutbox)
          .values({
            id: randomUUID(),
            recipientEmail: user.email,
            state: 'pending',
            attemptCount: 0,
            nextAttemptAt: now,
            expiresAt: new Date(now.getTime() + this.resetTtlMs),
            createdAt: now,
            updatedAt: now,
            deliveryKind: 'password_reset',
          })
          .execute();
      } catch (error) {
        // Keep the public response generic while readiness reports repository availability.
        const databaseError = error as {
          cause?: { code?: unknown; message?: unknown };
          code?: unknown;
        };
        console.warn(JSON.stringify({
          event: 'password_reset_outbox_enqueue_failed',
          code: databaseError.cause?.code ?? databaseError.code ?? 'UNKNOWN_ERROR',
          detail: databaseError.cause?.message ?? (error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN_ERROR'),
        }));
      }
    } else {
      console.warn(JSON.stringify({
        event: 'password_reset_user_not_found',
      }));
    }

    await services.attempts.recordAttempt({
      email: input.email,
      status: 'success',
      reason: 'LOGIN_REQUESTED',
      passwordProvided: false,
    });

    return genericPasswordResetAccepted();
  }

  /** Dono de um link de recuperação que ainda vale; não gasta o link. */
  async passwordResetOwner(token: string): Promise<string | undefined> {
    const record = await (await this.repository()).getPasswordResetTokenByHash(hashSecret(token));
    return isUsableToken(record) ? record.userId : undefined;
  }

  /** `device`: de onde veio o pedido, para o aviso por e-mail. */
  async confirmPasswordReset(input: PasswordResetConfirmInput, services: AccountFlowServices, device?: string) {
    await services.accounts.assertAvailable();
    const tokenHash = hashSecret(input.token);
    const repository = await this.repository();
    const record = await repository.getPasswordResetTokenByHash(tokenHash);

    if (!isUsableToken(record)) {
      return invalidResetToken();
    }

    const user = await services.users.getUserById(record.userId);
    if (!user) {
      return invalidResetToken();
    }

    const secondFactorEnabled = await services.secondFactor.isEnabled(user.id);
    if (secondFactorEnabled && !input.code) {
      return secondFactorRequired();
    }

    const attempted = await repository.incrementPasswordResetAttempts(tokenHash);
    if (!attempted || attempted.attempts > attempted.maxAttempts) {
      return invalidResetToken();
    }

    // Sem senha: quem entra só com o Google cria a primeira aqui; conta pendente nasce pelo próprio convite.
    if (user.status !== 'active' && !await services.credentials.getByUserId(user.id)) {
      return invalidResetToken();
    }

    const policy = await checkNewPassword(services.breachedPasswords, {
      password: input.password,
      email: user.email,
      userName: user.profile.displayName ?? user.email,
    });
    if (!policy.allowed) {
      return { ok: false as const, code: policy.code, message: policy.message };
    }

    const secondFactor = secondFactorEnabled && input.code
      ? await services.secondFactor.verifyCode(user.id, input.code)
      : undefined;
    const passwordHash = await services.passwordVerifier.hashPassword(input.password);
    try {
      const fallen = await services.accounts.resetPassword({
        token: input.token, userId: user.id, passwordHash, ...(secondFactor ? { secondFactor } : {}), ...(device ? { device } : {}),
      });
      return { ok: true as const, passwordUpdated: true, ...fallen };
    } catch (error) {
      if (!(error instanceof AccountChangeRejected)) throw error;
      return error.reason === 'second_factor_required' ? secondFactorRequired() : invalidResetToken();
    }
  }

  async requestOtp(input: OtpRequestInput, services: AccountFlowServices) {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await (await this.repository()).createOtpChallenge({
      emailHash: hashSecret(input.email),
      purpose: input.purpose,
      otpHash: hashSecret(code),
      expiresAt: new Date(Date.now() + this.otpTtlMs),
      maxAttempts: this.maxOtpAttempts,
    });
    await services.attempts.recordAttempt({
      email: input.email,
      status: 'success',
      reason: 'LOGIN_REQUESTED',
      passwordProvided: false,
    });

    return {
      accepted: true as const,
      ttlSeconds: this.otpTtlMs / 1000,
      delivery: 'out_of_band',
    };
  }

  async verifyOtp(input: OtpVerifyInput) {
    const repository = await this.repository();
    const record = await repository.getLatestOtpChallenge({
      emailHash: hashSecret(input.email),
      purpose: input.purpose,
    });
    if (!isUsableOtp(record)) {
      return { ok: false as const, code: 'AUTH_OTP_INVALID', message: 'OTP invalido ou expirado.' };
    }

    const attempted = await repository.incrementOtpAttempts(record.id);
    if (!attempted || attempted.attempts > attempted.maxAttempts) {
      return { ok: false as const, code: 'AUTH_OTP_RATE_LIMITED', message: 'Muitas tentativas.' };
    }

    if (attempted.otpHash !== hashSecret(input.code)) {
      return { ok: false as const, code: 'AUTH_OTP_INVALID', message: 'OTP invalido ou expirado.' };
    }

    const consumed = await repository.consumeOtpChallenge(record.id);
    if (!consumed) {
      return { ok: false as const, code: 'AUTH_OTP_INVALID', message: 'OTP invalido ou expirado.' };
    }

    return {
      ok: true as const,
      verified: true,
      purpose: input.purpose,
    };
  }

  async previewClaim(token: string) {
    const record = await (await this.repository()).getClaimTokenByHash(hashSecret(token));
    if (!isUsableClaim(record)) {
      return { ok: false as const, code: 'CLAIM_TOKEN_INVALID', message: 'Token invalido.' };
    }

    return {
      ok: true as const,
      claim: {
        tenantId: record.tenantId,
        companyId: record.companyId,
        companyName: record.companyName,
        status: record.status,
        expiresAt: record.expiresAt,
      },
    };
  }

  async acceptClaim(token: string, input: ClaimAcceptInput) {
    const repository = await this.repository();
    const tokenHash = hashSecret(token);
    const record = await repository.getClaimTokenByHash(tokenHash);
    if (!isUsableClaim(record)) {
      return { ok: false as const, code: 'CLAIM_TOKEN_INVALID', message: 'Token invalido.' };
    }

    if (record.status !== 'pending') {
      return {
        ok: false as const,
        code: 'CLAIM_TOKEN_ALREADY_ACCEPTED',
        message: 'Claim ja aceito.',
      };
    }

    const accepted = await repository.acceptClaimToken(tokenHash, hashSecret(input.email));
    if (!accepted) {
      return {
        ok: false as const,
        code: 'CLAIM_TOKEN_ALREADY_ACCEPTED',
        message: 'Claim ja aceito.',
      };
    }

    return {
      ok: true as const,
      accepted: true,
      tenantId: record.tenantId,
      companyId: record.companyId,
    };
  }

  async createTeamInvitation(input: {
    tenantId: string;
    companyId: string;
    userId: string;
    invitedEmail: string;
    invitedByUserId: string;
    role: string;
    expiresAt?: Date;
  }) {
    const token = randomBytes(48).toString('base64url');
    const invitation = await (await this.repository()).createTeamInvitation({
      tokenHash: hashSecret(token),
      tenantId: input.tenantId,
      companyId: input.companyId,
      userId: input.userId,
      invitedEmailHash: hashSecret(input.invitedEmail),
      invitedByUserId: input.invitedByUserId,
      role: input.role,
      expiresAt: input.expiresAt ?? new Date(Date.now() + this.teamInvitationTtlMs),
    });

    return {
      token,
      invitation,
    };
  }

  async previewTeamInvitation(token: string) {
    const record = await (await this.repository()).getTeamInvitationByHash(hashSecret(token));
    if (!isUsableTeamInvitation(record)) {
      return { ok: false as const, code: 'TEAM_INVITATION_INVALID', message: 'Convite invalido ou expirado.' };
    }

    return {
      ok: true as const,
      invitation: publicTeamInvitation(record),
    };
  }

  async seedPasswordResetForTest(input: { token: string; userId: string; expiresAt?: Date }): Promise<void> {
    await (await this.repository()).createPasswordResetToken({
      userId: input.userId,
      tokenHash: hashSecret(input.token),
      expiresAt: input.expiresAt ?? new Date(Date.now() + this.resetTtlMs),
      maxAttempts: this.maxResetAttempts,
    });
  }

  async seedOtpForTest(input: OtpVerifyInput): Promise<void> {
    const repository = await this.repository();
    const emailHash = hashSecret(input.email);
    const current = await repository.getLatestOtpChallenge({
      emailHash,
      purpose: input.purpose,
    });
    if (current?.status === 'pending') {
      await repository.revokeOtpChallenge(current.id);
    }
    await repository.createOtpChallenge({
      emailHash,
      purpose: input.purpose,
      otpHash: hashSecret(input.code),
      expiresAt: new Date(Date.now() + this.otpTtlMs),
      maxAttempts: this.maxOtpAttempts,
    });
  }

  async seedClaimForTest(input: {
    token: string;
    tenantId: string;
    companyId: string;
    companyName: string;
    expiresAt?: Date;
  }): Promise<void> {
    await (await this.repository()).createClaimToken({
      tokenHash: hashSecret(input.token),
      tenantId: input.tenantId,
      companyId: input.companyId,
      companyName: input.companyName,
      expiresAt: input.expiresAt ?? new Date(Date.now() + this.claimTtlMs),
    });
  }

  async seedTeamInvitationForTest(input: {
    token: string;
    tenantId: string;
    companyId: string;
    userId: string;
    invitedEmail: string;
    invitedByUserId: string;
    role: string;
    expiresAt?: Date;
  }): Promise<void> {
    await (await this.repository()).createTeamInvitation({
      tokenHash: hashSecret(input.token),
      tenantId: input.tenantId,
      companyId: input.companyId,
      userId: input.userId,
      invitedEmailHash: hashSecret(input.invitedEmail),
      invitedByUserId: input.invitedByUserId,
      role: input.role,
      expiresAt: input.expiresAt ?? new Date(Date.now() + this.teamInvitationTtlMs),
    });
  }

  async health(): Promise<AccountFlowHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  /** Os links guardados; AccountChangeService usa para consumir o link junto da mudança da conta. */
  async repository(): Promise<AccountFlowRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      // Só a leitura que deu certo fica guardada: com o banco de volta, a próxima chamada pergunta de novo (como em sessions.service.ts).
      const created = await this.source.create();
      if (created.health.status !== 'unavailable') this.resolvedRepository = created.repository;

      return created.repository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }

}

export function hashSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function genericPasswordResetAccepted() {
  return {
    accepted: true as const,
    message: 'Se o e-mail existir, enviaremos instrucoes para redefinir a senha.',
  };
}

function secondFactorRequired() {
  return {
    ok: false as const,
    code: 'AUTH_RESET_SECOND_FACTOR_REQUIRED',
    message: 'Esta conta tem verificação em duas etapas. Informe o código do aplicativo ou um código de recuperação.',
  };
}

function invalidResetToken() {
  return {
    ok: false as const,
    code: 'AUTH_RESET_TOKEN_INVALID',
    message: 'Token de reset invalido ou expirado.',
  };
}

function isUsableToken(record: PasswordResetToken | undefined): record is PasswordResetToken {
  return Boolean(
    record &&
      record.status === 'pending' &&
      !record.consumedAt &&
      !record.revokedAt &&
      new Date(record.expiresAt).getTime() > Date.now(),
  );
}

function isUsableOtp(record: OtpChallenge | undefined): record is OtpChallenge {
  return Boolean(
    record &&
      record.status === 'pending' &&
      !record.consumedAt &&
      !record.revokedAt &&
      new Date(record.expiresAt).getTime() > Date.now(),
  );
}

function isUsableClaim(record: ClaimToken | undefined): record is ClaimToken {
  return Boolean(
    record &&
      (record.status === 'pending' || record.status === 'accepted') &&
      !record.revokedAt &&
      new Date(record.expiresAt).getTime() > Date.now(),
  );
}

function isUsableTeamInvitation(record: TeamInvitation | undefined): record is TeamInvitation {
  return Boolean(
    record &&
      record.status === 'pending' &&
      !record.consumedAt &&
      !record.revokedAt &&
      new Date(record.expiresAt).getTime() > Date.now(),
  );
}

function publicTeamInvitation(record: TeamInvitation) {
  return {
    tenantId: record.tenantId,
    companyId: record.companyId,
    userId: record.userId,
    role: record.role,
    status: record.status,
    expiresAt: record.expiresAt,
  };
}

export const accountFlowService = new AccountFlowService();
