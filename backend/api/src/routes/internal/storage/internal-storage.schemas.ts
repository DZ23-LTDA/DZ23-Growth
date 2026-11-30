import { z } from 'zod';

export const internalStorageUploadSchema = z.object({
  tenantId: z.string().min(1),
  companyId: z.string().min(1),
  module: z.enum(['documents', 'avatars', 'logos', 'contracts', 'attachments']),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().positive(),
  objectBodyRef: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict();

export type InternalStorageUploadBody = z.infer<typeof internalStorageUploadSchema>;
