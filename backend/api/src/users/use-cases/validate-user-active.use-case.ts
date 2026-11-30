import type { UserValidationResult } from '../context/index.js';
import type { UsersService, ValidateUserActiveInput } from '../services/index.js';

export class ValidateUserActiveUseCase {
  constructor(private readonly users: UsersService) {}

  async execute(input: ValidateUserActiveInput): Promise<UserValidationResult> {
    return this.users.validateUserActive(input);
  }
}

