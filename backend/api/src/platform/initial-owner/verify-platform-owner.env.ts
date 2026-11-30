import { z } from 'zod';

export const verifyPlatformOwnerEnvSchema = z.object({
  PLATFORM_OWNER_EMAIL: z.string().trim().email().transform((value) => value.toLowerCase()),
  PLATFORM_TENANT_SLUG: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/u),
  PLATFORM_COMPANY_SLUG: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/u),
});

export type VerifyPlatformOwnerEnv = z.infer<typeof verifyPlatformOwnerEnvSchema>;

export function parseVerifyPlatformOwnerEnv(env: NodeJS.ProcessEnv): VerifyPlatformOwnerEnv {
  return verifyPlatformOwnerEnvSchema.parse(env);
}
