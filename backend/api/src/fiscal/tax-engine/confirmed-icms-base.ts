/**
 * P257 (R-R27-REV2-01): a nota usa a base do ICMS com que a venda foi confirmada. Trocar a escolha vale para as vendas confirmadas depois.
 *
 * A composição da venda guarda o instante da conta e as regras que decidiram; daí sai a base confirmada de cada estado. Só outra coisa
 * responde no lugar dela: o ato do estado que vale na data da nota e manda o contrário (`barredBy`), e nesse caso a nota não sai. A orientação
 * da Receita do estado, que não é lei nem decreto, só avisa (`warnedBy`).
 */
import { confirmedAt } from '../../../../shared/src/price-tax.js';
import { icmsBaseAnswerOf } from '../tax-rules/icms-base-choice.js';
import { ICMS_BASE_DECISION_CRITERION, ICMS_BASE_TAGS, STATE_GUIDANCE_TAG } from '../tax-rules/tax-rule.types.js';

import type { IcmsBaseAnswer } from '../../../../shared/src/icms-base-choice.js';
import type { ConfirmedTaxBase } from '../../../../shared/src/price-tax.js';
import type { ResolveOutcome, TaxRule } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve } from './calculation.types.js';

/** Regra que explica a base na nota quando a regra da época não pode mais ser lida. O sufixo é a composição da venda. */
export const CONFIRMED_BASE_RULE_PREFIX = 'base-confirmada-na-venda:';

const OTHER: Record<IcmsBaseAnswer, IcmsBaseAnswer> = { dentro: 'fora', fora: 'dentro' };
const isStateAct = (rule: TaxRule): boolean => rule.source.status === 'oficial' && rule.scope.kind === 'uf';
const answerOf = (outcome: ResolveOutcome): IcmsBaseAnswer | null => (outcome.ok ? icmsBaseAnswerOf(outcome.rule) : null);

type Contrary = { uf: string; act: string; confirmed: IcmsBaseAnswer };

export interface ConfirmedIcmsBase {
  resolve: BoundTaxRuleResolve;
  /** Venda gravada sem a base e sem o instante: tenta a outra resposta, que só vale se der os valores confirmados. */
  tryOther(): void;
  /** O ato que proíbe, na data da nota, a base confirmada. */
  barredBy(): Contrary | null;
  /** A orientação do estado que, na data da nota, diz o contrário da base confirmada. */
  warnedBy(): Contrary | null;
}

export function confirmedIcmsBase(resolve: BoundTaxRuleResolve, sale: { compositionId: string; companyId: string; confirmed?: ConfirmedTaxBase }): ConfirmedIcmsBase {
  let other = false;
  let barred: Contrary | null = null;
  let warned: Contrary | null = null;
  const knownAt = sale.confirmed ? confirmedAt(sale.confirmed) : null;

  const explained = (uf: string, answer: IcmsBaseAnswer, factDate: string): TaxRule => ({
    id: `${CONFIRMED_BASE_RULE_PREFIX}${sale.compositionId}`, version: 1, taxKind: 'icms', scope: { kind: 'empresa', companyId: sale.companyId },
    match: { operationId: ICMS_BASE_DECISION_CRITERION, ufOrigin: uf }, ratePpm: null, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null,
    validFrom: factDate, validTo: null, recordedAt: `${factDate}T00:00:00.000Z`, supersededAt: null,
    scenarios: [answer === 'dentro' ? ICMS_BASE_TAGS.included : ICMS_BASE_TAGS.excluded], notes: 'A base com que a venda foi confirmada.',
    source: { act: `Base do ICMS de ${uf} confirmada na venda`, url: '', article: null, publishedOn: null, capturedOn: factDate, documentSha256: '', status: 'configurada_empresa',
      validatedBy: 'confirmacao-da-venda' },
  });

  return {
    async resolve(query) {
      const now = await resolve(query);
      const uf = query.match.ufOrigin;
      if (query.taxKind !== 'icms' || query.match.operationId !== ICMS_BASE_DECISION_CRITERION || !uf) return now;
      const then = knownAt && knownAt.getTime() < query.knownAt.getTime() ? await resolve({ ...query, knownAt }) : now;
      const found = sale.confirmed?.icmsBase[uf] ?? answerOf(then);
      if (found === null) return now;
      const confirmed = other ? OTHER[found] : found;
      if (now.ok && isStateAct(now.rule) && answerOf(now) !== confirmed) {
        const contrary = { uf, act: now.rule.source.act, confirmed };
        if (now.rule.scenarios.includes(STATE_GUIDANCE_TAG)) warned = contrary;
        else barred = contrary;
      }
      return [then, now].find((outcome) => answerOf(outcome) === confirmed) ?? { ok: true, rule: explained(uf, confirmed, query.factDate) };
    },
    tryOther() {
      other = true;
      barred = null;
      warned = null;
    },
    barredBy: () => barred,
    warnedBy: () => warned,
  };
}
