/**
 * R-F7-60: o que a situação da empresa e da conta faz com o acesso dos aplicativos. Suspensão volta, então só BLOQUEIA; o que foi
 * encerrado derruba a autorização. Falha fechado: sem linha, ou com situação que o sistema não conhece, bloqueia sem derrubar.
 * Em teste ou com pagamento atrasado a conta continua em uso: quem corta por plano é a licença, com aviso próprio.
 */
import type { OAuthRevocationReason } from './types.js';

/** `undefined` = não há linha no banco. */
export interface ScopeSituation {
  company: string | undefined;
  account: string | undefined;
}

export type OAuthDenial =
  /** Derruba a autorização: voltar atrás exige autorizar de novo. */
  | { ends: true; reason: Extract<OAuthRevocationReason, 'pessoa_sem_acesso' | 'empresa_encerrada' | 'conta_encerrada'> }
  /** Só recusa enquanto durar. */
  | { ends: false; reason: 'empresa_suspensa' | 'conta_suspensa' | 'empresa_desconhecida' | 'conta_desconhecida' };

const COMPANY_IN_USE = new Set(['active']);
const ACCOUNT_IN_USE = new Set(['active', 'trial', 'past_due']);
const COMPANY_ENDED = new Set(['archived', 'inactive']);
const ACCOUNT_ENDED = new Set(['inactive']);

/** `null` = em uso. Encerrada vem antes de suspensa: é a que não volta. */
export function scopeDenial({ company, account }: ScopeSituation): OAuthDenial | null {
  if (company !== undefined && COMPANY_ENDED.has(company)) return { ends: true, reason: 'empresa_encerrada' };
  if (account !== undefined && ACCOUNT_ENDED.has(account)) return { ends: true, reason: 'conta_encerrada' };
  if (company === undefined || !COMPANY_IN_USE.has(company)) return { ends: false, reason: company === 'suspended' ? 'empresa_suspensa' : 'empresa_desconhecida' };
  if (account === undefined || !ACCOUNT_IN_USE.has(account)) return { ends: false, reason: account === 'suspended' ? 'conta_suspensa' : 'conta_desconhecida' };
  return null;
}
