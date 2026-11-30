export type UserStatus = 'active' | 'inactive' | 'suspended' | 'blocked' | 'pending';

export type UserProfile = {
  displayName?: string;
  firstName?: string;
  lastName?: string;
  avatarUrl?: string;
  phone?: string;
  locale?: string;
  timezone?: string;
};

export type User = {
  id: string;
  email: string;
  status: UserStatus;
  profile: UserProfile;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
};

export type UserContext = {
  userId: string;
  email: string;
  status: UserStatus;
  profile: UserProfile;
  user: User;
};

export type UserValidationCode =
  | 'USER_REQUIRED'
  | 'USER_NOT_FOUND'
  | 'USER_INACTIVE'
  | 'USER_SUSPENDED'
  | 'USER_BLOCKED'
  | 'USER_PENDING'
  | 'USER_EMAIL_REQUIRED'
  | 'USER_EMAIL_NOT_NORMALIZED'
  | 'USER_ID_MISMATCH';

export type UserValidationResult =
  | {
      valid: true;
      context: UserContext;
    }
  | {
      valid: false;
      code: UserValidationCode;
      message: string;
    };

export const userStatuses = [
  'active',
  'inactive',
  'suspended',
  'blocked',
  'pending',
] as const satisfies readonly UserStatus[];
