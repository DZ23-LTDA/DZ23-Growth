/**
 * Ruling R-F4-18 (FIX-O8 item 3; adendo à ADR-0006, `docs/adr/ADR-0006-contrato-f3-f4-fiscal-financeiro.md`): qual ambiente
 * da nota gera EFEITO FINANCEIRO (título, abatimento, retenção, vínculo com a liquidação).
 *
 *   producao     → gera (a nota vale).
 *   simulacao    → gera FORA DE PRODUÇÃO: é como o DZ23 opera sem a credencial real do emissor (o fluxo inteiro precisa
 *                  funcionar ponta a ponta). FIX-O9 (item 4): com o processo em produção (`NODE_ENV=production`), NUNCA gera e
 *                  registra log de erro — a subida de produção já recusa todo simulador fiscal (`loadEnv`:
 *                  FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION / OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION; e o registro de
 *                  emissores), então uma nota `simulacao` em produção é dado que não devia existir (defesa em profundidade).
 *   homologacao  → NUNCA gera: é o teste junto à SEFAZ/prefeitura, sem valor fiscal; não pode mexer no dinheiro da empresa.
 *   outro valor  → não gera (falha fechada: ambiente desconhecido nunca vira dinheiro).
 *
 * Regra ÚNICA, usada pelos três caminhos: a devolução que abate no financeiro (`events/returns/return-origin.ts`), a retenção e o
 * vínculo nota × liquidação (`settlement/settlement-link.service.ts` e o espelho em memória) e a conta a pagar da nota recebida
 * (`received/payable-suggestion.service.ts`; o ambiente é a coluna `environment` da própria nota recebida, gravada pelo emissor
 * que a entregou). O SQL do vínculo (`settlement-link.repository.ts`) filtra o mesmo conjunto no banco
 * (`financialEffectEnvironments()`).
 */

import pino from 'pino';

import { processNodeEnv } from '../../config/env.js';
import { createLoggerOptions } from '../../core/logger.js';

import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';

export const FINANCIAL_EFFECT_ENVIRONMENTS = ['producao', 'simulacao'] as const satisfies readonly FiscalEnvironment[];

const inProduction = (): boolean => processNodeEnv() === 'production';

let errorLogger: pino.Logger | undefined;

/** Quem registra a nota de simulação vista em produção (log de erro estruturado; substituível em teste). */
export const financialEffectGuard = {
  report(event: { event: 'fiscal_simulation_in_production'; environment: string }): void {
    errorLogger ??= pino(createLoggerOptions({ LOG_LEVEL: 'error', NODE_ENV: 'production', SERVICE_NAME: 'dz23-fiscal' }));
    errorLogger.error(event, 'nota fiscal de simulação em produção: nenhum efeito financeiro foi gerado (o simulador nunca roda em produção)');
  },
};

/** Ambientes que geram efeito financeiro AGORA (em produção, só `producao`). */
export function financialEffectEnvironments(): FiscalEnvironment[] {
  return inProduction() ? ['producao'] : [...FINANCIAL_EFFECT_ENVIRONMENTS];
}

/** `true` se a nota deste ambiente gera efeito financeiro (R-F4-18, com a trava de produção do FIX-O9). */
export function generatesFinancialEffect(environment: string | null | undefined): boolean {
  if (environment === 'simulacao' && inProduction()) {
    financialEffectGuard.report({ event: 'fiscal_simulation_in_production', environment });
    return false;
  }
  return (FINANCIAL_EFFECT_ENVIRONMENTS as readonly string[]).includes(environment ?? '');
}
