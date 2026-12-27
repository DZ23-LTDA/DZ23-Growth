/** Limite do plano na tela: nulo ou negativo (UNLIMITED na matriz) = ilimitado. */
export function formatLimitValue(value: number | null): string {
  return value === null || value < 0 ? "Ilimitado" : value.toLocaleString("pt-BR");
}
