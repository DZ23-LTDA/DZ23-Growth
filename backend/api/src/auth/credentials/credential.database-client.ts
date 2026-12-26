import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { userCredentials } from './credential.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { UserCredentialRow } from './credential.schema.js';
import type {
  CredentialPersistenceClient,
  CredentialPersistenceRow,
} from './credential.persistence.js';
import type {
  MarkCredentialVerifiedInput,
  RotatePasswordHashInput,
  SavePasswordHashInput,
} from './credential.types.js';

type WhereExecutor<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): WhereExecutor<TRow>;
};

type SelectBuilder = {
  from(table: typeof userCredentials): SelectFromBuilder<UserCredentialRow>;
};

type ReturningExecutor<TRow> = {
  returning(): {
    execute(): Promise<TRow[]>;
  };
};

type InsertBuilder = {
  values(value: Record<string, unknown>): {
    onConflictDoUpdate(value: {
      target: unknown;
      set: Record<string, unknown>;
    }): ReturningExecutor<UserCredentialRow>;
    onConflictDoNothing(value: { target: unknown }): ReturningExecutor<UserCredentialRow>;
  };
};

type UpdateBuilder = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor<UserCredentialRow>;
  };
};

type DrizzleCredentialClient = {
  select(): SelectBuilder;
  insert(table: typeof userCredentials): InsertBuilder;
  update(table: typeof userCredentials): UpdateBuilder;
};

export class DrizzleCredentialPersistenceClient implements CredentialPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async findByUserId(userId: string): Promise<CredentialPersistenceRow | undefined> {
    const rows = await this.database.withCredentialUserId(userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .select()
        .from(userCredentials)
        .where(eq(userCredentials.userId, userId))
        .execute()
    ));

    return rows[0] ? credentialFromRow(rows[0]) : undefined;
  }

  async upsertPasswordHash(input: SavePasswordHashInput): Promise<CredentialPersistenceRow> {
    const now = new Date();
    const rows = await this.database.withCredentialUserId(input.userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .insert(userCredentials)
        .values({
          id: randomUUID(),
          userId: input.userId,
          passwordHash: input.passwordHash,
          passwordAlgorithm: input.passwordAlgorithm,
          passwordVersion: input.passwordVersion,
          status: input.status ?? 'active',
          emailVerified: input.emailVerified ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: userCredentials.userId,
          set: {
            passwordHash: input.passwordHash,
            passwordAlgorithm: input.passwordAlgorithm,
            passwordVersion: input.passwordVersion,
            status: input.status ?? 'active',
            emailVerified: input.emailVerified ?? true,
            updatedAt: now,
          },
        })
        .returning()
        .execute()
    ));

    if (!rows[0]) {
      throw new Error('CREDENTIALS_WRITE_FAILED');
    }

    return credentialFromRow(rows[0]);
  }

  async insertPasswordHash(input: SavePasswordHashInput): Promise<CredentialPersistenceRow | undefined> {
    const now = new Date();
    const rows = await this.database.withCredentialUserId(input.userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .insert(userCredentials)
        .values({
          id: randomUUID(),
          userId: input.userId,
          passwordHash: input.passwordHash,
          passwordAlgorithm: input.passwordAlgorithm,
          passwordVersion: input.passwordVersion,
          status: input.status ?? 'active',
          emailVerified: input.emailVerified ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: userCredentials.userId })
        .returning()
        .execute()
    ));

    return rows[0] ? credentialFromRow(rows[0]) : undefined;
  }

  async retirePassword(userId: string): Promise<void> {
    await this.database.withCredentialUserId(userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .update(userCredentials)
        .set({ status: 'revoked', emailVerified: true, updatedAt: new Date() })
        .where(eq(userCredentials.userId, userId))
        .returning()
        .execute()
    ));
  }

  async markVerified(input: MarkCredentialVerifiedInput): Promise<CredentialPersistenceRow | undefined> {
    const now = new Date();
    const rows = await this.database.withCredentialUserId(input.userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .update(userCredentials)
        .set({
          lastVerifiedAt: input.verifiedAt ?? now,
          updatedAt: now,
        })
        .where(eq(userCredentials.userId, input.userId))
        .returning()
        .execute()
    ));

    return rows[0] ? credentialFromRow(rows[0]) : undefined;
  }

  async rotatePasswordHash(input: RotatePasswordHashInput): Promise<CredentialPersistenceRow> {
    const now = new Date();
    const rows = await this.database.withCredentialUserId(input.userId, async (client) => (
      (client as unknown as DrizzleCredentialClient)
        .update(userCredentials)
        .set({
          passwordHash: input.passwordHash,
          passwordAlgorithm: input.passwordAlgorithm,
          passwordVersion: input.passwordVersion,
          status: 'active',
          rotatedAt: input.rotatedAt ?? now,
          lastVerifiedAt: null,
          ...(input.emailVerified === undefined ? {} : { emailVerified: input.emailVerified }),
          updatedAt: now,
        })
        .where(eq(userCredentials.userId, input.userId))
        .returning()
        .execute()
    ));

    if (!rows[0]) {
      throw new Error('CREDENTIALS_ROTATE_FAILED');
    }

    return credentialFromRow(rows[0]);
  }
}

function credentialFromRow(row: UserCredentialRow): CredentialPersistenceRow {
  return {
    id: row.id,
    userId: row.userId,
    passwordHash: row.passwordHash,
    passwordAlgorithm: row.passwordAlgorithm,
    passwordVersion: row.passwordVersion,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    emailVerified: row.emailVerified,
    rotatedAt: row.rotatedAt,
    lastVerifiedAt: row.lastVerifiedAt,
  };
}
