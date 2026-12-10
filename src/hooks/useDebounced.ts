import { useEffect, useState } from "react";

function isEmptyText(value: unknown): boolean {
  return value === "";
}

/**
 * Valor que só muda depois de `ms` milissegundos sem digitação.
 *
 * Texto vazio (campo limpo, resultado escolhido) entra NA HORA, sem timer: limpar a busca já mostra a
 * lista completa e não sobra atualização atrasada que chegue depois, fora do act, no meio de outra
 * coisa (F3 FLAKY-ACT-RAIZ: o timer de 250 ms caía durante o axe.run dos testes com CPU carregada).
 */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  // Ajuste durante a renderização (padrão do React para estado derivado): o React refaz esta
  // renderização antes de confirmar, então quem usa o hook já recebe o vazio nesta mesma passada.
  if (isEmptyText(value) && !Object.is(debounced, value)) setDebounced(value);
  useEffect(() => {
    // Sem mudança, sem timer (montagem, ou voltar ao texto que já vale): nada de atualização à toa.
    if (isEmptyText(value) || Object.is(value, debounced)) return undefined;
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms, debounced]);
  return debounced;
}
