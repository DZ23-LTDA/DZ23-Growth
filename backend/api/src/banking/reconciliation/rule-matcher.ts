import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { ReconciliationRuleSuggester } from '../../finance/ledger/category-suggestion.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { BankTransactionView, ReconciliationRule } from './reconciliation.types.js';

/**
 * F3-D4: regras de conciliação aprendidas.
 *
 * - O texto da regra fica NORMALIZADO (sem acento, minúsculo, sem pontuação, palavras separadas por um
 *   espaço — o mesmo formato que o CHECK do banco aceita) e casa por PALAVRAS INTEIRAS contidas na
 *   descrição normalizada da linha (com o nome da contraparte): "tarifa pacote" casa com
 *   "TARIFA PACOTE SERVIÇOS 03/2027", mas "tarifa pac" não.
 * - Também conferem a direção (entrada = a receber, saída = a pagar), a faixa de valor (em módulo) e a
 *   conta (regra sem conta vale para todas).
 * - Aprender de uma linha: tira números, datas e códigos (palavras com dígito) e guarda até 60
 *   caracteres; sobra menos de 3 letras → `RECONCILIATION_RULE_TEXT_INVALID`.
 */
export const MATCH_TEXT_MAX = 60;

export class RuleTextError extends Error {
  readonly code = 'RECONCILIATION_RULE_TEXT_INVALID';
  readonly statusCode = 422;
  readonly expose = true;

  constructor() {
    super('O texto da regra ficou curto demais (menos de 3 letras sem números). Escreva um trecho da descrição que se repete, como "tarifa pacote".');
    this.name = 'RuleTextError';
  }
}

/** Sem acento, minúsculo, pontuação vira espaço, espaços simples. */
export function normalizeMatchText(value: string | null | undefined): string {
  return (value ?? '').normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
}

/** Texto da regra aprendido da descrição: sem palavras com dígito, até 60 caracteres (palavras inteiras). */
export function learnMatchText(description: string): string {
  const words = normalizeMatchText(description).split(' ').filter((word) => word !== '' && !/\d/u.test(word));
  let text = '';
  for (const word of words) {
    const next = text === '' ? word : `${text} ${word}`;
    if (next.length > MATCH_TEXT_MAX) break;
    text = next;
  }
  if (text.replace(/ /gu, '').length < 3) throw new RuleTextError();
  return text;
}

/** Confere um texto de regra informado pela pessoa (D5): normaliza e exige 3 a 200 caracteres. */
export function cleanMatchText(value: string): string {
  const text = normalizeMatchText(value);
  if (text.replace(/ /gu, '').length < 3 || text.length > 200) throw new RuleTextError();
  return text;
}

export function directionOfAmount(amountCents: number): FinanceDirection {
  return amountCents > 0 ? 'receber' : 'pagar';
}

/** A regra casa com a linha do extrato? */
export function ruleMatches(rule: Pick<ReconciliationRule, 'active' | 'matchText' | 'direction' | 'amountMinCents' | 'amountMaxCents' | 'bankAccountId'>,
  line: Pick<BankTransactionView, 'amountCents' | 'description' | 'counterpartyName' | 'bankAccountId'>): boolean {
  if (!rule.active || line.amountCents === 0) return false;
  if (rule.direction !== directionOfAmount(line.amountCents)) return false;
  if (rule.bankAccountId !== null && rule.bankAccountId.toLowerCase() !== line.bankAccountId.toLowerCase()) return false;
  const amount = Math.abs(line.amountCents);
  if (rule.amountMinCents !== null && amount < rule.amountMinCents) return false;
  if (rule.amountMaxCents !== null && amount > rule.amountMaxCents) return false;
  return textMatches(rule.matchText, `${line.description} ${line.counterpartyName ?? ''}`);
}

/** Palavras inteiras do texto da regra contidas, em sequência, no texto normalizado. */
export function textMatches(matchText: string, text: string): boolean {
  const needle = normalizeMatchText(matchText);
  if (needle === '') return false;
  return ` ${normalizeMatchText(text)} `.includes(` ${needle} `);
}

/** Regras mais usadas primeiro; empate pelo texto mais longo (mais específico). */
export function rankRules<T extends Pick<ReconciliationRule, 'hits' | 'matchText' | 'id'>>(rules: readonly T[]): T[] {
  return [...rules].sort((left, right) => right.hits - left.hits || right.matchText.length - left.matchText.length || (left.id < right.id ? -1 : 1));
}

/**
 * Porta da B5 (`ReconciliationRuleSuggester`): ao lançar um título, a categoria da regra ATIVA que casa
 * com a descrição e a direção (a mais usada). Só leitura; a pessoa escolhe.
 */
export class RuleCategorySuggester<Tx> implements ReconciliationRuleSuggester<Tx> {
  constructor(private readonly rules: { listRules(tx: Tx, scope: FinanceScope): Promise<readonly ReconciliationRule[]> }) {}

  async categoryFor(tx: Tx, scope: FinanceScope, input: { direction: FinanceDirection; description: string }): Promise<string | null> {
    const matching = (await this.rules.listRules(tx, scope))
      .filter((rule) => rule.active && rule.direction === input.direction && textMatches(rule.matchText, input.description));
    return rankRules(matching)[0]?.categoryId ?? null;
  }
}
