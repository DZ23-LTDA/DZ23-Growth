import { z } from 'zod';

export const internalSofiaForgetSchema = z.object({
  tenantId: z.string().min(1),
  scope: z.enum(['memory_document', 'customer', 'conversation', 'company', 'tenant', 'module']),
  documentId: z.string().min(1).optional(),
  companyId: z.string().min(1).optional(),
  customerId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  module: z.string().min(1).optional(),
  metadataKeys: z.array(z.string().min(1)).optional(),
  sensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']).optional(),
  explicitAllowTenantWide: z.boolean().optional(),
  physicalDeleteRequested: z.boolean().optional(),
  reason: z.string().max(240).optional(),
  idempotencyKey: z.string().min(1),
}).strict();

export type InternalSofiaForgetBody = z.infer<typeof internalSofiaForgetSchema>;

export const internalSofiaRouteSchema = z.object({
  provider: z.enum(['meta_whatsapp', 'evolution']),
  channelKey: z.string().min(1),
}).strict();

export const internalSofiaLogSchema = z.object({
  tenantId: z.string().min(1),
  companyId: z.string().min(1).optional(),
  project: z.string().min(1),
  contactWaId: z.string().min(1),
  direction: z.enum(['in', 'out']),
  messageId: z.string().min(1),
  messageType: z.string().min(1).default('text'),
  intent: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  provider: z.string().min(1).optional(),
  status: z.string().min(1).default('recorded'),
  latencyMs: z.number().int().min(0).optional(),
  rawEventHash: z.string().min(1).optional(),
  checkOnly: z.boolean().default(false),
}).strict();

export const internalSofiaQueueSchema = z.object({
  tenantId: z.string().min(1),
  companyId: z.string().min(1).optional(),
  project: z.string().min(1),
  contactWaId: z.string().min(1),
  contactName: z.string().min(1).optional(),
  messageId: z.string().min(1),
  messageText: z.string().max(4000).optional(),
  reason: z.enum(['sensitive_intent', 'low_confidence', 'outside_business_hours', 'error', 'manual_review']),
  intent: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(['pending', 'assigned', 'resolved', 'dismissed']).default('pending'),
}).strict();

export type InternalSofiaRouteBody = z.infer<typeof internalSofiaRouteSchema>;
export type InternalSofiaLogBody = z.infer<typeof internalSofiaLogSchema>;
export type InternalSofiaQueueBody = z.infer<typeof internalSofiaQueueSchema>;
