/**
 * FIX-O19 (T1): a rotina FEZ a rodada dela, mas terminou com algo para trás (um título que a conferência da liquidação não
 * conseguiu conferir, o cursor da emissão automática parado num evento com erro). Ela lança esta falha para a saúde das rotinas
 * contar (seguidas, a rotina aparece "degradada"), mas o worker MANTÉM a marca de frequência: a próxima tentativa vem no intervalo
 * normal da rotina (`everyMs`), não a cada tick — sem refazer cursor, reconferências e logs por título a cada minuto.
 *
 * Qualquer outro erro (banco fora, exceção comum) continua devolvendo a marca: a rodada seguinte tenta de novo.
 */
export class FinanceJobDegradedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'FinanceJobDegradedError';
  }
}

export function isFinanceJobDegraded(error: unknown): error is FinanceJobDegradedError {
  return error instanceof FinanceJobDegradedError;
}
