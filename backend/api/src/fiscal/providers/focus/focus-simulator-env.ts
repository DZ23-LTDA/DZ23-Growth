/**
 * F4-D2: variáveis de ambiente da Focus NFe para o simulador e o aviso (webhook). Este módulo só DEFINE as
 * regras; ligar no `config/env.ts` é junção do coordenador (texto exato no relatório da D2):
 *  - `FISCAL_SIMULATOR=off|on` (padrão `off`): liga o simulador fiscal local (Focus na porta 4670);
 *  - `FOCUS_NFE_SIMULATOR_URL` (padrão `http://127.0.0.1:4670`): só loopback;
 *  - `FOCUS_NFE_WEBHOOK_AUTH`: segredo do cabeçalho do aviso (≥ 32 caracteres), opcional;
 *  - `FOCUS_NFE_WEBHOOK_HEADER`: nome do cabeçalho (padrão `authorization`), opcional.
 * Produção recusa o simulador (`FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION`), como todo simulador da F3.
 * Sem dependência de `config/env.ts` (evita import circular): a checagem de loopback é a do cliente Focus.
 */

import { z } from 'zod';

import { isFocusSimulatorUrl } from '../../../fiscal-focus/focus-nfe.client.js';
import { FOCUS_WEBHOOK_MIN_SECRET_LENGTH } from './focus-webhook.js';

export const FOCUS_SIMULATOR_DEFAULT_PORT = 4670;
export const FOCUS_SIMULATOR_DEFAULT_URL = `http://127.0.0.1:${FOCUS_SIMULATOR_DEFAULT_PORT}`;

/** Campos para o `envSchema` (espalhar no objeto do `z.object`). */
export const focusEnvShape = {
  FISCAL_SIMULATOR: z.enum(['off', 'on']).default('off'),
  FOCUS_NFE_SIMULATOR_URL: z.string().url().default(FOCUS_SIMULATOR_DEFAULT_URL),
  // Vazio = não configurado (os arquivos .env*.example listam a chave sem valor).
  FOCUS_NFE_WEBHOOK_AUTH: z.preprocess((value) => (value === '' ? undefined : value), z.string().min(FOCUS_WEBHOOK_MIN_SECRET_LENGTH).optional()),
  FOCUS_NFE_WEBHOOK_HEADER: z.preprocess((value) => (value === '' ? undefined : value), z.string().regex(/^[A-Za-z0-9-]{1,64}$/u).optional()),
};

export interface FocusEnvValues {
  NODE_ENV: string;
  FISCAL_SIMULATOR: 'off' | 'on';
  FOCUS_NFE_SIMULATOR_URL: string;
}

/** Para o `superRefine` do `validatedEnvSchema`. */
export function checkFocusEnv(value: FocusEnvValues, context: z.RefinementCtx): void {
  if (value.FISCAL_SIMULATOR !== 'on') return;
  if (value.NODE_ENV === 'production') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['FISCAL_SIMULATOR'],
      message: 'FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção a emissão de notas nunca usa o simulador (FISCAL_SIMULATOR=off).',
    });
  }
  if (!isFocusSimulatorUrl(value.FOCUS_NFE_SIMULATOR_URL)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['FOCUS_NFE_SIMULATOR_URL'],
      message: 'FISCAL_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador da Focus NFe roda em http://127.0.0.1, localhost ou ::1, sem caminho.',
    });
  }
}
