/**
 * F5-D4: variáveis de ambiente da maquininha/TEF. Este módulo só DEFINE as regras; ligar no `config/env.ts` é junção do
 * coordenador (texto exato no relatório da D4), no mesmo molde da Focus (`focusEnvShape` + `checkFocusEnv`):
 *  - `TEF_PROVIDER=nenhum|simulador` (padrão `nenhum`: "pronto, aguardando credencial", 409 POS_TEF_NOT_CONNECTED);
 *    o provedor real entra aqui quando a dona escolher (PEND-82);
 *  - `TEF_SIMULATOR_URL` (padrão `http://127.0.0.1:4690`): só loopback, sem caminho.
 * Produção recusa o simulador (`TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION`), como todo simulador da F3/F4. Sem dependência de
 * `config/env.ts` (evita import circular): a checagem de loopback é a deste arquivo.
 */
import { z } from 'zod';

export const TEF_SIMULATOR_DEFAULT_PORT = 4690;
export const TEF_SIMULATOR_DEFAULT_URL = `http://127.0.0.1:${TEF_SIMULATOR_DEFAULT_PORT}`;
export const TEF_PROVIDERS = ['nenhum', 'simulador'] as const;
export type TefProviderSetting = (typeof TEF_PROVIDERS)[number];

/** Campos para o `envSchema` (espalhar no objeto do `z.object`). */
export const tefEnvShape = {
  TEF_PROVIDER: z.enum(TEF_PROVIDERS).default('nenhum'),
  TEF_SIMULATOR_URL: z.string().url().default(TEF_SIMULATOR_DEFAULT_URL),
};

export interface TefEnvValues {
  NODE_ENV?: string | undefined;
  TEF_PROVIDER?: TefProviderSetting | undefined;
  TEF_SIMULATOR_URL?: string | undefined;
}

export type TefEnvIssue = { path: 'TEF_PROVIDER' | 'TEF_SIMULATOR_URL'; message: string };

/** 127.0.0.1, localhost ou ::1, http, sem caminho, usuário ou senha. */
export function isTefSimulatorUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(host) && url.username === '' && url.password === ''
    && (url.pathname === '/' || url.pathname === '') && url.search === '' && url.hash === '';
}

export const TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION =
  'TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção a maquininha nunca usa o simulador (TEF_PROVIDER=nenhum até a dona escolher o provedor).';
export const TEF_SIMULATOR_REQUIRES_LOOPBACK_URL =
  'TEF_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador de TEF roda em http://127.0.0.1, localhost ou ::1, sem caminho.';

export function tefEnvIssues(value: TefEnvValues): TefEnvIssue[] {
  if ((value.TEF_PROVIDER ?? 'nenhum') !== 'simulador') return [];
  const issues: TefEnvIssue[] = [];
  if (value.NODE_ENV === 'production') issues.push({ path: 'TEF_PROVIDER', message: TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION });
  if (!isTefSimulatorUrl(value.TEF_SIMULATOR_URL ?? TEF_SIMULATOR_DEFAULT_URL)) issues.push({ path: 'TEF_SIMULATOR_URL', message: TEF_SIMULATOR_REQUIRES_LOOPBACK_URL });
  return issues;
}

/** Para o `superRefine` do `validatedEnvSchema`. */
export function checkTefEnv(value: TefEnvValues, context: z.RefinementCtx): void {
  for (const issue of tefEnvIssues(value)) context.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
}
