import { z } from 'zod';

export const inventoryCompanyQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  productId: z.string().trim().uuid().optional(),
  businessUnitId: z.string().trim().uuid().optional(),
}).strict();

export const inventoryMovementBodySchema = z.object({
  productId: z.string().trim().uuid(),
  businessUnitId: z.string().trim().uuid().optional(),
  type: z.enum(['entrada', 'saida', 'ajuste']),
  quantity: z.coerce.number().finite().gt(0).max(1_000_000_000),
  reason: z.string().trim().max(500).optional(),
}).strict();
