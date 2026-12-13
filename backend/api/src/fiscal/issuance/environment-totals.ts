/**
 * FIX-CODEX-O6 (D1, D2): totais fiscais nunca somam ambientes diferentes (simulação, homologação e produção). Quem soma
 * escolhe UM ambiente: o pedido pela tela, ou — sem pedido — o mais real entre os que têm documento nos filtros
 * (produção > homologação > simulação). A resposta diz qual ambiente foi somado e quais ficaram de fora.
 */

import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';

/** Do mais real ao menos real. */
export const ENVIRONMENTS_BY_REALITY: readonly FiscalEnvironment[] = ['producao', 'homologacao', 'simulacao'];

/** Ambiente dos totais: o pedido, ou o mais real presente; `null` = nenhum documento nos filtros (e nada pedido). */
export function totalsEnvironment(requested: FiscalEnvironment | undefined, present: Iterable<FiscalEnvironment>): FiscalEnvironment | null {
  if (requested) return requested;
  const found = new Set(present);
  return ENVIRONMENTS_BY_REALITY.find((environment) => found.has(environment)) ?? null;
}

/** Ambientes com documento nos filtros que NÃO entraram nos totais (do mais real ao menos real). */
export function otherEnvironments(chosen: FiscalEnvironment | null, present: Iterable<FiscalEnvironment>): FiscalEnvironment[] {
  const found = new Set(present);
  return ENVIRONMENTS_BY_REALITY.filter((environment) => environment !== chosen && found.has(environment));
}
