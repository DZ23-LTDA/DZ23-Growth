import { z } from 'zod';

export const workspaceRecordParamsSchema = z.object({
  resource: z.string().trim().min(1),
});

export const workspaceRecordIdParamsSchema = workspaceRecordParamsSchema.extend({
  id: z.string().trim().uuid(),
});

export const workspaceRecordListQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  companyId: z.string().trim().min(1).optional(),
});

export const workspaceRecordWriteQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
});

export const workspaceRecordBulkMutationSchema = z.object({
  operation: z.enum(['complete', 'delete']),
  ids: z.array(z.string().trim().uuid()).min(1).max(100),
}).strict().superRefine(({ ids }, context) => {
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ids'], message: 'Task identifiers must be unique.' });
  }
});

export type WorkspaceRecordParams = z.infer<typeof workspaceRecordParamsSchema>;
export type WorkspaceRecordIdParams = z.infer<typeof workspaceRecordIdParamsSchema>;
export type WorkspaceRecordListQuery = z.infer<typeof workspaceRecordListQuerySchema>;
export type WorkspaceRecordWriteQuery = z.infer<typeof workspaceRecordWriteQuerySchema>;
export type WorkspaceRecordBulkMutation = z.infer<typeof workspaceRecordBulkMutationSchema>;
