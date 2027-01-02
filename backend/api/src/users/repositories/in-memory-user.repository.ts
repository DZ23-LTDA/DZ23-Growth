import { normalizeUserEmail } from '../policies/index.js';

import type { User } from '../context/index.js';
import type {
  CreateUserInput,
  UpdateUserProfileInput,
  UserLookupByEmail,
  UserLookupById,
  UserRepository,
} from './user.repository.js';

export type InMemoryUserRepositoryData = {
  users?: User[];
};

export class InMemoryUserRepository implements UserRepository {
  private readonly users: User[];

  constructor(data: InMemoryUserRepositoryData = {}) {
    this.users = data.users ?? [];
  }

  async getUserById(input: UserLookupById): Promise<User | undefined> {
    return this.users.find((user) => user.id === input.userId);
  }

  async getUsersByIds(userIds: readonly string[]): Promise<Map<string, User>> {
    return new Map(this.users.filter((user) => userIds.includes(user.id)).map((user) => [user.id, user]));
  }

  async getUserByEmail(input: UserLookupByEmail): Promise<User | undefined> {
    const normalizedEmail = normalizeUserEmail(input.email);

    return this.users.find((user) => normalizeUserEmail(user.email) === normalizedEmail);
  }

  async createUser(input: CreateUserInput): Promise<User> {
    const now = new Date().toISOString();
    const user: User = {
      id: `user-${this.users.length + 1}`,
      email: normalizeUserEmail(input.email),
      status: input.status,
      profile: {
        displayName: input.name,
      },
      createdAt: now,
      updatedAt: now,
    };

    this.users.push(user);

    return user;
  }

  async updateUserStatus(input: { userId: string; status: User['status'] }): Promise<User | undefined> {
    const user = await this.getUserById(input);
    if (!user) {
      return undefined;
    }

    const updated: User = {
      ...user,
      status: input.status,
      updatedAt: new Date().toISOString(),
    };
    const index = this.users.findIndex((entry) => entry.id === user.id);
    this.users[index] = updated;

    return updated;
  }

  async updateUserProfile(input: UpdateUserProfileInput): Promise<User | undefined> {
    const user = await this.getUserById(input);
    if (!user) return undefined;
    const updated: User = {
      ...user,
      profile: {
        displayName: input.displayName,
        ...(input.phone ? { phone: input.phone } : {}),
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        locale: input.locale,
        timezone: input.timezone,
      },
      updatedAt: new Date().toISOString(),
    };
    this.users[this.users.findIndex((entry) => entry.id === user.id)] = updated;
    return updated;
  }
}
