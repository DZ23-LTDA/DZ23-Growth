/**
 * PEND-257: o que gravar quando a empresa escolhe, por estado, se a CBS e o IBS entram na base do ICMS.
 *
 * Puro: recebe as regras correntes e o dia. A escolha vale de `validFrom` em diante: a regra que já corria é encerrada naquele dia, com o
 * mesmo conteúdo, e o que vinha depois passa a responder a escolha nova. Nenhuma versão é apagada, então o que foi calculado antes continua
 * explicado pela resposta da época.
 */
import { ICMS_BASE_DECISION_CRITERION, ICMS_BASE_TAGS, STATE_GUIDANCE_TAG, TaxRuleError } from './tax-rule.types.js';
import { brDate } from './tax-rule.model.js';

import type { IcmsBaseAct, IcmsBaseAnswer } from '../../../../shared/src/icms-base-choice.js';
import type { TaxRuleContent } from './tax-rule.model.js';
import type { TaxRule } from './tax-rule.types.js';

/** Etiqueta da escolha que a empresa disse já ter confirmado com o contador (R-DIN-04: sem ela, a regra segue marcada). */
export const ACCOUNTANT_CONFIRMED_TAG = 'conferencia:contador-confirmou';

export type IcmsBaseChoiceInput = {
  uf: string;
  answer: IcmsBaseAnswer;
  /** Primeiro dia em que a escolha vale (AAAA-MM-DD), de hoje em diante. */
  validFrom: string;
  reason: string;
  accountantConfirmed: boolean;
  /** As escolhas do estado que a pessoa via (`id@vN`): se mudaram, a tela estava desatualizada. */
  seen: readonly string[];
};

export type IcmsBaseStep = { rule: TaxRule | null; content: TaxRuleContent };

const isIcmsBaseRule = (rule: Pick<TaxRule, 'taxKind' | 'match'>): boolean => rule.taxKind === 'icms' && rule.match.operationId === ICMS_BASE_DECISION_CRITERION;

/** Escolha da empresa inteira para um estado (o que a tela mostra e troca). */
export const isIcmsBaseChoice = (rule: TaxRule): boolean => isIcmsBaseRule(rule) && rule.scope.kind === 'empresa' && rule.match.ufOrigin !== undefined;

export const icmsBaseAnswerOf = (rule: Pick<TaxRule, 'scenarios'>): IcmsBaseAnswer => (rule.scenarios.includes(ICMS_BASE_TAGS.included) ? 'dentro' : 'fora');

export function icmsBaseActOf(rule: TaxRule): IcmsBaseAct | null {
  if (!isIcmsBaseRule(rule) || rule.source.status !== 'oficial' || rule.scope.kind !== 'uf') return null;
  return { uf: rule.scope.uf, answer: icmsBaseAnswerOf(rule), act: rule.source.act, guidance: rule.scenarios.includes(STATE_GUIDANCE_TAG), validFrom: rule.validFrom, validTo: rule.validTo };
}

const byStart = (a: Pick<TaxRule, 'validFrom'>, b: Pick<TaxRule, 'validFrom'>) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0);
const contentOf = ({ id: _id, version: _version, recordedAt: _recorded, supersededAt: _superseded, ...content }: TaxRule): TaxRuleContent => content;

/** Passos na ordem de gravar; lista vazia = a escolha pedida já é a que está gravada. */
export function planIcmsBaseChoice(rules: readonly TaxRule[], acts: readonly IcmsBaseAct[], input: IcmsBaseChoiceInput,
  who: { companyId: string; actorId: string; today: string }): IcmsBaseStep[] {
  if (input.validFrom < who.today) {
    throw new TaxRuleError('TAX_RULE_INVALID', `A escolha vale a partir de hoje (${brDate(who.today)}) ou de um dia depois. O que já foi vendido e emitido não muda.`);
  }
  const reason = input.reason.trim();
  const scenarios: string[] = [input.answer === 'dentro' ? ICMS_BASE_TAGS.included : ICMS_BASE_TAGS.excluded, ...(input.accountantConfirmed ? [ACCOUNTANT_CONFIRMED_TAG] : [])];
  // Ato do estado que ainda vai começar: a escolha preenche só até a véspera, porque dali em diante quem responde é o estado.
  const nextAct = acts.filter((act) => act.uf === input.uf && act.validFrom > input.validFrom).sort(byStart)[0] ?? null;
  const end = nextAct?.validFrom ?? null;

  const current = rules.filter((rule) => isIcmsBaseChoice(rule) && rule.match.ufOrigin === input.uf);
  const affected = current.filter((rule) => (rule.validTo === null || rule.validTo > input.validFrom) && (end === null || rule.validFrom < end)).sort(byStart);
  const same = (rule: TaxRule) => rule.notes === reason && [...rule.scenarios].sort().join() === [...scenarios].sort().join();
  const last = affected.at(-1);
  if (last && affected[0]!.validFrom <= input.validFrom && last.validTo === end && affected.every(same)) return [];
  if ([...input.seen].sort().join() !== current.map((rule) => `${rule.id}@v${rule.version}`).sort().join()) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');

  const chosen = (validFrom: string, validTo: string | null): TaxRuleContent => ({
    taxKind: 'icms', scope: { kind: 'empresa', companyId: who.companyId }, match: { operationId: ICMS_BASE_DECISION_CRITERION, ufOrigin: input.uf }, ratePpm: null, baseReductionPpm: 0,
    mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom, validTo, scenarios, notes: reason,
    source: { act: `Escolha da empresa para ${input.uf}, sem ato do estado no DZ23`, url: '', article: null, publishedOn: null, capturedOn: who.today, documentSha256: '',
      status: 'configurada_empresa', validatedBy: who.actorId },
  });
  const running = affected.filter((rule) => rule.validFrom < input.validFrom);
  const following = affected.filter((rule) => rule.validFrom >= input.validFrom);
  const steps: IcmsBaseStep[] = running.map((rule) => ({ rule, content: { ...contentOf(rule), validTo: input.validFrom } }));
  following.forEach((rule, index) => steps.push({ rule, content: chosen(rule.validFrom, following[index + 1]?.validFrom ?? end) }));
  if (following[0]?.validFrom !== input.validFrom) steps.push({ rule: null, content: chosen(input.validFrom, following[0]?.validFrom ?? end) });
  return steps;
}
