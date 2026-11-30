import { createHash } from 'node:crypto';

export function hashAuthAttemptValue(value: string): string {
  return createHash('sha256')
    .update(normalizeHashInput(value))
    .digest('hex');
}

export function normalizeHashInput(value: string): string {
  return value.trim().toLowerCase();
}
