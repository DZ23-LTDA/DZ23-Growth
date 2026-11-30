import { z } from 'zod';

const metadataValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const metadataSchema = z.record(z.string(), metadataValueSchema);

export const internalAiMemoryIndexSchema = z.object({
  tenantId: z.string().min(1),
  companyId: z.string().min(1).optional(),
  module: z.string().min(1),
  content: z.string().min(1),
  metadata: metadataSchema.optional(),
  sensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']).optional(),
  allowRestricted: z.boolean().optional(),
  id: z.string().min(1).optional(),
}).strict();

export const internalAiMemorySearchSchema = z.object({
  tenantId: z.string().min(1),
  companyId: z.string().min(1).optional(),
  module: z.string().min(1),
  query: z.string().min(1),
  topK: z.number().int().positive().optional(),
  scoreThreshold: z.number().min(0).max(1).optional(),
}).strict();

export type InternalAiMemoryIndexBody = z.infer<typeof internalAiMemoryIndexSchema>;
export type InternalAiMemorySearchBody = z.infer<typeof internalAiMemorySearchSchema>;
