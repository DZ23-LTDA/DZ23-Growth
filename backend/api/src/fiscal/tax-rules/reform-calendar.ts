/**
 * Desde quando CBS, IBS e Imposto Seletivo são cobrados. A data sai do catálogo (`backend/data/regras-fiscais/reforma.json`), para que
 * mudar a vigência lá baste: é o primeiro dia da regra nacional da CBS, com alíquota, que não é só destaque. Antes dele, a CBS e o IBS
 * da nota são de teste e PIS e COFINS continuam. Quem calcula imposto usa a regra resolvida na data do fato; aqui é só para quem decide
 * sem consultar regra (compra, devolução, telas). O arquivo entra no programa por `import`, como o da trava.
 */
import catalog from '../../../../data/regras-fiscais/reforma.json' with { type: 'json' };
import { INFORMATIVE_TAX_TAG } from './tax-rule.types.js';

interface CatalogRule { taxKind: string; scope: { kind: string }; match: object; ratePpm: number | null; validFrom: string; scenarios: readonly string[] }

export function reformChargeStart(rules: readonly CatalogRule[]): string {
  const days = rules.filter((rule) => rule.taxKind === 'cbs' && rule.scope.kind === 'nacional' && Object.keys(rule.match).length === 0
    && rule.ratePpm !== null && !rule.scenarios.includes(INFORMATIVE_TAX_TAG)).map((rule) => rule.validFrom).sort();
  if (!days[0]) throw new Error('Catálogo de regras sem o início da cobrança da CBS. Corrija backend/data/regras-fiscais/reforma.json.');
  return days[0];
}

export const REFORM_CHARGE_SINCE = reformChargeStart(catalog.regras);

/** CBS, IBS e Imposto Seletivo são cobrados por fora num fato desta data (AAAA-MM-DD)? */
export const reformCharges = (date: string): boolean => date >= REFORM_CHARGE_SINCE;
