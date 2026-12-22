import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import type { CardMethod } from './card-terminal.port.js';

/**
 * F5-D4: taxa contratada do cartão, calculada SÓ no servidor (nunca no navegador), a partir de
 * `pos_settings.card_fee_ppm` (D1; escrita só com `pos.approve`). Formato (partes por milhão, inteiros de 0 a 1.000.000):
 *
 *   { "debito": { "VISA": 13900, "*": 15000 },
 *     "credito": { "*": 29900 },
 *     "credito_parcelado": { "MASTERCARD": 34900, "*": 35900 } }
 *
 * Busca: forma (crédito com mais de 1 parcela procura `credito_parcelado` e cai em `credito`) → bandeira em maiúsculas → `*`.
 * Configuração ausente ou fora do formato → sem taxa (`null`): nunca inventa. Taxa = valor × ppm ÷ 1.000.000, arredondada
 * pela NBR 5891 (`divideRoundHalfEven`). A D5 (conciliação de cartões) usa a mesma função para comparar com o adquirente.
 */
export const PPM_SCALE = 1_000_000;

export type CardFeeQuery = { method: CardMethod; installments: number; brand: string | null; amountCents: number };
export type CardFee = { ppm: number; cents: number };

function isPpm(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= PPM_SCALE;
}

function table(config: unknown, key: string): Record<string, unknown> | null {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return null;
  const entry = (config as Record<string, unknown>)[key];
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
}

/** ppm da forma e bandeira, ou `null` quando a configuração não cobre. */
export function cardFeePpm(config: unknown, query: Pick<CardFeeQuery, 'method' | 'installments' | 'brand'>): number | null {
  const keys = query.method === 'credito' && query.installments > 1 ? ['credito_parcelado', 'credito'] : [query.method];
  const brand = query.brand?.trim().toUpperCase() ?? null;
  for (const key of keys) {
    const rates = table(config, key);
    if (!rates) continue;
    const byBrand = brand ? rates[brand] : undefined;
    if (isPpm(byBrand)) return byBrand;
    if (isPpm(rates['*'])) return rates['*'] as number;
  }
  return null;
}

export function cardFeeCents(amountCents: number, ppm: number): number {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw new RangeError('CARD_FEE_AMOUNT_INVALID');
  if (!isPpm(ppm)) throw new RangeError('CARD_FEE_PPM_INVALID');
  return Number(divideRoundHalfEven(BigInt(amountCents) * BigInt(ppm), BigInt(PPM_SCALE)));
}

export function cardFee(config: unknown, query: CardFeeQuery): CardFee | null {
  const ppm = cardFeePpm(config, query);
  return ppm === null ? null : { ppm, cents: cardFeeCents(query.amountCents, ppm) };
}
