/**
 * PEND-257: o que gravar quando a empresa escolhe, por estado, se a CBS e o IBS entram na base do ICMS.
 *
 * Puro: recebe as regras correntes e o dia. A escolha vale de `validFrom` em diante: a regra que já corria é encerrada naquele dia, com o
 * mesmo conteúdo, e o que vinha depois passa a responder a escolha nova. Nenhuma versão é apagada, então o que foi calculado antes continua
 * explicado pela resposta da época.
 *
 * Onde o estado só publicou orientação (sem lei nem decreto), a escolha contrária é uma EXCEÇÃO: diz o tipo do motivo e quem confirmou, vale só
 * dentro da vigência da orientação e termina no dia marcado ou quando a empresa volta a seguir o estado.
 */
import { ICMS_BASE_EXCEPTION_KINDS, ICMS_BASE_EXCEPTION_LABELS } from '../../../../shared/src/icms-base-choice.js';
import { GUIDANCE_EXCEPTION_TAG, ICMS_BASE_DECISION_CRITERION, ICMS_BASE_TAGS, STATE_GUIDANCE_TAG, TaxRuleError, VOID_EXCEPTION_TAG } from './tax-rule.types.js';
import { dayAfter } from '../../finance/period-lock/reversal-date.js';
import { brDate } from './tax-rule.model.js';

import type { IcmsBaseAct, IcmsBaseAnswer, IcmsBaseExceptionKind } from '../../../../shared/src/icms-base-choice.js';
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
  /** Obrigatória para contrariar a orientação do estado. `lastDay`: último dia em que vale; `null` = enquanto a orientação valer. */
  exception?: { kind: IcmsBaseExceptionKind; confirmedBy: string; lastDay: string | null } | undefined;
};

export type IcmsBaseStep = { rule: TaxRule | null; content: TaxRuleContent };

const isIcmsBaseRule = (rule: Pick<TaxRule, 'taxKind' | 'match'>): boolean => rule.taxKind === 'icms' && rule.match.operationId === ICMS_BASE_DECISION_CRITERION;
const isCompanyIcmsBase = (rule: TaxRule): boolean => isIcmsBaseRule(rule) && rule.scope.kind === 'empresa' && rule.match.ufOrigin !== undefined;

/** Escolha da empresa inteira para um estado (o que a tela mostra e troca). */
export const isIcmsBaseChoice = (rule: TaxRule): boolean => isCompanyIcmsBase(rule) && !rule.scenarios.includes(VOID_EXCEPTION_TAG);

export const icmsBaseAnswerOf = (rule: Pick<TaxRule, 'scenarios'>): IcmsBaseAnswer => (rule.scenarios.includes(ICMS_BASE_TAGS.included) ? 'dentro' : 'fora');

const kindTag = (kind: IcmsBaseExceptionKind): string => `motivo:${kind.replaceAll('_', '-')}`;

/** O tipo do motivo e quem confirmou a exceção; `null` = a regra não é exceção. */
export function icmsBaseExceptionOf(rule: Pick<TaxRule, 'taxKind' | 'match' | 'scenarios' | 'source'>): { kind: IcmsBaseExceptionKind; confirmedBy: string } | null {
  const kind = ICMS_BASE_EXCEPTION_KINDS.find((item) => rule.scenarios.includes(kindTag(item)));
  return isIcmsBaseRule(rule) && rule.scenarios.includes(GUIDANCE_EXCEPTION_TAG) && kind ? { kind, confirmedBy: rule.source.article ?? '' } : null;
}

export function icmsBaseActOf(rule: TaxRule): IcmsBaseAct | null {
  if (!isIcmsBaseRule(rule) || rule.source.status !== 'oficial' || rule.scope.kind !== 'uf') return null;
  return { uf: rule.scope.uf, answer: icmsBaseAnswerOf(rule), act: rule.source.act, guidance: rule.scenarios.includes(STATE_GUIDANCE_TAG), validFrom: rule.validFrom, validTo: rule.validTo };
}

const byStart = (a: Pick<TaxRule, 'validFrom'>, b: Pick<TaxRule, 'validFrom'>) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0);
const covers = (act: IcmsBaseAct, day: string): boolean => act.validFrom <= day && (act.validTo === null || day < act.validTo);
const earliest = (...days: Array<string | null | undefined>): string | null => days.filter((day): day is string => typeof day === 'string').sort()[0] ?? null;
const refuse = (detail: string) => new TaxRuleError('TAX_RULE_INVALID', `CBS e IBS na base do ICMS: ${detail}`);

const contentOf = ({ id: _id, version: _version, recordedAt: _recorded, supersededAt: _superseded, ...content }: TaxRule): TaxRuleContent => content;

/** Passos na ordem de gravar; lista vazia = a escolha pedida já é a que está gravada. */
export function planIcmsBaseChoice(rules: readonly TaxRule[], acts: readonly IcmsBaseAct[], input: IcmsBaseChoiceInput,
  who: { companyId: string; actorId: string; today: string }): IcmsBaseStep[] {
  if (input.validFrom < who.today) {
    throw new TaxRuleError('TAX_RULE_INVALID', `A escolha vale a partir de hoje (${brDate(who.today)}) ou de um dia depois. O que já foi vendido e emitido não muda.`);
  }
  const reason = input.reason.trim();
  const { exception } = input;
  const current = rules.filter((rule) => isIcmsBaseChoice(rule) && rule.match.ufOrigin === input.uf);
  const stateActs = acts.filter((act) => act.uf === input.uf).sort(byStart);
  const nextAct = stateActs.find((act) => act.validFrom > input.validFrom) ?? null;
  const law = stateActs.find((act) => !act.guidance && covers(act, input.validFrom));
  if (law) throw refuse(`${input.uf} já respondeu por ato oficial (${law.act}), e a empresa segue o estado: lei e decreto não têm exceção.`);
  // A orientação que ainda vai começar já pode ter a exceção registrada ou desfeita.
  const guidance = stateActs.find((act) => covers(act, input.validFrom))
    ?? (nextAct?.guidance && (exception || (nextAct.answer === input.answer && current.some((rule) => icmsBaseExceptionOf(rule)))) ? nextAct : undefined);
  if (exception && !guidance) throw refuse(`exceção só existe onde o estado publicou orientação, e o DZ23 não tem nenhuma de ${input.uf} para ${brDate(input.validFrom)}. Registre a escolha da empresa, sem exceção.`);
  const from = guidance && guidance.validFrom > input.validFrom ? guidance.validFrom : input.validFrom;
  if (guidance) {
    if (guidance.answer === input.answer) {
      if (exception) throw refuse(`esta já é a resposta do estado (${guidance.act}). Exceção é só para a resposta contrária.`);
      return planReturnToState(current, input, from, guidance);
    }
    if (!exception) throw refuse(`${input.uf} já respondeu (${guidance.act}). Para usar a outra resposta, registre uma exceção: diga o motivo e quem confirmou.`);
    if (exception.lastDay !== null && exception.lastDay < from) throw refuse(`o último dia da exceção vem antes do primeiro (${brDate(from)}).`);
  }
  // Ato do estado que ainda vai começar: a escolha preenche só até a véspera, porque dali em diante quem responde é o estado. A exceção vai no
  // máximo até o fim da orientação ou até a véspera da lei.
  const end = guidance ? earliest(guidance.validTo, stateActs.find((act) => !act.guidance && act.validFrom > from)?.validFrom, exception?.lastDay ? dayAfter(exception.lastDay) : null)
    : nextAct?.validFrom ?? null;
  const confirmed = exception ? exception.kind === 'orientacao_do_contador' : input.accountantConfirmed;
  const scenarios: string[] = [input.answer === 'dentro' ? ICMS_BASE_TAGS.included : ICMS_BASE_TAGS.excluded, ...(confirmed ? [ACCOUNTANT_CONFIRMED_TAG] : []),
    ...(exception ? [GUIDANCE_EXCEPTION_TAG, kindTag(exception.kind)] : [])];
  const confirmedBy = exception?.confirmedBy.trim() ?? null;

  // A exceção desfeita não responde, mas ocupa os dias dela: o que vier por cima usa a mesma regra, em versão nova.
  const affected = rules.filter((rule) => isCompanyIcmsBase(rule) && rule.match.ufOrigin === input.uf).filter((rule) => (rule.validTo === null || rule.validTo > from) && (end === null || rule.validFrom < end)).sort(byStart);
  const same = (rule: TaxRule) => rule.notes === reason && rule.source.article === confirmedBy && [...rule.scenarios].sort().join() === [...scenarios].sort().join();
  const last = affected.at(-1);
  if (last && affected[0]!.validFrom <= from && last.validTo === end && affected.every((rule, index) => same(rule) && (index === 0 || affected[index - 1]!.validTo === rule.validFrom))) return [];
  assertSeen(current, input);

  const chosen = (validFrom: string, validTo: string | null): TaxRuleContent => ({
    taxKind: 'icms', scope: { kind: 'empresa', companyId: who.companyId }, match: { operationId: ICMS_BASE_DECISION_CRITERION, ufOrigin: input.uf }, ratePpm: null, baseReductionPpm: 0,
    mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom, validTo, scenarios, notes: reason,
    source: { act: exception ? `Exceção da empresa à orientação do estado de ${input.uf}: ${ICMS_BASE_EXCEPTION_LABELS[exception.kind].toLowerCase()}`
      : `Escolha da empresa para ${input.uf}, sem ato do estado no DZ23`, url: '', article: confirmedBy, publishedOn: null, capturedOn: who.today, documentSha256: '',
      status: 'configurada_empresa', validatedBy: who.actorId },
  });
  const running = affected.filter((rule) => rule.validFrom < from);
  const following = affected.filter((rule) => rule.validFrom >= from);
  const steps: IcmsBaseStep[] = running.map((rule) => ({ rule, content: { ...contentOf(rule), validTo: from } }));
  following.forEach((rule, index) => steps.push({ rule, content: chosen(rule.validFrom, following[index + 1]?.validFrom ?? end) }));
  if (following[0]?.validFrom !== from) steps.push({ rule: null, content: chosen(from, following[0]?.validFrom ?? end) });
  return steps;
}

function assertSeen(current: readonly TaxRule[], input: IcmsBaseChoiceInput): void {
  if ([...input.seen].sort().join() !== current.map((rule) => `${rule.id}@v${rule.version}`).sort().join()) throw new TaxRuleError('TAX_RULE_VERSION_CONFLICT');
}

/** A empresa volta a seguir a orientação do estado em `from`: a exceção em curso termina ali, e a que ainda não começou é desfeita. */
function planReturnToState(current: readonly TaxRule[], input: IcmsBaseChoiceInput, from: string, guidance: IcmsBaseAct): IcmsBaseStep[] {
  const open = current.filter((rule) => icmsBaseExceptionOf(rule) && (rule.validTo === null || rule.validTo > from) && (guidance.validTo === null || rule.validFrom < guidance.validTo)).sort(byStart);
  if (open.length === 0) throw refuse(`${input.uf} já respondeu (${guidance.act}), e a empresa não tem exceção de ${brDate(from)} em diante. Não há o que mudar.`);
  assertSeen(current, input);
  return open.map((rule) => ({ rule, content: rule.validFrom < from ? { ...contentOf(rule), validTo: from }
    : { ...contentOf(rule), scenarios: [...rule.scenarios.filter((tag) => tag !== GUIDANCE_EXCEPTION_TAG), VOID_EXCEPTION_TAG] } }));
}
