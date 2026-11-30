const EXPECTED_PLAN_COUNT = 4;

function occurrences(text, literal) {
  return text.split(literal).length - 1;
}

/**
 * Impede que o build transforme falha ou latência da API em indisponibilidade
 * comercial gravada no HTML inicial. A hidratação consulta a API normalmente.
 */
export function assertDeterministicHomeBillingHtml(html) {
  const loadingCount = occurrences(html, 'Carregando planos');
  const pendingCount = occurrences(html, 'Consultando disponibilidade dos planos.');
  const unavailableCount = occurrences(html, 'Pagamento indisponível');

  if (unavailableCount > 0) {
    throw new Error(
      `Home pré-renderizada contém ${unavailableCount} ocorrência(s) de Pagamento indisponível.`,
    );
  }

  if (loadingCount !== EXPECTED_PLAN_COUNT || pendingCount !== EXPECTED_PLAN_COUNT) {
    throw new Error(
      'Home pré-renderizada não preservou o estado neutro dos quatro planos: '
      + `Carregando planos=${loadingCount}, consulta pendente=${pendingCount}.`,
    );
  }

  if (html.includes('__DZ23_PRERENDER_CAPTURE__')) {
    throw new Error('A marca efêmera do pré-render vazou para o HTML público.');
  }

  return { loadingCount, pendingCount, unavailableCount };
}
