/**
 * Chaves do `localStorage` do Caixa neste aparelho (F5-D7). Módulo sem importações de propósito: a tela (`PosPage`) e o apoio
 * dos e2e (`e2e/helpers/owner-session.ts`, lido também por `scripts/lib/rotas-principais.mjs`) usam a MESMA função, então mudar o
 * formato aqui muda os dois juntos (F5-J2, triagem T4 da auditoria da J1). O formato já está gravado nos aparelhos: trocar exige migração.
 */
export const posTerminalStorageKey = (companyId: string) => `dz23-pdv:terminal:${companyId}`;

/** Último turno de cada terminal (o cartão "Último turno deste caixa" e as abas Vendas do turno e Turno leem daqui). */
export const posLastShiftStorageKey = (companyId: string, terminalId: string) => `dz23-pdv:ultimo-turno:${companyId}:${terminalId}`;
