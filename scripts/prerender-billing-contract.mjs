const EXPECTED_PLAN_COUNT = 4;

function occurrences(text, literal) {
  return text.split(literal).length - 1;
}

/**
 * Impede que o build transforme falha ou latência da API em indisponibilidade
 * comercial gravada no HTML inicial. A hidratação consulta a API normalmente.
 *
 * Vale para toda página com a tabela de planos: a home e, desde a F1-B5, a
 * página própria de preços (`/precos`). O rótulo nomeia a página na falha.
 */
export function assertDeterministicHomeBillingHtml(html, rotulo = 'Home') {
  const loadingCount = occurrences(html, 'Carregando planos');
  const pendingCount = occurrences(html, 'Consultando disponibilidade dos planos.');
  const unavailableCount = occurrences(html, 'Pagamento indisponível');

  if (unavailableCount > 0) {
    throw new Error(
      `${rotulo} pré-renderizada contém ${unavailableCount} ocorrência(s) de Pagamento indisponível.`,
    );
  }

  if (loadingCount !== EXPECTED_PLAN_COUNT || pendingCount !== EXPECTED_PLAN_COUNT) {
    throw new Error(
      `${rotulo} pré-renderizada não preservou o estado neutro dos quatro planos: `
      + `Carregando planos=${loadingCount}, consulta pendente=${pendingCount}.`,
    );
  }

  if (html.includes('__DZ23_PRERENDER_CAPTURE__')) {
    throw new Error('A marca efêmera do pré-render vazou para o HTML público.');
  }

  return { loadingCount, pendingCount, unavailableCount };
}
