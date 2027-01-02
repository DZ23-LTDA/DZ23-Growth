import { UserPolicy, normalizeUserEmail } from '../policies/index.js';

import type { User, UserValidationResult } from '../context/index.js';
import type { UpdateUserProfileInput, UserHealthStatus, UserRepository, UserRepositoryFactory } from '../repositories/index.js';

export type ValidateUserActiveInput = {
  userId?: string;
  email?: string;
  tokenUserId?: string;
};

export class UsersService {
  constructor(
    private readonly source: UserRepository | UserRepositoryFactory,
    private readonly policy = new UserPolicy(),
  ) {}

  async getUserById(userId: string): Promise<User | undefined> {
    return (await this.repository()).getUserById({ userId });
  }

  async getUsersByIds(userIds: readonly string[]): Promise<Map<string, User>> {
    return (await this.repository()).getUsersByIds(userIds);
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    return (await this.repository()).getUserByEmail({ email: normalizeUserEmail(email) });
  }

  async findOrCreatePendingUser(input: { email: string; name: string }): Promise<User> {
    const email = normalizeUserEmail(input.email);
    const existing = await this.getUserByEmail(email);
    if (existing) {
      return existing;
    }

    return (await this.repository()).createUser({
      email,
      name: input.name,
      status: 'pending',
    });
  }

  async activatePendingUser(userId: string): Promise<User | undefined> {
    const user = await this.getUserById(userId);
    if (!user) {
      return undefined;
    }

    if (user.status === 'active') {
      return user;
    }

    if (user.status !== 'pending') {
      return undefined;
    }

    return (await this.repository()).updateUserStatus({
      userId,
      status: 'active',
    });
  }

  async updateProfile(input: UpdateUserProfileInput): Promise<User | undefined> {
    return (await this.repository()).updateUserProfile(input);
  }

  async validateUserActive(input: ValidateUserActiveInput): Promise<UserValidationResult> {
    const user = await this.resolveUser(input);

    return this.policy.validateActive({
      user,
      ...(input.tokenUserId ? { tokenUserId: input.tokenUserId } : {}),
    });
  }

  async buildUserContext(input: ValidateUserActiveInput): Promise<UserValidationResult> {
    return this.validateUserActive(input);
  }

  async health(): Promise<UserHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private resolvedRepository?: UserRepository;

  /**
   * Resolved once, then reused.
   *
   * Every call used to go through the factory, and the factory pings the
   * database with `select 1` to decide which repository to hand back. That
   * doubled the round trips of every business operation in the product — on the
   * authentication path, of every authenticated request — to answer a question
   * the very next query would have answered by failing.
   *
   * Only success is memoised: caching an unavailable repository would keep the
   * service broken after the database recovered.
   */
  private async repository(): Promise<UserRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      const created = await this.source.create();
      if (created.health.status === 'unavailable') {
        return created.repository;
      }
      this.resolvedRepository = created.repository;

      return this.resolvedRepository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }

  private async resolveUser(input: ValidateUserActiveInput): Promise<User | undefined> {
    if (input.userId) {
      return this.getUserById(input.userId);
    }

    if (input.email) {
      return this.getUserByEmail(input.email);
    }

    return undefined;
  }
}
