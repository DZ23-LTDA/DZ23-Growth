import { z } from 'zod';
import { businessTypeIds } from '../../operational-onboarding/index.js';
import { cnpjFieldSchema } from '../../companies/settings/company-settings.validation.js';

export const completeBillingOnboardingSchema = z.object({
  token: z.string().trim().min(32).max(512),
  password: z.string().min(12).max(256),
}).strict();

export type CompleteBillingOnboardingBody = z.infer<typeof completeBillingOnboardingSchema>;

export const completeProfileOnboardingSchema = z.object({}).strict();
export type CompleteProfileOnboardingBody = z.infer<typeof completeProfileOnboardingSchema>;

const moduleName = z.enum([
  'CRM',
  'WhatsApp',
  'Agenda',
  'Financeiro',
  'Produtos',
  'Estoque',
  'PDV',
  'Automações',
  'Sofia IA',
]);

export const completeOperationalOnboardingSchema = z.object({
  companyName: z.string().trim().min(2).max(160),
  businessType: z.enum(businessTypeIds).default('servicos_e_comercio'),
  settings: z.object({
    // F1-FIX1: mesma regra de CNPJ do cadastro da empresa (numérico ou alfanumérico, com DV).
    cnpj: z.literal('').or(cnpjFieldSchema).optional(),
    segment: z.string().trim().max(120).optional(),
    phone: z.string().trim().max(40).optional(),
    website: z.string().trim().url().max(500).optional(),
    address: z.string().trim().max(500).optional(),
    businessHours: z.string().trim().max(200).optional(),
  }).strict(),
  requestedModules: z.array(moduleName).max(9).transform((items) => [...new Set(items)]),
  wantsSofia: z.boolean(),
  skill: z.string().trim().max(120).optional(),
  offeringDescription: z.string().trim().max(500).default(''),
  teamSize: z.enum(['solo', '2-5', '6-20', '21-50', '51+']).default('solo'),
  // F0-B7 (DEC-44): só os canais de atendimento da v1.
  channels: z.array(z.enum(['WhatsApp', 'Chat'])).max(2).transform((items) => [...new Set(items)]).default([]),
  billingMethods: z.array(z.enum(['PIX', 'Boleto', 'Cartão', 'Dinheiro', 'Transferência', 'Assinatura'])).max(6).transform((items) => [...new Set(items)]).default([]),
  attendance: z.enum(['sofia', 'humano', 'hibrido']),
  hours: z.string().trim().min(1).max(200),
  deploymentPlanId: z.string().regex(/^dp_[a-f0-9]{24}$/).optional(),
}).strict();
export type CompleteOperationalOnboardingBody = z.infer<typeof completeOperationalOnboardingSchema>;
