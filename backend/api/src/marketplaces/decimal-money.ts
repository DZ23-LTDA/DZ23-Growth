/**
 * F7-A6 (ADR-0001): dinheiro das lojas → centavos inteiros, na fronteira.
 *
 * O formato é o que a loja declara em `capabilities.ts`, nunca adivinhado: ler "19990" como reais quando eram centavos erra por
 * 100 vezes. Tipo diferente do declarado é recusado. Nada é arredondado: mais de 2 casas é erro.
 */
import { decimalStringToCents, FiscalMathError } from '../../../shared/src/fiscal-math.js';
import { MAX_MONEY_CENTS } from '../../../shared/src/money.js';

export type MarketplaceMoneyFormat = 'texto_decimal' | 'numero_decimal' | 'centavos_inteiros';
export type MarketplaceMoneyErrorCode = 'MARKETPLACE_MONEY_INVALID' | 'MARKETPLACE_MONEY_PRECISION';

/** A mensagem não repete o valor recebido (veio de fora). */
export class MarketplaceMoneyError extends Error {
  constructor(readonly code: MarketplaceMoneyErrorCode) {
    super(code === 'MARKETPLACE_MONEY_PRECISION' ? 'Valor da loja com mais de 2 casas decimais.' : 'Valor da loja fora do formato esperado.');
    this.name = 'MarketplaceMoneyError';
  }
}

function parse(text: unknown, signed: boolean): number {
  if (typeof text !== 'string' || (!signed && text.startsWith('-'))) throw new MarketplaceMoneyError('MARKETPLACE_MONEY_INVALID');
  try {
    return decimalStringToCents(text);
  } catch (error) {
    throw new MarketplaceMoneyError(error instanceof FiscalMathError && error.code === 'FISCAL_DECIMAL_PRECISION' ? 'MARKETPLACE_MONEY_PRECISION' : 'MARKETPLACE_MONEY_INVALID');
  }
}

/** "199.9" → 19990. Só ponto decimal, até 2 casas; sinal, milhar, espaço e notação científica são recusados. */
export function decimalToCents(value: string): number {
  return parse(value, false);
}

/**
 * Valor como veio no JSON da loja → centavos. `signed` só para repasse (estorno negativo).
 *
 * No número decimal, `String(n)` devolve o menor texto que volta ao mesmo número: até 15 algarismos (a faixa do dinheiro do
 * DZ23 tem 14) é o mesmo valor que a loja escreveu. A conta segue por texto, sem multiplicar o número.
 */
export function moneyToCents(value: unknown, format: MarketplaceMoneyFormat, options: { signed?: boolean } = {}): number {
  const signed = options.signed === true;
  if (format === 'texto_decimal') return parse(value, signed);
  if (typeof value !== 'number') throw new MarketplaceMoneyError('MARKETPLACE_MONEY_INVALID');
  if (format === 'numero_decimal') return parse(String(value), signed);
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_MONEY_CENTS || (!signed && value < 0)) throw new MarketplaceMoneyError('MARKETPLACE_MONEY_INVALID');
  return value === 0 ? 0 : value;
}
