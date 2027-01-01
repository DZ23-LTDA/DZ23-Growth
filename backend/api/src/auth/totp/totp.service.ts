import { createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { IntegrationCredentialCrypto } from '../../integration-connections/integration-credential.crypto.js';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUrl,
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  TOTP_CHALLENGE_MAX_ATTEMPTS,
  verifyTotp,
} from './totp.js';
import { InMemoryAccountRecoveryCodesRepository } from './account-recovery-codes.repository.js';
import { TotpError } from './totp.types.js';

import type { AccountRecoveryCodesRecord, AccountRecoveryCodesRepository } from './account-recovery-codes.repository.js';
import type { EncryptedCredentialEnvelope } from '../../integration-connections/integration-connection.types.js';
import type {
  TotpAfterWrite,
  TotpAudit,
  TotpLockPolicy,
  TotpLoginContext,
  TotpRecord,
  TotpRepository,
  TotpStatus,
} from './totp.types.js';

/*
 * F1-E3: regras da verificação em duas etapas.
 *
 * - Segredo cifrado em repouso com o mecanismo que o projeto já usa para credenciais
 *   (IntegrationCredentialCrypto: AES-256-GCM, chave derivada por HKDF do JWT_SECRET, keyId
 *   próprio `auth-totp-v1`, AAD amarrada ao usuário). Nenhuma chave nova no código.
 * - Códigos de recuperação só como HMAC-SHA-256 (chave derivada do mesmo segredo, rótulo próprio);
 *   cada um sai da lista ao ser usado.
 * - CHAVE-1: os códigos de recuperação da conta (tabela própria, mesmo hash) não dependem do aplicativo e valem em todo
 *   lugar em que um código de recuperação vale. Só uma lista vale por vez: gerar de novo, por qualquer caminho, invalida a
 *   anterior; desligar o 2FA leva os códigos que sobraram para a conta.
 * - Limites: desafio de login morre em 5 erros ou 5 minutos; 10 erros seguidos do usuário (em
 *   qualquer desafio, confirmação ou desligamento) travam o 2FA por 15 minutos.
 * - Nada aqui escreve em log; erros não carregam código, segredo nem desafio.
 */

export const TOTP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const TOTP_LOCK_POLICY: TotpLockPolicy = { lockAfter: 10, lockMs: 15 * 60 * 1000 };

const ENCRYPTION_KEY_ID = 'auth-totp-v1';
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const CHALLENGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export type TotpClock = { now(): Date };

export type TotpServiceOptions = {
  repository: TotpRepository;
  /** Códigos de recuperação da conta; sem repositório (testes), em memória. */
  accountCodes?: AccountRecoveryCodesRepository;
  /** Segredo de onde saem as chaves (o JWT_SECRET da aplicação, como nas credenciais de integração). */
  secret: string;
  clock?: TotpClock;
  issuer?: string;
};

export type TotpChallengeResult = {
  context: TotpLoginContext;
  method: 'totp' | 'recovery_code';
};

/** Desafio de login ainda aberto. */
export type OpenLoginChallenge = { id: string; userId: string; context: TotpLoginContext };

export class TotpService {
  private readonly repository: TotpRepository;
  private readonly accountCodes: AccountRecoveryCodesRepository;
  private readonly crypto: IntegrationCredentialCrypto;
  private readonly recoveryKey: Buffer;
  private readonly clock: TotpClock;
  private readonly issuer: string;

  constructor(private readonly options: TotpServiceOptions) {
    this.repository = options.repository;
    this.accountCodes = options.accountCodes ?? new InMemoryAccountRecoveryCodesRepository();
    this.crypto = new IntegrationCredentialCrypto({ secret: options.secret, keyId: ENCRYPTION_KEY_ID });
    this.recoveryKey = Buffer.from(hkdfSync(
      'sha256',
      Buffer.from(options.secret, 'utf8'),
      Buffer.from('dz23/auth-totp/recovery-codes/salt/v1', 'utf8'),
      Buffer.from('dz23/auth-totp/recovery-codes/v1', 'utf8'),
      32,
    ));
    this.clock = options.clock ?? { now: () => new Date() };
    this.issuer = options.issuer ?? 'DZ23';
  }

  /** O mesmo serviço (chaves e relógio) com outro repositório, para gravar numa transação já aberta. */
  withRepository(repository: TotpRepository, accountCodes: AccountRecoveryCodesRepository = this.accountCodes): TotpService {
    return new TotpService({ ...this.options, repository, accountCodes });
  }

  async status(userId: string): Promise<TotpStatus> {
    const record = await this.repository.find(userId);
    if (!record) return { enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 };
    const enabled = record.confirmedAt !== null;
    return {
      enabled,
      pendingSetup: !enabled,
      recoveryCodesRemaining: enabled ? (await this.recoveryCodes(userId)).remaining : 0,
    };
  }

  /** Códigos de recuperação que ainda valem, os da conta e os gerados com o aplicativo. */
  async recoveryCodes(userId: string): Promise<{ remaining: number; generatedAt: Date | null }> {
    const [record, account] = await Promise.all([this.repository.find(userId), this.accountCodes.find(userId)]);
    const fromTotp = record?.confirmedAt ? record.recoveryCodesHash.length : 0;
    const remaining = fromTotp + (account?.codesHash.length ?? 0);
    const generatedAt = account?.codesHash.length ? account.generatedAt : record?.confirmedAt ?? null;
    return { remaining, generatedAt: remaining > 0 ? generatedAt : null };
  }

  /** Gera os 10 códigos da conta (mostrados só agora) e invalida todos os anteriores. Chame dentro da fila da pessoa. */
  async generateAccountCodes(userId: string): Promise<{ recoveryCodes: string[]; replaced: boolean }> {
    const previous = await this.recoveryCodes(userId);
    const recoveryCodes = generateRecoveryCodes();
    await this.repository.takeRecoveryCodes(userId);
    await this.accountCodes.replace(userId, this.hashRecoveryCodes(recoveryCodes), this.clock.now());
    return { recoveryCodes, replaced: previous.remaining > 0 };
  }

  async isEnabled(userId: string): Promise<boolean> {
    const record = await this.repository.find(userId);
    return Boolean(record?.confirmedAt);
  }

  /** Quando nasceu o método mais novo entre o 2FA e os códigos que ainda valem; undefined: nenhum dos dois. */
  async newestMethodAt(userId: string): Promise<Date | undefined> {
    const { record, account } = await this.codeSources(userId);
    return newestMethod(record, account);
  }

  /** Último código aceito, do aplicativo ou de recuperação (os da conta também contam); undefined: nenhum. */
  async lastUsedAt(userId: string): Promise<Date | undefined> {
    const [record, account] = await Promise.all([this.repository.find(userId), this.accountCodes.find(userId)]);
    return latest([record?.lastUsedAt, account?.lastUsedAt]);
  }

  /** Tira o 2FA e os códigos de recuperação sem código: só quando a administração master libera o pedido de quem não o reconhece. */
  async reset(userId: string): Promise<void> {
    await this.repository.remove(userId);
    await this.accountCodes.remove(userId);
  }

  /** Encerra os logins que esperam o código (a senha usada neles deixou de valer). */
  async cancelPendingLogins(userId: string): Promise<void> {
    await this.repository.cancelChallenges(userId);
  }

  /** Gera um segredo novo (pendente até a confirmação) e devolve só a URL otpauth. */
  async beginSetup(userId: string, accountName: string): Promise<{ otpauthUrl: string }> {
    const secret = generateTotpSecret();
    const secretBase32 = base32Encode(secret);
    const saved = await this.repository.savePending(userId, this.encrypt(userId, secretBase32), this.clock.now());
    if (!saved) {
      throw new TotpError('TOTP_ALREADY_ENABLED', 'A verificação em duas etapas já está ligada. Desligue antes de configurar de novo.');
    }
    return { otpauthUrl: buildOtpauthUrl({ issuer: this.issuer, accountName, secretBase32 }) };
  }

  /** Confere o primeiro código do aplicativo, liga o 2FA e devolve os 10 códigos (uma vez só). */
  async confirmSetup(userId: string, code: string, audit: TotpAudit = {}): Promise<{ recoveryCodes: string[] }> {
    const record = await this.repository.find(userId);
    if (!record) throw new TotpError('TOTP_SETUP_REQUIRED', 'Comece a configuração de novo para gerar um código.');
    if (record.confirmedAt) throw new TotpError('TOTP_ALREADY_ENABLED', 'A verificação em duas etapas já está ligada.');
    this.assertNotLocked(record);

    const now = this.clock.now();
    const step = verifyTotp(this.decrypt(record), code, now.getTime(), { afterStep: record.lastUsedStep });
    if (step === null) {
      await this.repository.registerFailure(userId, now, TOTP_LOCK_POLICY);
      throw invalidCode();
    }

    const recoveryCodes = generateRecoveryCodes();
    const confirmed = await this.repository.confirm(userId, {
      recoveryCodesHash: this.hashRecoveryCodes(recoveryCodes),
      step,
      now,
    }, audit.enabled);
    if (!confirmed) throw new TotpError('TOTP_ALREADY_ENABLED', 'A verificação em duas etapas já está ligada.');
    await this.repository.clearFailures(userId);
    await this.accountCodes.remove(userId);
    return { recoveryCodes };
  }

  /** Desliga com um código do aplicativo ou um código de recuperação. Chame dentro da fila da pessoa. */
  async disable(userId: string, code: string, audit: TotpAudit = {}): Promise<void> {
    const record = await this.repository.find(userId);
    if (!record?.confirmedAt) throw new TotpError('TOTP_NOT_ENABLED', 'A verificação em duas etapas não está ligada.');
    const account = await this.accountCodes.find(userId);
    this.assertNotLocked(record);
    this.assertNotLocked(account);
    const now = this.clock.now();
    const step = verifyTotp(this.decrypt(record), code, now.getTime(), { afterStep: record.lastUsedStep });
    if (step !== null && (await this.repository.advanceStep(userId, step))) {
      const codes = await this.repository.takeRecoveryCodes(userId);
      await this.repository.remove(userId, audit.disabled);
      await this.keepCodes(userId, codes, record.confirmedAt);
      return;
    }
    const accountHash = step === null ? this.matchingRecoveryHash(account?.codesHash, code) : null;
    if (accountHash !== null && await this.accountCodes.consume(userId, accountHash, audit.recoveryUsed)) {
      await this.repository.remove(userId, audit.disabled);
      return;
    }
    // F1-FIX7 item 7: com código de recuperação, gastar o código e desligar o 2FA (com as duas
    // auditorias) é uma transação só. Se algo falhar, o código continua valendo e o 2FA ligado.
    const recoveryHash = step === null ? this.matchingRecoveryHash(record.recoveryCodesHash, code) : null;
    const removed = recoveryHash !== null && await this.repository.removeWithRecoveryCode(userId, recoveryHash, async (transaction) => {
      await audit.recoveryUsed?.(transaction);
      await audit.disabled?.(transaction);
    });
    if (!removed) {
      await this.registerFailure(userId, now);
      throw invalidCode();
    }
    await this.keepCodes(userId, removed, record.confirmedAt);
  }

  /** Desligar o 2FA não tira a reserva da pessoa: os códigos que sobraram passam a ser da conta. */
  private async keepCodes(userId: string, codesHash: string[], generatedAt: Date): Promise<void> {
    if (codesHash.length > 0) await this.accountCodes.replace(userId, codesHash, generatedAt);
  }

  /**
   * Senha (ou Google) já conferida: guarda o contexto do login e devolve o id opaco do desafio
   * (`<usuário>.<token>`; no banco só fica o hash do token).
   */
  async startChallenge(userId: string, context: TotpLoginContext): Promise<{ challengeId: string; expiresAt: string }> {
    assertUserId(userId);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.clock.now().getTime() + TOTP_CHALLENGE_TTL_MS);
    await this.repository.createChallenge({
      id: randomUUID(),
      userId,
      tokenHash: hashToken(token),
      context,
      expiresAt,
    });
    return { challengeId: `${userId}.${token}`, expiresAt: expiresAt.toISOString() };
  }

  async completeChallenge(challengeId: string, code: string, audit: TotpAudit = {}): Promise<TotpChallengeResult> {
    const challenge = await this.openChallenge(challengeId);
    if (!challenge || (challenge.context.passkey && challenge.context.passkey.awaiting !== 'proof')) throw invalidChallenge();
    const { userId } = challenge;
    const { record, account } = await this.codeSources(userId);
    // Quem entrou com senha ou Google só chega aqui com o 2FA ligado; com a chave de acesso, bastam os códigos da conta.
    if (!record && (challenge.context.method !== 'passkey' || !account?.codesHash.length)) throw invalidChallenge();
    this.assertNotLocked(record);
    this.assertNotLocked(account);

    const now = this.clock.now();
    const onRecovery = audit.recoveryUsed;
    const accepted = await this.acceptCode(userId, { record, account }, code, now, onRecovery ? (transaction) => onRecovery(transaction, challenge.context) : undefined);
    if (!accepted) {
      await this.registerFailure(userId, now);
      throw invalidCode({ remainingAttempts: await this.failChallenge(challenge) });
    }

    await this.takeChallenge(challenge);
    await this.clearFailures(userId);
    return { context: challenge.context, method: accepted };
  }

  /** Desafio de login que ainda vale. Não gasta nada. */
  async openChallenge(challengeId: string): Promise<OpenLoginChallenge | undefined> {
    const parsed = parseChallengeId(challengeId);
    const challenge = parsed ? await this.repository.findChallenge(parsed.userId, hashToken(parsed.token)) : null;
    const open = challenge && challenge.userId === parsed?.userId && !challenge.consumedAt
      && challenge.expiresAt.getTime() > this.clock.now().getTime() && challenge.attempts < TOTP_CHALLENGE_MAX_ATTEMPTS;
    return open ? { id: challenge.id, userId: challenge.userId, context: challenge.context } : undefined;
  }

  /** Soma um erro ao desafio e devolve quantas tentativas restam; sem nenhuma, o desafio acabou. */
  async failChallenge(challenge: OpenLoginChallenge): Promise<number> {
    const attempts = await this.repository.registerChallengeFailure(challenge.userId, challenge.id);
    if (attempts >= TOTP_CHALLENGE_MAX_ATTEMPTS) throw invalidChallenge();
    return TOTP_CHALLENGE_MAX_ATTEMPTS - attempts;
  }

  /** Gasta o desafio; quem chega depois com o mesmo recomeça o login. */
  async takeChallenge(challenge: OpenLoginChallenge): Promise<void> {
    if (!(await this.repository.consumeChallenge(challenge.userId, challenge.id, this.clock.now(), TOTP_CHALLENGE_MAX_ATTEMPTS))) {
      throw invalidChallenge();
    }
  }

  /**
   * Confere um código fora do login: mesma trava e mesmo gasto do código usado. Na recuperação de senha, só com o 2FA
   * ligado; na confirmação de identidade, os códigos da conta valem sozinhos.
   */
  async verifyCode(userId: string, code: string, options: { accountCodesAlone?: boolean; recoveryUsed?: TotpAfterWrite } = {}): Promise<'totp' | 'recovery_code'> {
    const { record, account } = await this.codeSources(userId);
    if (!record && !(options.accountCodesAlone && account?.codesHash.length)) {
      throw new TotpError('TOTP_NOT_ENABLED', 'A verificação em duas etapas não está ligada.');
    }
    this.assertNotLocked(record);
    this.assertNotLocked(account);
    const now = this.clock.now();
    const accepted = await this.acceptCode(userId, { record, account }, code, now, options.recoveryUsed);
    if (!accepted) {
      await this.registerFailure(userId, now);
      throw invalidCode();
    }
    await this.clearFailures(userId);
    return accepted;
  }

  /** De quem é o desafio, se ele ainda vale, e o que a pessoa já provou nele (senha ou Google). Não gasta nada. */
  async challengeOwner(challengeId: string): Promise<{ userId: string; method: TotpLoginContext['method'] } | undefined> {
    const open = await this.openChallenge(challengeId);
    return open && { userId: open.userId, method: open.context.method };
  }

  /** O 2FA, só se estiver ligado, e os códigos da conta. */
  private async codeSources(userId: string): Promise<CodeSources> {
    const [record, account] = await Promise.all([this.repository.find(userId), this.accountCodes.find(userId)]);
    return { record: record?.confirmedAt ? record : null, account };
  }

  private async acceptCode(userId: string, { record, account }: CodeSources, code: string, now: Date, onRecoveryUsed?: TotpAfterWrite): Promise<'totp' | 'recovery_code' | null> {
    const step = record && verifyTotp(this.decrypt(record), code, now.getTime(), { afterStep: record.lastUsedStep });
    if (step !== null) {
      return (await this.repository.advanceStep(userId, step)) ? 'totp' : null;
    }
    const hash = this.matchingRecoveryHash(record?.recoveryCodesHash, code);
    if (hash !== null && await this.repository.consumeRecoveryCode(userId, hash, onRecoveryUsed)) return 'recovery_code';
    const accountHash = this.matchingRecoveryHash(account?.codesHash, code);
    return accountHash !== null && await this.accountCodes.consume(userId, accountHash, onRecoveryUsed) ? 'recovery_code' : null;
  }

  private async registerFailure(userId: string, now: Date): Promise<void> {
    await this.repository.registerFailure(userId, now, TOTP_LOCK_POLICY);
    await this.accountCodes.registerFailure(userId, now, TOTP_LOCK_POLICY);
  }

  private async clearFailures(userId: string): Promise<void> {
    await this.repository.clearFailures(userId);
    await this.accountCodes.clearFailures(userId);
  }

  /** Hash do código de recuperação, se ele estiver na lista; senão `null`. */
  private matchingRecoveryHash(codesHash: string[] | undefined, code: string): string | null {
    const recovery = codesHash && normalizeRecoveryCode(code);
    if (!recovery) return null;
    const hash = this.hashRecoveryCode(recovery);
    return codesHash.some((stored) => safeEqualHex(stored, hash)) ? hash : null;
  }

  private hashRecoveryCodes(codes: string[]): string[] {
    return codes.map((item) => this.hashRecoveryCode(normalizeRecoveryCode(item)!));
  }

  private assertNotLocked(record: { lockedUntil: Date | null } | null): void {
    const now = this.clock.now().getTime();
    if (record?.lockedUntil && record.lockedUntil.getTime() > now) {
      const retryAfterSeconds = Math.ceil((record.lockedUntil.getTime() - now) / 1000);
      throw new TotpError(
        'TOTP_LOCKED',
        'Muitas tentativas com código errado. Espere alguns minutos e tente de novo.',
        { retryAfterSeconds },
      );
    }
  }

  private encrypt(userId: string, secretBase32: string): Buffer {
    const envelope = this.crypto.encrypt(secretBase32, encryptionContext(userId));
    return Buffer.from(JSON.stringify(envelope), 'utf8');
  }

  private decrypt(record: TotpRecord): Buffer {
    try {
      const envelope = JSON.parse(record.secretEncrypted.toString('utf8')) as EncryptedCredentialEnvelope;
      return base32Decode(this.crypto.decrypt(envelope, encryptionContext(record.userId)));
    } catch (error) {
      throw new TotpError(
        'TOTP_UNAVAILABLE',
        'Não foi possível conferir o código agora. Tente de novo em instantes.',
        {},
        { cause: error },
      );
    }
  }

  private hashRecoveryCode(normalized: string): string {
    return createHmac('sha256', this.recoveryKey).update(normalized, 'utf8').digest('hex');
  }
}

type CodeSources = { record: TotpRecord | null; account: AccountRecoveryCodesRecord | null };

export function newestMethod(record: TotpRecord | null, account: AccountRecoveryCodesRecord | null): Date | undefined {
  return latest([record?.confirmedAt, account?.codesHash.length ? account.generatedAt : null]);
}

/** A data mais recente; undefined: nenhuma. */
export function latest(dates: Array<Date | null | undefined>): Date | undefined {
  return dates.filter((date): date is Date => Boolean(date)).sort((left, right) => right.getTime() - left.getTime())[0];
}

function encryptionContext(userId: string) {
  return { tenantId: 'auth', companyId: 'user-totp', providerId: 'totp', connectionId: userId };
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function parseChallengeId(challengeId: unknown): { userId: string; token: string } | null {
  if (typeof challengeId !== 'string' || challengeId.length > 160) return null;
  const separator = challengeId.lastIndexOf('.');
  if (separator <= 0) return null;
  const userId = challengeId.slice(0, separator);
  const token = challengeId.slice(separator + 1);
  if (!USER_ID_PATTERN.test(userId) || !CHALLENGE_TOKEN_PATTERN.test(token)) return null;
  return { userId, token };
}

function assertUserId(userId: string): void {
  if (!USER_ID_PATTERN.test(userId)) throw new TotpError('TOTP_UNAVAILABLE', 'Usuário inválido para o desafio.');
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function invalidCode(details: Record<string, unknown> = {}): TotpError {
  return new TotpError('TOTP_CODE_INVALID', 'Código incorreto. Confira o aplicativo autenticador e tente de novo.', details);
}

function invalidChallenge(): TotpError {
  return new TotpError('TOTP_CHALLENGE_INVALID', 'Esta verificação expirou. Entre com sua senha de novo.');
}
