/**
 * Prova "preço cobrado = preço mostrado" (D6b item 5).
 *
 * Busca cada STRIPE_PRICE_<PLANO>_<CICLO> na API da Stripe e compara com
 * PLAN_PRICES_CENTS: unit_amount, moeda (brl), recorrência (mês, 6 meses, ano)
 * e price ativo. Qualquer divergência sai com código 1 (falha fechado).
 *
 * Uso (F8, com chave de TESTE): STRIPE_SECRET_KEY=sk_test_... npm run billing:stripe:price-proof
 * Com chave live só com `--allow-live` (o production-check usa assim, só leitura).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLAN_CODES, PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';

import type { PlanCode } from '../shared/src/plan-matrix.js';

type Cycle = 'monthly' | 'sixMonth' | 'yearly';

export type StripePriceLike = {
  id: string;
  active?: boolean;
  currency: string;
  unit_amount: number | null;
  recurring: { interval: string; interval_count: number } | null;
};

export type StripePriceReader = { retrieve(id: string): Promise<StripePriceLike> };

export type StripePriceProofRow = {
  envKey: string;
  planCode: PlanCode;
  cycle: Cycle;
  priceId?: string;
  expectedCents: number;
  actualCents?: number | null;
  ok: boolean;
};

/**
 * Por que a prova falhou (auditoria DeepSeek D6c #18). Todas falham fechado; o
 * código diz o que fazer: PRICE_* é configuração (price errado, inexistente ou
 * faltando); STRIPE_UNAVAILABLE é chave recusada ou rede (repetir/conferir a chave).
 */
export type StripePriceProofFailure = 'PRICE_MISMATCH' | 'PRICE_NOT_FOUND' | 'PRICE_NOT_CONFIGURED' | 'STRIPE_UNAVAILABLE';

export type StripePriceProofResult = {
  ok: boolean;
  rows: StripePriceProofRow[];
  divergences: string[];
  failures: StripePriceProofFailure[];
};

/** Saída do processo: 0 ok; 1 price divergente, inexistente ou faltando; 2 Stripe indisponível ou chave recusada. */
export function proofExitCode(result: StripePriceProofResult): number {
  if (result.ok) return 0;
  return result.failures.includes('STRIPE_UNAVAILABLE') ? 2 : 1;
}

function isNotFound(error: unknown): boolean {
  const record = typeof error === 'object' && error !== null ? error as { statusCode?: unknown; code?: unknown } : {};
  return record.statusCode === 404 || record.code === 'resource_missing';
}

function errorKind(error: unknown): string {
  const record = typeof error === 'object' && error !== null ? error as { type?: unknown } : {};
  return typeof record.type === 'string' ? record.type : error instanceof Error ? error.name : typeof error;
}

const CYCLE_SUFFIX: Readonly<Record<Cycle, string>> = { monthly: 'MONTHLY', sixMonth: 'SIX_MONTH', yearly: 'YEARLY' };
const EXPECTED_RECURRENCE: Readonly<Record<Cycle, { interval: string; interval_count: number }>> = {
  monthly: { interval: 'month', interval_count: 1 },
  sixMonth: { interval: 'month', interval_count: 6 },
  yearly: { interval: 'year', interval_count: 1 },
};

export function stripePriceEnvKeys(): Array<{ envKey: string; planCode: PlanCode; cycle: Cycle }> {
  return PLAN_CODES.flatMap((planCode) => (Object.keys(CYCLE_SUFFIX) as Cycle[]).map((cycle) => ({
    envKey: `STRIPE_PRICE_${planCode.toUpperCase()}_${CYCLE_SUFFIX[cycle]}`,
    planCode,
    cycle,
  })));
}

/** Só chave de teste (sk_test_/rk_test_), a não ser com liberação explícita. */
export function assertStripeTestKey(key: string | undefined, allowLive: boolean): void {
  if (!key) throw new Error('STRIPE_SECRET_KEY não configurada.');
  if (allowLive) return;
  if (!/^(sk|rk)_test_/u.test(key)) {
    throw new Error('A prova de preço só roda com chave de teste (sk_test_ ou rk_test_); use --allow-live para a chave de produção.');
  }
}

export async function proveStripePrices(input: {
  env: Record<string, string | undefined>;
  prices: StripePriceReader;
}): Promise<StripePriceProofResult> {
  const rows: StripePriceProofRow[] = [];
  const divergences: string[] = [];
  const failures = new Set<StripePriceProofFailure>();

  for (const { envKey, planCode, cycle } of stripePriceEnvKeys()) {
    const expectedCents = PLAN_PRICES_CENTS[planCode][cycle];
    const priceId = input.env[envKey]?.trim();
    if (!priceId) {
      divergences.push(`${envKey}: não configurado.`);
      failures.add('PRICE_NOT_CONFIGURED');
      rows.push({ envKey, planCode, cycle, expectedCents, ok: false });
      continue;
    }

    let price: StripePriceLike;
    try {
      price = await input.prices.retrieve(priceId);
    } catch (error) {
      if (isNotFound(error)) {
        divergences.push(`${envKey}: price ${priceId} não encontrado na Stripe.`);
        failures.add('PRICE_NOT_FOUND');
      } else {
        // Chave recusada, permissão ou rede: não dá para afirmar nada sobre o price.
        divergences.push(`${envKey}: Stripe indisponível ou chave recusada ao consultar ${priceId} (${errorKind(error)}).`);
        failures.add('STRIPE_UNAVAILABLE');
      }
      rows.push({ envKey, planCode, cycle, priceId, expectedCents, ok: false });
      continue;
    }

    const problems: string[] = [];
    if (price.unit_amount !== expectedCents) problems.push(`unit_amount ${price.unit_amount} ≠ ${expectedCents}`);
    if (price.currency?.toLowerCase() !== 'brl') problems.push(`currency ${price.currency} ≠ brl`);
    const expectedRecurrence = EXPECTED_RECURRENCE[cycle];
    if (
      !price.recurring
      || price.recurring.interval !== expectedRecurrence.interval
      || price.recurring.interval_count !== expectedRecurrence.interval_count
    ) {
      problems.push(`recurring ${price.recurring ? `${price.recurring.interval_count} ${price.recurring.interval}` : 'ausente'} ≠ ${expectedRecurrence.interval_count} ${expectedRecurrence.interval}`);
    }
    if (price.active === false) problems.push('price inativo');

    for (const problem of problems) divergences.push(`${envKey} (${priceId}): ${problem}.`);
    if (problems.length > 0) failures.add('PRICE_MISMATCH');
    rows.push({ envKey, planCode, cycle, priceId, expectedCents, actualCents: price.unit_amount, ok: problems.length === 0 });
  }

  return { ok: divergences.length === 0, rows, divergences, failures: [...failures] };
}

async function runCli(): Promise<void> {
  const allowLive = process.argv.includes('--allow-live');
  try {
    assertStripeTestKey(process.env.STRIPE_SECRET_KEY, allowLive);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const { default: Stripe } = await import('stripe');
  const { STRIPE_API_VERSION } = await import('../api/src/billing/stripe-node.gateway.js');
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION });
  const result = await proveStripePrices({
    env: process.env,
    prices: { retrieve: async (id) => (await stripe.prices.retrieve(id)) as unknown as StripePriceLike },
  });
  const output = JSON.stringify({
    ok: result.ok,
    failures: result.failures,
    rows: result.rows.map(({ envKey, priceId, expectedCents, actualCents, ok }) => ({ envKey, priceId, expectedCents, actualCents, ok })),
    divergences: result.divergences,
  }, null, 2);
  if (result.ok) {
    console.log(output);
    return;
  }
  console.error(output);
  process.exitCode = proofExitCode(result);
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  void runCli();
}
