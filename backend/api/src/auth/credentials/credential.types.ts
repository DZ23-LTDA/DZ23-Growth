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
};

export type RotatePasswordHashInput = {
  userId: string;
  passwordHash: PasswordHash;
  passwordAlgorithm: string;
  passwordVersion: number;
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
  markVerified(input: MarkCredentialVerifiedInput): Promise<UserCredential | undefined>;
  rotatePasswordHash(input: RotatePasswordHashInput): Promise<UserCredential>;
}
