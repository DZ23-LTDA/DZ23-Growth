/**
 * R27-A2 (plano, seção 4.4): reparte o valor sem imposto da linha entre produto, desconto, frete, seguro e outras
 * despesas, para a nota. Com o preço "inclui", desconto e frete também têm imposto dentro.
 *
 * Desconto sem imposto = NBR 5891(desconto × sem imposto ÷ combinado); o resto é rateio pelo maior resto (ADR-0001, § 2.4),
 * que não arredonda. Assim produto − desconto + frete + seguro + outras = valor sem imposto, sempre.
 */

import { allocateProportionally } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PriceCompositionError } from './composition.types.js';

import type { NetParts } from './composition.types.js';

export interface SplitNetInput {
  /** Valor sem imposto da linha (`SolvedLine.netCents`). */
  netCents: number;
  /** Valor combinado da linha: produto − desconto + frete + seguro + outras. */
  agreedCents: number;
  productCents: number;
  discountCents: number;
  freightCents: number;
  insuranceCents?: number;
  otherCents: number;
}

export function splitNet(input: SplitNetInput): NetParts {
  const { netCents, agreedCents, productCents, discountCents, freightCents, insuranceCents = 0, otherCents } = input;
  for (const value of [netCents, agreedCents, productCents, discountCents, freightCents, insuranceCents, otherCents]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new PriceCompositionError('PRICE_COMPOSITION_AMOUNT_INVALID');
  }
  const sum = BigInt(productCents) - BigInt(discountCents) + BigInt(freightCents) + BigInt(insuranceCents) + BigInt(otherCents);
  if (sum !== BigInt(agreedCents) || discountCents > productCents || netCents > agreedCents) {
    throw new PriceCompositionError('PRICE_COMPOSITION_PARTS_MISMATCH');
  }
  // 100 % de desconto: não há imposto para tirar de dentro; a nota mostra os valores como foram combinados.
  if (agreedCents === 0) return { productCents, discountCents, freightCents, insuranceCents, otherCents, totalCents: 0 };

  const discount = Number(divideRoundHalfEven(BigInt(discountCents) * BigInt(netCents), BigInt(agreedCents)));
  const shares = allocateProportionally(netCents + discount, [productCents, freightCents, insuranceCents, otherCents]);

  // O arredondamento do desconto pode passar 1 centavo do produto (item com 100 % de desconto e frete), e um produto de
  // centavos pode sumir no rateio. A nota recusa os dois: o centavo sai da maior das outras partes e a soma não muda.
  const least = productCents > 0 && netCents > 0 ? 1 : 0;
  while (shares[0]! < discount || shares[0]! < least) {
    const donor = [1, 2, 3].reduce((best, index) => (shares[index]! > shares[best]! ? index : best));
    if (shares[donor] === 0) throw new PriceCompositionError('PRICE_COMPOSITION_PARTS_MISMATCH');
    shares[donor]! -= 1;
    shares[0]! += 1;
  }
  return { productCents: shares[0]!, discountCents: discount, freightCents: shares[1]!, insuranceCents: shares[2]!, otherCents: shares[3]!, totalCents: netCents };
}
