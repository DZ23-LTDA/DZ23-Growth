import type { DatabaseTransaction } from '../../database/index.js';

/**
 * F1-D3: roda na MESMA transação da escrita do 2FA (no Postgres, a de `withCredentialUserId`),
 * só quando a escrita mudou algo; erro aqui desfaz a escrita. Em memória, sem transação e antes de
 * aplicar a mudança. É por onde a trilha de auditoria grava auth.totp.*.
 */
export type TotpAfterWrite = (transaction?: DatabaseTransaction) => Promise<void>;

/** F1-D3: ganchos de auditoria das operações do 2FA (o serviço não conhece a trilha). */
export type TotpAudit = {
  enabled?: TotpAfterWrite;
  disabled?: TotpAfterWrite;
  /** Código de recuperação consumido; no login, com o contexto do desafio (empresa do login). */
  recoveryUsed?: (transaction: DatabaseTransaction | undefined, context?: TotpLoginContext) => Promise<void>;
};

/*
 * F1-E3: tipos da verificação em duas etapas. O segredo só existe cifrado (`secretEncrypted`) e
 * os códigos de recuperação só como hash (`recoveryCodesHash`).
 */

export type TotpRecord = {
  userId: string;
  secretEncrypted: Buffer;
  confirmedAt: Date | null;
  recoveryCodesHash: string[];
  /** Último passo TOTP aceito: o mesmo código não entra duas vezes. */
  lastUsedStep: number | null;
  /** Quando a pessoa mostrou pela última vez que controla o segundo fator, com o aplicativo ou com um código de recuperação. */
  lastUsedAt: Date | null;
  failedAttempts: number;
  lockedUntil: Date | null;
};

/** O que o login já provou antes do segundo fator; vira a sessão quando o código confere. */
export type TotpLoginContext = {
  method: 'password' | 'google' | 'passkey';
  /**
   * CHAVE-1: login aberto com chave de acesso. A chave é conferida de novo quando a sessão nasce. `tenant`: falta
   * escolher a empresa (a assinatura já foi conferida); `proof`: a chave não confirmou a pessoa e falta um segundo passo;
   * `key`: a senha veio primeiro e falta a chave (`id` ainda vazio).
   */
  passkey?: { id: string; userVerified: boolean; awaiting: 'tenant' | 'proof' | 'key' };
  user: { userId: string; name: string; status: string };
  tenantId: string;
  companyIds: string[];
  allowedBusinessUnitIds: string[];
  role: string;
  allowedRoles: string[];
  effectiveRole: string;
  /** Situação da senha quando a pessoa a comprovou: se mudar até a sessão nascer, o login recomeça. */
  credential?: string;
  metadata: { deviceId?: string; deviceName?: string; ipHash?: string; userAgentHash?: string };
};

export type TotpChallengeRecord = {
  id: string;
  userId: string;
  tokenHash: string;
  context: TotpLoginContext;
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
};

export type TotpLockPolicy = { lockAfter: number; lockMs: number };

export interface TotpRepository {
  find(userId: string): Promise<TotpRecord | null>;
  /** Grava (ou troca) o segredo pendente. `false` se o usuário já tem 2FA confirmado. */
  savePending(userId: string, secretEncrypted: Buffer, now: Date): Promise<boolean>;
  /** Liga o 2FA (só se ainda pendente) com os hashes dos códigos e o passo usado na confirmação. */
  confirm(userId: string, input: { recoveryCodesHash: string[]; step: number; now: Date }, afterWrite?: TotpAfterWrite): Promise<boolean>;
  /** Desliga: apaga o 2FA e os desafios (numa transação só, com o `afterWrite`). */
  remove(userId: string, afterWrite?: TotpAfterWrite): Promise<void>;
  /** Esvazia a lista de códigos e devolve os que ainda valiam. */
  takeRecoveryCodes(userId: string): Promise<string[]>;
  /** Avança o último passo aceito, só se `step` for maior (atômico contra replay concorrente). */
  advanceStep(userId: string, step: number): Promise<boolean>;
  /** Remove o hash da lista, só se estiver lá (atômico: um código vale uma vez). */
  consumeRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<boolean>;
  /**
   * F1-FIX7 item 7: desliga o 2FA com um código de recuperação numa transação só: apaga o 2FA e os
   * desafios só se o código ainda estiver na lista, e roda o `afterWrite` junto. `false` = código
   * já gasto ou 2FA já desligado (nada muda); senão, os códigos que sobraram.
   */
  removeWithRecoveryCode(userId: string, codeHash: string, afterWrite?: TotpAfterWrite): Promise<string[] | false>;
  registerFailure(userId: string, now: Date, policy: TotpLockPolicy): Promise<void>;
  clearFailures(userId: string): Promise<void>;
  createChallenge(record: Omit<TotpChallengeRecord, 'attempts' | 'consumedAt'>): Promise<void>;
  findChallenge(userId: string, tokenHash: string): Promise<TotpChallengeRecord | null>;
  /** Soma uma tentativa errada e devolve o total. */
  registerChallengeFailure(userId: string, challengeId: string): Promise<number>;
  /** Consome o desafio, só se ainda válido (não consumido, não expirado, abaixo do limite). */
  consumeChallenge(userId: string, challengeId: string, now: Date, maxAttempts: number): Promise<boolean>;
  /** A senha mudou: o login que esperava o código com a senha antiga recomeça. */
  cancelChallenges(userId: string): Promise<void>;
}

export type TotpStatus = {
  enabled: boolean;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
};

export type TotpErrorCode =
  | 'TOTP_CODE_INVALID'
  | 'TOTP_CHALLENGE_INVALID'
  | 'TOTP_LOCKED'
  | 'TOTP_ALREADY_ENABLED'
  | 'TOTP_NOT_ENABLED'
  | 'TOTP_SETUP_REQUIRED'
  | 'TOTP_UNAVAILABLE';

export class TotpError extends Error {
  constructor(
    readonly code: TotpErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TotpError';
  }
}
