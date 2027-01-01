import { z } from 'zod';

import { refreshAttemptIdSchema } from '../../auth/public-auth.schemas.js';

export const internalAuthRefreshSchema = z.object({
  sessionId: z.string().trim().min(1),
  refreshToken: z.string().trim().min(1),
  attemptId: refreshAttemptIdSchema,
});

export type InternalAuthRefreshBody = z.infer<typeof internalAuthRefreshSchema>;
