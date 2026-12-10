import { z } from 'zod';

import { BRANCH_SUBTYPES, BUSINESS_BRANCHES, BUSINESS_SUBTYPES } from '../../../../shared/src/business-branch.js';
import { isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { formatCnpj, normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { MENU_MODULE_ID_PATTERN, MENU_PINNED_MAX, isMenuModuleId, normalizeMenuPinned } from '../../../../shared/src/menu-modules.js';

import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';

/** Subtipos de cada ramo: fonte única em backend/shared (F1-FIX3 item 8); reexportada aqui. */
export { BRANCH_SUBTYPES };

export function subtypeBelongsToBranch(branch: BusinessBranch | undefined, subtype: BusinessSubtype): boolean {
  return branch !== undefined && BRANCH_SUBTYPES[branch].includes(subtype);
}

/**
 * F1-FIX1: CNPJ numérico ou alfanumérico (IN RFB 2.229/2024), com dígitos verificadores, pela
 * regra única de backend/shared. Aceita com ou sem máscara e em minúsculas; grava sempre com a
 * máscara padrão `00.000.000/0000-00` (letras em maiúsculas). Usado no cadastro e no onboarding.
 */
export const cnpjFieldSchema = z.string().trim().max(32).transform((value, context) => {
  const normalized = normalizeCnpj(value);
  if (!normalized) {
    context.addIssue({ code: 'custom', message: 'CNPJ inválido. Confira os 14 caracteres e os dois dígitos finais.' });
    return z.NEVER;
  }
  return formatCnpj(normalized);
});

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
  cnpj: z.literal('').or(cnpjFieldSchema).optional(),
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
  // Ramo (F1-A4). A data de confirmação é do servidor; CNAEs secundários e estado do primeiro uso
  // não entram por este PATCH.
  businessBranch: z.enum(BUSINESS_BRANCHES).optional(),
  businessSubtype: z.enum(BUSINESS_SUBTYPES).nullable().optional(),
  branchSource: z.enum(['cnae', 'manual']).optional(),
  // F3-FUSO: fuso de negócio da empresa (IANA Área/Lugar). Muda "hoje", atraso e a régua; vai para a trilha.
  businessTimezone: z.string().trim().max(64)
    .refine(isBusinessTimeZone, { message: 'Fuso horário inválido. Use o nome IANA, por exemplo America/Manaus ou America/Rio_Branco.' }).optional(),
  // F3-FIX10: itens fixados no menu principal (ids de módulo conhecidos, até 25; repetidos somem). Lista vazia desfixa tudo.
  menuPinned: z.array(z.string().regex(MENU_MODULE_ID_PATTERN).refine(isMenuModuleId, { message: 'Módulo desconhecido para fixar no menu.' }))
    .max(MENU_PINNED_MAX).transform((ids) => normalizeMenuPinned(ids)).optional(),
}).strict().refine(
  (patch) => patch.branchSource === undefined || patch.businessBranch !== undefined,
  { message: 'branchSource exige businessBranch.', path: ['branchSource'] },
);

export const companySettingsParamsSchema = z.object({
  id: z.string().min(1),
});

export function normalizeCompanySettingsPatch(value: unknown) {
  const parsed = companySettingsPatchSchema.parse(value);

  return Object.fromEntries(
    Object.entries(parsed).map(([key, child]) => [key, child === '' ? undefined : child]),
  );
}
