import { PPM } from '../../../../shared/src/fiscal-math.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { solveInclusive } from './solve-inclusive.js';

import type { IcmsBaseExample, IcmsBaseExampleSide } from '../../../../shared/src/icms-base-choice.js';
import type { LineTaxes, TaxPiece } from './composition.types.js';

/** PEND-257: o exemplo que a tela mostra ao escolher se a CBS e o IBS entram na base do ICMS. */
const PRICE_CENTS = 100_000;
const ICMS_PERCENT = 18;
const percentOf = (cents: number, ppm: number) => Number(divideRoundHalfEven(BigInt(cents) * BigInt(ppm), BigInt(PPM)));

type OnTopRates = { cbs: number; ibs_uf: number; ibs_mun: number };

/** CBS e IBS sobre um valor sem eles. Dentro da base do ICMS, um imposto depende do outro: repete, como o motor, até o valor se repetir. */
function onTopTaxes(netCents: number, rates: OnTopRates, included: boolean): LineTaxes {
  const tried = new Set<number>();
  let onTopCents = 0;
  for (;;) {
    tried.add(onTopCents);
    const baseCents = netCents - percentOf(netCents + onTopCents, ICMS_PERCENT * 10_000);
    const piece = (ratePpm: number): TaxPiece => ({ baseCents, ratePpm, amountCents: percentOf(baseCents, ratePpm) });
    const taxes = { cbs: piece(rates.cbs), ibs_uf: piece(rates.ibs_uf), ibs_mun: piece(rates.ibs_mun) };
    const next = taxes.cbs.amountCents + taxes.ibs_uf.amountCents + taxes.ibs_mun.amountCents;
    if (!included || tried.has(next)) return taxes;
    onTopCents = next;
  }
}

export function icmsBaseExample(rates: OnTopRates): IcmsBaseExample {
  const side = (included: boolean): IcmsBaseExampleSide => {
    const solved = solveInclusive(PRICE_CENTS, (net) => onTopTaxes(net, rates, included), 'tributo');
    const cbsIbsCents = PRICE_CENTS - solved.netCents;
    const icmsCents = percentOf(solved.netCents + (included ? cbsIbsCents : 0), ICMS_PERCENT * 10_000);
    return { icmsCents, cbsIbsCents, keepsCents: PRICE_CENTS - cbsIbsCents - icmsCents };
  };
  return { priceCents: PRICE_CENTS, icmsPercent: ICMS_PERCENT, dentro: side(true), fora: side(false) };
}
