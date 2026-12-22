/**
 * FIX-F5-O4 (B2): o recorte de depósitos do inventário e da produção é OBRIGATÓRIO (sem ele, nada é visível). Nos testes do
 * serviço, quem age vê a empresa inteira só quando o teste diz isso explicitamente com este recorte.
 */
export const TODA_A_EMPRESA = Object.freeze({ visible: (_locationId: string): boolean => true });

/**
 * T-O14-01 (TRIAGEM-O14): a conclusão da transferência e da produção exige a conferência da contagem cega (`beforePost`). Nos
 * testes do serviço que não tratam da contagem, a ausência de conferência é dita EXPLICITAMENTE com este gancho vazio.
 */
export const SEM_CONFERENCIA_DA_CONTAGEM = Object.freeze({ beforePost: async (_tx: unknown, _touched: ReadonlyArray<{ locationId: string; productIds: string[] }>): Promise<void> => undefined });
/** O recorte da empresa inteira, sem conferência da contagem cega (conclusão da produção nos testes do serviço). */
export const TODA_A_EMPRESA_SEM_CONFERENCIA = Object.freeze({ ...TODA_A_EMPRESA, ...SEM_CONFERENCIA_DA_CONTAGEM });
