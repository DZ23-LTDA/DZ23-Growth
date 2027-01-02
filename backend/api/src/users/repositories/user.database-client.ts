import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { DatabaseClient } from '../../database/connection/client.js';
import type { UpdateUserProfileInput } from './user.repository.js';
import type { UserPersistenceClient, UserPersistenceRow } from './user.persistence.js';

type UserRpcRow = {
  id: string;
  email: string;
  name: string;
  status: string;
  avatar_url: string | null;
  phone: string | null;
  locale: string | null;
  timezone: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export class DrizzleUserPersistenceClient implements UserPersistenceClient {
  constructor(
    private readonly database: DatabaseService,
    private readonly client: DatabaseClient = database.getClient(),
  ) {}

  async findUserById(userId: string): Promise<UserPersistenceRow | undefined> {
    const result = await this.client.execute(sql`
      SELECT * FROM lookup_user_by_id(${userId})
    `);
    const row = result.rows[0] as UserRpcRow | undefined;
    return row ? userFromRpcRow(row) : undefined;
  }

  async findUsersByIds(userIds: readonly string[]): Promise<UserPersistenceRow[]> {
    const result = await this.client.execute(sql`
      SELECT found.* FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(userIds)}::jsonb) AS wanted(id)
       CROSS JOIN LATERAL lookup_user_by_id(wanted.id) AS found
    `);
    return (result.rows as UserRpcRow[]).map(userFromRpcRow);
  }

  async findUserByEmail(email: string): Promise<UserPersistenceRow | undefined> {
    const result = await this.client.execute(sql`
      SELECT * FROM lookup_user_by_email(${email})
    `);
    const row = result.rows[0] as UserRpcRow | undefined;
    return row ? userFromRpcRow(row) : undefined;
  }

  async insertUser(input: {
    email: string;
    name: string;
    status: UserPersistenceRow['status'];
  }): Promise<UserPersistenceRow> {
    if (input.status !== 'pending') {
      throw new Error('USER_CREATE_STATUS_UNSUPPORTED');
    }

    const userId = randomUUID();
    const result = await this.client.execute(sql`
      SELECT id FROM create_pending_user(
        ${userId}::uuid,
        ${input.email},
        ${input.name}
      )
    `);
    if (!result.rows[0]) {
      throw new Error('USER_CREATE_FAILED');
    }

    const created = await this.findUserById(userId);
    if (!created) {
      throw new Error('USER_CREATE_FAILED');
    }
    return created;
  }

  async updateUserStatus(input: { userId: string; status: UserPersistenceRow['status'] }): Promise<UserPersistenceRow | undefined> {
    if (input.status !== 'active') {
      throw new Error('USER_STATUS_TRANSITION_UNSUPPORTED');
    }

    const result = await this.client.execute(sql`
      SELECT id FROM activate_pending_user(${input.userId}::uuid)
    `);
    if (!result.rows[0]) {
      return undefined;
    }
    return this.findUserById(input.userId);
  }

  async updateUserProfile(input: UpdateUserProfileInput): Promise<UserPersistenceRow | undefined> {
    const result = await this.client.execute(sql`
      SELECT id FROM update_active_user_profile(
        ${input.userId}::uuid,
        ${input.displayName},
        ${input.phone ?? null},
        ${input.avatarUrl ?? null},
        ${input.locale},
        ${input.timezone}
      )
    `);
    if (!result.rows[0]) {
      return undefined;
    }
    return this.findUserById(input.userId);
  }
}

function userFromRpcRow(row: UserRpcRow): UserPersistenceRow {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.status,
    avatarUrl: row.avatar_url,
    phone: row.phone,
    locale: row.locale,
    timezone: row.timezone,
    createdAt: dateFromValue(row.created_at),
    updatedAt: dateFromValue(row.updated_at),
  };
}

function dateFromValue(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
