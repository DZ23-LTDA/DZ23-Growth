import { describe, expect, it, vi } from 'vitest';

import { InMemoryAccountFlowRepository } from '../api/src/auth/account-flows/in-memory-account-flow.repository.js';

describe('InMemoryAccountFlowRepository OTP ordering', () => {
  it('treats the most recently inserted challenge as latest when timestamps tie', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-04T04:00:00.000Z'));

    try {
      const repository = new InMemoryAccountFlowRepository();
      const input = {
        emailHash: 'email-hash',
        purpose: 'login',
        maxAttempts: 5,
        expiresAt: new Date('2026-09-04T04:10:00.000Z'),
      };

      await repository.createOtpChallenge({ ...input, otpHash: 'first-hash' });
      await repository.createOtpChallenge({ ...input, otpHash: 'second-hash' });

      await expect(repository.getLatestOtpChallenge({
        emailHash: input.emailHash,
        purpose: input.purpose,
      })).resolves.toMatchObject({ otpHash: 'second-hash' });
    } finally {
      vi.useRealTimers();
    }
  });
});
