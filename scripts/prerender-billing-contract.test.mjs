import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDeterministicHomeBillingHtml } from './prerender-billing-contract.mjs';

const loadingPlan = '<div>Carregando planos</div><p>Consultando disponibilidade dos planos.</p>';

test('accepts the deterministic neutral state for all four plans', () => {
  assert.deepEqual(
    assertDeterministicHomeBillingHtml(`<main>${loadingPlan.repeat(4)}</main>`),
    { loadingCount: 4, pendingCount: 4, unavailableCount: 0 },
  );
});

test('rejects an unavailable payment state captured in the public HTML', () => {
  assert.throws(
    () => assertDeterministicHomeBillingHtml(`${loadingPlan.repeat(4)}<div>Pagamento indisponível</div>`),
    /Pagamento indisponível/u,
  );
});

test('rejects incomplete placeholders and a serialized capture marker', () => {
  assert.throws(
    () => assertDeterministicHomeBillingHtml(loadingPlan.repeat(3)),
    /quatro planos/u,
  );
  assert.throws(
    () => assertDeterministicHomeBillingHtml(`${loadingPlan.repeat(4)}__DZ23_PRERENDER_CAPTURE__`),
    /marca efêmera/u,
  );
});

test('F1-B5: names the prerendered pricing page in the failure instead of calling it home', () => {
  assert.deepEqual(
    assertDeterministicHomeBillingHtml(`<main>${loadingPlan.repeat(4)}</main>`, '/precos'),
    { loadingCount: 4, pendingCount: 4, unavailableCount: 0 },
  );
  assert.throws(
    () => assertDeterministicHomeBillingHtml(`${loadingPlan.repeat(4)}<div>Pagamento indisponível</div>`, '/precos'),
    /^Error: \/precos pré-renderizada contém 1 ocorrência/u,
  );
});
