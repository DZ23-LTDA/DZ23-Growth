import type { User } from '../context/index.js';

export type UserLookupById = {
  userId: string;
};

export type UserLookupByEmail = {
  email: string;
};

export type CreateUserInput = {
  email: string;
  name: string;
  status: 'active' | 'inactive' | 'suspended' | 'blocked' | 'pending';
};

export type UpdateUserStatusInput = UserLookupById & {
  status: CreateUserInput['status'];
};

export type UpdateUserProfileInput = UserLookupById & {
  displayName: string;
  phone?: string;
  avatarUrl?: string | null;
  locale: 'pt-BR' | 'en-US' | 'es-ES';
  timezone: string;
};

export interface UserRepository {
  getUserById(input: UserLookupById): Promise<User | undefined>;
  /** As pessoas pedidas que existem, pelo id, numa leitura só (listas e nomes nunca consultam pessoa por pessoa). */
  getUsersByIds(userIds: readonly string[]): Promise<Map<string, User>>;
  getUserByEmail(input: UserLookupByEmail): Promise<User | undefined>;
  createUser(input: CreateUserInput): Promise<User>;
  updateUserStatus(input: UpdateUserStatusInput): Promise<User | undefined>;
  updateUserProfile(input: UpdateUserProfileInput): Promise<User | undefined>;
}
