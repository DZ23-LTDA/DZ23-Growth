/** F7-K2: os corpos que a tela manda. */
import { z } from 'zod';

import { CONNECTION_CHOICES } from './types.js';

const cents = z.number().int().min(0).max(100_000_000_000);
const count = z.number().int().min(0).max(100_000);
const pairs = z.array(z.string().max(60)).max(200).describe('Pares grupo.area, como "vender_cobrar.vendas". A lista das opções vem no GET.');

/** Uma das três escolhas, ou marcadas uma a uma em `allowed`. */
export const connectionChoiceBody = z.object({ choice: z.enum(CONNECTION_CHOICES).optional(), allowed: pairs.optional() }).strict()
  .refine((body) => (body.choice === undefined) !== (body.allowed === undefined), 'Informe a escolha ou a lista de funções, uma das duas.');

export const permissionsBody = z.object({
  choice: z.enum(CONNECTION_CHOICES).optional(), allowed: pairs.optional(),
  catalogVersion: z.number().int().min(1).optional().describe('A versão mostrada na tela. Mandar a atual liga as novidades dos grupos já marcados.'),
  limits: z.object({
    perActionCents: cents.optional(), perDayCents: cents.optional(), invoicesPerDay: count.optional(), messagesPerDay: count.optional(), deletionsPerDay: count.optional(),
    bulkItems: z.number().int().min(1).max(1_000).optional(),
  }).strict().optional().describe('Só dono ou administrador.'),
}).strict()
  .refine((body) => body.choice === undefined || body.allowed === undefined, 'Informe a escolha ou a lista de funções, não as duas.')
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Informe o que mudar.');

export const companySettingsBody = z.object({ mcpEnabled: z.boolean().optional(), dayCents: cents.optional() }).strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Informe o que mudar.');

export type ConnectionChoiceInput = z.infer<typeof connectionChoiceBody>;
export type PermissionsInput = z.infer<typeof permissionsBody>;
export type CompanySettingsInput = z.infer<typeof companySettingsBody>;
