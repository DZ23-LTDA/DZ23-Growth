import { z } from 'zod';

export const whatsappOutboundProviderSchema = z.enum(['meta_whatsapp', 'evolution']);

export const sendWhatsAppTestMessageSchema = z.object({
  provider: whatsappOutboundProviderSchema.optional(),
  channelKey: z.string().trim().min(1).max(160).optional(),
  to: z.string().trim().min(8).max(32),
  text: z.string().trim().max(1000).default(''),
  mediaAssetId: z.string().uuid().optional(),
}).strict().superRefine((value, context) => {
  if (!value.text && !value.mediaAssetId) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Text or media asset is required.' });
  }
});

export type SendWhatsAppTestMessageBody = z.infer<typeof sendWhatsAppTestMessageSchema>;
