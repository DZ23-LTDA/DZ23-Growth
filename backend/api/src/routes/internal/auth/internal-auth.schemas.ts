import { z } from 'zod';

export const internalAuthRefreshSchema = z.object({
  sessionId: z.string().trim().min(1),
  refreshToken: z.string().trim().min(1),
});

export type InternalAuthRefreshBody = z.infer<typeof internalAuthRefreshSchema>;
