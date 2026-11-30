import { z } from 'zod';

export const loginInputSchema = z.object({
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
  password: z.string().min(1),
  passwordHash: z.string().min(1).optional(),
  tenantSlug: z.string().trim().min(1).max(80).regex(/^[a-z0-9-]+$/u).optional(),
  companySlug: z.string().trim().min(1).max(80).regex(/^[a-z0-9-]+$/u).optional(),
}).strict();

export type LoginInputSchema = z.infer<typeof loginInputSchema>;
