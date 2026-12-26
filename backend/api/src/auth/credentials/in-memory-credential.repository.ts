import { randomUUID } from 'node:crypto';

import type {
  CredentialRepository,
  MarkCredentialVerifiedInput,
  RotatePasswordHashInput,
  SavePasswordHashInput,
  UserCredential,
} from './credential.types.js';

export type InMemoryCredentialRepositoryData = {
  credentials?: UserCredential[];
};

export class InMemoryCredentialRepository implements CredentialRepository {
  private readonly credentials: UserCredential[];

  constructor(data: InMemoryCredentialRepositoryData = {}) {
    this.credentials = [...(data.credentials ?? [])];
  }

  async getByUserId(userId: string): Promise<UserCredential | undefined> {
    return this.credentials.find((credential) => credential.userId === userId);
  }

  async savePasswordHash(input: SavePasswordHashInput): Promise<UserCredential> {
    const now = new Date().toISOString();
    const existingIndex = this.credentials.findIndex((credential) => credential.userId === input.userId);
    const existing = existingIndex >= 0 ? this.credentials[existingIndex] : undefined;
    const credential: UserCredential = {
      id: existing?.id ?? randomUUID(),
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: input.status ?? 'active',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      emailVerified: input.emailVerified ?? true,
      ...(existing?.rotatedAt ? { rotatedAt: existing.rotatedAt } : {}),
      ...(existing?.lastVerifiedAt ? { lastVerifiedAt: existing.lastVerifiedAt } : {}),
    };

    if (existingIndex >= 0) {
      this.credentials[existingIndex] = credential;
    } else {
      this.credentials.push(credential);
    }

    return credential;
  }

  async createPasswordHash(input: SavePasswordHashInput): Promise<UserCredential | undefined> {
    if (this.credentials.some((credential) => credential.userId === input.userId)) {
      return undefined;
    }

    return this.savePasswordHash(input);
  }

  async retirePassword(userId: string): Promise<void> {
    const existing = await this.getByUserId(userId);
    if (existing) {
      this.replace({ ...existing, status: 'revoked', emailVerified: true, updatedAt: new Date().toISOString() });
    }
  }

  async markVerified(input: MarkCredentialVerifiedInput): Promise<UserCredential | undefined> {
    const existing = await this.getByUserId(input.userId);
    if (!existing) {
      return undefined;
    }

    const updated: UserCredential = {
      ...existing,
      lastVerifiedAt: (input.verifiedAt ?? new Date()).toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.replace(updated);

    return updated;
  }

  async rotatePasswordHash(input: RotatePasswordHashInput): Promise<UserCredential> {
    const existing = await this.getByUserId(input.userId);
    const rotatedAt = input.rotatedAt ?? new Date();
    const updated = await this.savePasswordHash({
      userId: input.userId,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm,
      passwordVersion: input.passwordVersion,
      status: 'active',
      emailVerified: input.emailVerified ?? existing?.emailVerified ?? true,
    });

    const { lastVerifiedAt: _lastVerifiedAt, ...updatedWithoutVerification } = updated;
    const credential: UserCredential = {
      ...updatedWithoutVerification,
      id: existing?.id ?? updated.id,
      createdAt: existing?.createdAt ?? updated.createdAt,
      rotatedAt: rotatedAt.toISOString(),
    };
    this.replace(credential);

    return credential;
  }

  private replace(credential: UserCredential): void {
    const index = this.credentials.findIndex((entry) => entry.userId === credential.userId);
    if (index >= 0) {
      this.credentials[index] = credential;
    }
  }
}
