import { z } from 'zod';

export const internalCompanyContextParamsSchema = z.object({
  companyId: z.string().min(1),
}).strict();

export type InternalCompanyContextParams = z.infer<typeof internalCompanyContextParamsSchema>;
