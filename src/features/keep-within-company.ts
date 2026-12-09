/**
 * `placeholderData` das listas: mantém a página anterior só dentro da MESMA empresa.
 * Toda chave de consulta das features leva a empresa na 2ª posição (`[recurso, companyId, ...]`); ao trocar de
 * empresa o dado da anterior não aparece nem por um instante (FIX-TELAS1 item 11, estendido na FIX-TELAS2 item 4).
 */
export function keepWithinCompany(companyId: string) {
  return (previousData: unknown, previousQuery: { queryKey: readonly unknown[] } | undefined): never =>
    (previousQuery?.queryKey[1] === companyId ? previousData : undefined) as never;
}
