import { z } from 'zod';

const optionalText = z.string().trim().max(240).optional();
const optionalLongText = z.string().trim().max(500).optional();

const serviceSettingsSchema = z.object({
  hours: z.record(z.string().regex(/^[0-6]$/u), z.object({ enabled: z.boolean(), from: z.string().regex(/^\d{2}:\d{2}$/u), to: z.string().regex(/^\d{2}:\d{2}$/u) }).strict()),
  timezone: z.string().trim().min(1).max(80),
  autoAssign: z.enum(['off', 'round-robin', 'least-busy', 'sector']),
  queueOrder: z.enum(['recent', 'fifo', 'priority', 'sla']),
  sla: z.record(z.string().min(1).max(80), z.number().int().min(1).max(100_800)),
  awayMessage: z.string().trim().max(2_000),
  autoReplyOutside: z.boolean(),
  autoReplyFirstContact: z.boolean(),
  firstContactMessage: z.string().trim().max(2_000),
  sectors: z.array(z.object({ id: z.string().min(1).max(80), name: z.string().trim().min(1).max(120), memberIds: z.array(z.string().min(1).max(160)).max(500), channels: z.array(z.enum(['WhatsApp', 'Chat'])).max(2) }).strict()).max(100),
  channels: z.array(z.object({ channel: z.enum(['WhatsApp', 'Chat']), enabled: z.boolean(), sectorId: z.string().max(80).nullable() }).strict()).max(2),
  density: z.enum(['cozy', 'compact']),
  showPreview: z.boolean(),
  showSlaBadges: z.boolean(),
  macros: z.array(z.object({ id: z.string().min(1).max(80), title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(4_000) }).strict()).max(200),
}).strict();

export const companySettingsPatchSchema = z.object({
  cnpj: z.string().trim().regex(/^(?:\d{14}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})$/u).optional().or(z.literal('')),
  legalName: optionalText,
  tradeName: optionalText,
  stateRegistration: optionalText,
  municipalRegistration: optionalText,
  taxRegime: z.enum(['simples_nacional', 'lucro_presumido', 'lucro_real', 'mei', 'imune_isenta']).optional().or(z.literal('')),
  legalNature: optionalText,
  cnae: optionalText,
  registrationStatus: optionalText,
  segment: optionalText,
  phone: optionalText,
  email: z.string().trim().email().max(240).optional().or(z.literal('')),
  website: z.string().trim().url().max(240).optional().or(z.literal('')),
  address: optionalLongText,
  addressNumber: optionalText,
  complement: optionalText,
  neighborhood: optionalText,
  postalCode: z.string().trim().regex(/^\d{8}$/u).optional().or(z.literal('')),
  city: optionalText,
  municipalityCode: z.string().trim().regex(/^\d{7}$/u).optional().or(z.literal('')),
  state: optionalText,
  country: optionalText,
  businessHours: optionalLongText,
  whatsappOutboundProvider: z.enum(['meta_whatsapp', 'evolution']).optional(),
  fiscalProvider: z.enum(['focus_nfe']).optional(),
  inboxMode: z.enum(['sofia', 'human', 'hybrid']).optional(),
  serviceSettings: serviceSettingsSchema.optional(),
}).strict();

export const companySettingsParamsSchema = z.object({
  id: z.string().min(1),
});

export function normalizeCompanySettingsPatch(value: unknown) {
  const parsed = companySettingsPatchSchema.parse(value);

  return Object.fromEntries(
    Object.entries(parsed).map(([key, child]) => [key, child === '' ? undefined : child]),
  );
}
