/**
 * F4-FIX-O15 (item 6 da auditoria da M9): a leitura das capacidades do emissor (`/v2/capacidades`) falha FECHADA — papel da
 * DC-e "pendente", RNTRC "não configurado" —, mas o log precisa separar "emissor fora do ar" de "não declarado". Para isso só
 * o CÓDIGO do erro vai ao aviso: nunca a mensagem, o corpo ou a credencial.
 */
export function capabilityErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,60}$/u.test(error.name) ? error.name : 'UNKNOWN';
}

/**
 * F4-FIX-O16 (item 1): a leitura das capacidades do emissor que FALHA (fora do ar, roteador que recusa) não é "não declarado":
 * os leitores devolvem `EMITTER_UNAVAILABLE`. Continua falha fechada (bloqueia como "não declarado"), mas com mensagem própria
 * ("não foi possível confirmar agora; tente de novo em instantes; nada foi enviado").
 */
export const EMITTER_UNAVAILABLE = 'unavailable' as const;
export type EmitterUnavailable = typeof EMITTER_UNAVAILABLE;
/** O que o emissor declarou: sim, não, ou não foi possível perguntar agora. */
export type EmitterDeclaration = boolean | EmitterUnavailable;
