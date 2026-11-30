import { z } from 'zod';

export const platformOwnerEnvSchema = z.object({
  PLATFORM_OWNER_EMAIL: z.string().trim().email().transform((value) => value.toLowerCase()),
  PLATFORM_OWNER_NAME: z.string().trim().min(2).max(120),
  PLATFORM_OWNER_PASSWORD: z.string().min(1),
  PLATFORM_TENANT_NAME: z.string().trim().min(2).max(120),
  PLATFORM_TENANT_SLUG: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/u),
  PLATFORM_COMPANY_NAME: z.string().trim().min(2).max(120),
  PLATFORM_COMPANY_SLUG: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/u),
  PLATFORM_OWNER_CREATE_CONFIRM: z.string().optional(),
  NODE_ENV: z.string().default('development'),
});

export type PlatformOwnerEnv = z.infer<typeof platformOwnerEnvSchema>;

export function parsePlatformOwnerEnv(env: NodeJS.ProcessEnv): PlatformOwnerEnv {
  return platformOwnerEnvSchema.parse(env);
}
