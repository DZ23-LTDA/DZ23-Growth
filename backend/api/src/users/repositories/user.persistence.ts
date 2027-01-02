import { normalizeUserEmail } from '../policies/index.js';
import { userStatuses } from '../context/index.js';

import type { User } from '../context/index.js';
import type {
  CreateUserInput,
  UpdateUserProfileInput,
  UpdateUserStatusInput,
  UserLookupByEmail,
  UserLookupById,
  UserRepository,
} from './user.repository.js';

export type UserPersistenceRow = {
  id: string;
  email: string;
  name: string;
  status: string;
  avatarUrl?: string | null;
  phone?: string | null;
  locale?: string | null;
  timezone?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export interface UserPersistenceClient {
  findUserById(userId: string): Promise<UserPersistenceRow | undefined>;
  findUsersByIds(userIds: readonly string[]): Promise<UserPersistenceRow[]>;
  findUserByEmail(email: string): Promise<UserPersistenceRow | undefined>;
  insertUser(input: CreateUserInput): Promise<UserPersistenceRow>;
  updateUserStatus(input: UpdateUserStatusInput): Promise<UserPersistenceRow | undefined>;
  updateUserProfile(input: UpdateUserProfileInput): Promise<UserPersistenceRow | undefined>;
}

export class UsersUnavailableError extends Error {
  readonly code = 'USERS_UNAVAILABLE';

  constructor(message = 'Users repository is unavailable.') {
    super(message);
    this.name = 'UsersUnavailableError';
  }
}

export class DrizzleUserRepository implements UserRepository {
  constructor(private readonly client: UserPersistenceClient) {}

  async getUserById(input: UserLookupById): Promise<User | undefined> {
    try {
      const row = await this.client.findUserById(input.userId);

      return row ? toUser(row) : undefined;
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }

  async getUsersByIds(userIds: readonly string[]): Promise<Map<string, User>> {
    const wanted = [...new Set(userIds)].filter((userId) => userId !== '');
    if (wanted.length === 0) return new Map();
    try {
      return new Map((await this.client.findUsersByIds(wanted)).map((row) => [row.id, toUser(row)]));
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }

  async getUserByEmail(input: UserLookupByEmail): Promise<User | undefined> {
    try {
      const row = await this.client.findUserByEmail(normalizeUserEmail(input.email));

      return row ? toUser(row) : undefined;
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }

  async createUser(input: CreateUserInput): Promise<User> {
    try {
      const row = await this.client.insertUser({
        ...input,
        email: normalizeUserEmail(input.email),
      });

      return toUser(row);
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }

  async updateUserStatus(input: UpdateUserStatusInput): Promise<User | undefined> {
    try {
      const row = await this.client.updateUserStatus(input);

      return row ? toUser(row) : undefined;
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }

  async updateUserProfile(input: UpdateUserProfileInput): Promise<User | undefined> {
    try {
      const row = await this.client.updateUserProfile(input);
      return row ? toUser(row) : undefined;
    } catch (error) {
      throw normalizeUsersError(error);
    }
  }
}

function toUser(row: UserPersistenceRow): User {
  const status = userStatuses.includes(row.status as User['status'])
    ? row.status as User['status']
    : 'inactive';

  return {
    id: row.id,
    email: normalizeUserEmail(row.email),
    status,
    profile: {
      displayName: row.name,
      ...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
      ...(row.phone ? { phone: row.phone } : {}),
      locale: row.locale ?? 'pt-BR',
      timezone: row.timezone ?? 'America/Sao_Paulo',
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function normalizeUsersError(error: unknown): Error {
  if (error instanceof UsersUnavailableError) {
    return error;
  }

  return new UsersUnavailableError();
}
