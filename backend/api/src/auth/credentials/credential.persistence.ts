import type { PasswordHash } from '../password/index.js';
import type {
  CredentialRepository,
  CredentialStatus,
  MarkCredentialVerifiedInput,
  RotatePasswordHashInput,
  SavePasswordHashInput,
  UserCredential,
} from './credential.types.js';

export type CredentialPersistenceRow = {
  id: string;
  userId: string;
  passwordHash: string;
  passwordAlgorithm: string;
  passwordVersion: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  emailVerified?: boolean;
  rotatedAt?: Date | null;
  lastVerifiedAt?: Date | null;
};

export interface CredentialPersistenceClient {
  findByUserId(userId: string): Promise<CredentialPersistenceRow | undefined>;
  upsertPasswordHash(input: SavePasswordHashInput): Promise<CredentialPersistenceRow>;
  insertPasswordHash(input: SavePasswordHashInput): Promise<CredentialPersistenceRow | undefined>;
  retirePassword(userId: string): Promise<void>;
  markVerified(input: MarkCredentialVerifiedInput): Promise<CredentialPersistenceRow | undefined>;
  rotatePasswordHash(input: RotatePasswordHashInput): Promise<CredentialPersistenceRow>;
}

export class CredentialsUnavailableError extends Error {
  readonly code = 'CREDENTIALS_UNAVAILABLE';

  constructor(message = 'Credentials repository is unavailable.') {
    super(message);
    this.name = 'CredentialsUnavailableError';
  }
}

export class DrizzleCredentialRepository implements CredentialRepository {
  constructor(private readonly client: CredentialPersistenceClient) {}

  async getByUserId(userId: string): Promise<UserCredential | undefined> {
    try {
      const row = await this.client.findByUserId(userId);

      return row ? toCredential(row) : undefined;
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }

  async savePasswordHash(input: SavePasswordHashInput): Promise<UserCredential> {
    try {
      return toCredential(await this.client.upsertPasswordHash(input));
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }

  async createPasswordHash(input: SavePasswordHashInput): Promise<UserCredential | undefined> {
    try {
      const row = await this.client.insertPasswordHash(input);

      return row ? toCredential(row) : undefined;
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }

  async retirePassword(userId: string): Promise<void> {
    try {
      await this.client.retirePassword(userId);
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }

  async markVerified(input: MarkCredentialVerifiedInput): Promise<UserCredential | undefined> {
    try {
      const row = await this.client.markVerified(input);

      return row ? toCredential(row) : undefined;
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }

  async rotatePasswordHash(input: RotatePasswordHashInput): Promise<UserCredential> {
    try {
      return toCredential(await this.client.rotatePasswordHash(input));
    } catch (error) {
      throw normalizeCredentialError(error);
    }
  }
}

function toCredential(row: CredentialPersistenceRow): UserCredential {
  return {
    id: row.id,
    userId: row.userId,
    passwordHash: row.passwordHash as PasswordHash,
    passwordAlgorithm: row.passwordAlgorithm,
    passwordVersion: row.passwordVersion,
    status: normalizeStatus(row.status),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    emailVerified: row.emailVerified ?? true,
    ...(row.rotatedAt ? { rotatedAt: row.rotatedAt.toISOString() } : {}),
    ...(row.lastVerifiedAt ? { lastVerifiedAt: row.lastVerifiedAt.toISOString() } : {}),
  };
}

function normalizeStatus(status: string): CredentialStatus {
  if (status === 'active' || status === 'inactive' || status === 'revoked' || status === 'rotating') {
    return status;
  }

  return 'inactive';
}

function normalizeCredentialError(error: unknown): Error {
  if (error instanceof CredentialsUnavailableError) {
    return error;
  }

  return new CredentialsUnavailableError();
}
