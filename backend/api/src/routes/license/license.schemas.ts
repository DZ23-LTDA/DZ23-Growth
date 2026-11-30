import { z } from 'zod';

export const licenseQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
}).strict();

export const checkFeatureSchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  featureKey: z.string().trim().min(1),
}).strict();

export type LicenseQuery = z.infer<typeof licenseQuerySchema>;
export type CheckFeatureBody = z.infer<typeof checkFeatureSchema>;
