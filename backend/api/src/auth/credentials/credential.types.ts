import type { PasswordHash, PasswordVerifier } from '../password/index.js';

export const credentialStatuses = ['active', 'inactive', 'revoked', 'rotating'] as const;

export type CredentialStatus = typeof credentialStatuses[number];

export type UserCredential = {
  id: string;
  userId: string;
  passwordHash: PasswordHash;
  passwordAlgorithm: string;
  passwordVersion: number;
  status: CredentialStatus;
  createdAt: string;
  updatedAt: string;
  /** false: senha criada pelo convite, antes de a pessoa comprovar que o e-mail é dela. */
  emailVerified: boolean;
  rotatedAt?: string;
  lastVerifiedAt?: string;
};

export type PublicCredential = Omit<UserCredential, 'passwordHash'>;

export type SavePasswordHashInput = {
  userId: string;
  passwordHash: PasswordHash;
  passwordAlgorithm: string;
  passwordVersion: number;
  status?: CredentialStatus;
  /** Padrão: true. Só o aceite do convite grava false. */
  emailVerified?: boolean;
};

export type RotatePasswordHashInput = {
  userId: string;
  passwordHash: PasswordHash;
  passwordAlgorithm: string;
  passwordVersion: number;
  /** Sem o campo, a situação do e-mail fica como está. */
  emailVerified?: boolean;
  rotatedAt?: Date;
};

export type MarkCredentialVerifiedInput = {
  userId: string;
  verifiedAt?: Date;
};

export type VerifyCredentialPasswordInput = {
  userId: string;
  password: string;
  passwordVerifier: PasswordVerifier;
};

export type CredentialValidationResult =
  | {
      valid: true;
      credential: PublicCredential;
      needsRehash: boolean;
    }
  | {
      valid: false;
      code:
        | 'CREDENTIAL_NOT_FOUND'
        | 'CREDENTIAL_INACTIVE'
        | 'CREDENTIAL_REVOKED'
        | 'CREDENTIAL_ROTATING'
        | 'PASSWORD_INVALID'
        | 'PASSWORD_HASH_INVALID'
        | 'CREDENTIALS_UNAVAILABLE';
      message: string;
    };

export interface CredentialRepository {
  getByUserId(userId: string): Promise<UserCredential | undefined>;
  savePasswordHash(input: SavePasswordHashInput): Promise<UserCredential>;
  /** Só cria: devolve undefined, sem mudar nada, se a pessoa já tem credencial. */
  createPasswordHash(input: SavePasswordHashInput): Promise<UserCredential | undefined>;
  /** A senha deixa de valer; a pessoa cria outra pela recuperação. O e-mail fica comprovado. */
  retirePassword(userId: string): Promise<void>;
  markVerified(input: MarkCredentialVerifiedInput): Promise<UserCredential | undefined>;
  rotatePasswordHash(input: RotatePasswordHashInput): Promise<UserCredential>;
}
