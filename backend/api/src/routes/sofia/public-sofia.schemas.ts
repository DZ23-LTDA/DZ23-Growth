import { z } from 'zod';

const mediaSchema = z.object({
  id: z.string().min(1).optional(),
  url: z.string().url().optional(),
  mimeType: z.string().min(1).optional(),
  sha256: z.string().min(1).optional(),
  caption: z.string().min(1).optional(),
  filename: z.string().min(1).optional(),
  voice: z.boolean().optional(),
}).optional();

const conversationHistorySchema = z.array(z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(2000),
})).max(12).optional();

export const authenticatedSofiaMessageSchema = z.object({
  channelKey: z.string().min(1).optional(),
  contactId: z.string().min(1).optional(),
  contactName: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  type: z.enum(['text', 'audio', 'image', 'document']).default('text'),
  text: z.string().max(8000).optional(),
  history: conversationHistorySchema,
  media: mediaSchema,
});

export const publicApiSofiaMessageSchema = authenticatedSofiaMessageSchema.extend({
  channelKey: z.string().min(1),
  contactId: z.string().min(1),
});

export type AuthenticatedSofiaMessageBody = z.infer<typeof authenticatedSofiaMessageSchema>;
export type PublicApiSofiaMessageBody = z.infer<typeof publicApiSofiaMessageSchema>;
