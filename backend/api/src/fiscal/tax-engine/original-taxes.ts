/**
 * FIX-R27-JAN (R-27-34): ICMS da devolução copiado da nota ORIGINAL (base, alíquota, redução, diferencial e fundo de pobreza) e, na
 * devolução de venda, PIS e COFINS.
 *
 * Fontes (cópias e SHA-256 em `evidencias/R27/FIX-R27-JAN`):
 * - ICMS interestadual: Convênio ICMS 54/00, cláusula primeira (mesma base e mesma alíquota do documento anterior);
 * - ICMS interno: regulamento de cada estado; em SP, RICMS/SP, arts. 4º, IV, e 57, e Respostas à Consulta 23156/2021 (a alíquota mudou
 *   entre a compra e a devolução: vale a da original) e 33626/2026 (devolução parcial, proporcional);
 * - PIS e COFINS: Lei 10.833/2003, art. 3º, § 18 (alíquota incidente na venda) e Lei 9.718/1998, art. 3º, § 2º, I.
 *
 * O CST continua sendo o da regra de devolução, que o contador valida. Se ele não combina com o que a original tem, o cálculo recusa e
 * diz o que trocar. ICMS-ST e IPI não são copiados: seguem a regra de hoje em 2026 e estão travados a partir da virada.
 */
import { itemLabel } from './rule-lookup.js';

import type { OriginalTaxes } from './calculation.types.js';

const NEEDS_OWN: readonly string[] = ['tributada', 'tributada_st', 'reduzida', 'reduzida_st'];
const NEEDS_CREDIT: readonly string[] = ['credito', 'credito_st'];

/** A regra de devolução serve para o ICMS que a original tem? `gap` recusa; `warning` só avisa. */
export function originalIcmsConflict(original: OriginalTaxes | null, behavior: string, code: string, itemId: string): { gap?: string; warning?: string } {
  const label = itemLabel(itemId);
  const highlights = NEEDS_OWN.includes(behavior);
  const credits = NEEDS_CREDIT.includes(behavior);
  if (original === null) {
    const text = `${label}: o DZ23 não conseguiu copiar o ICMS da nota original (falta base, alíquota ou valor, ou há um caso especial, como diferimento ou desoneração).`;
    return highlights || credits ? { gap: `${text} Fale com o contador e emita esta devolução fora do DZ23.` } : { warning: `${text} Confira com o contador antes de emitir.` };
  }
  const line = original.lines.find((entry) => entry.taxKind === 'icms');
  const own = line && !line.informative ? line : undefined;
  if (highlights) {
    if (!own) return { gap: `${label}: a nota original não destacou ICMS neste item, e a regra de devolução usa o CST ${code}, que destaca. Escolha uma regra de devolução com CST sem ICMS (o contador valida).` };
    const reduced = (own.detail?.baseReductionPpm ?? 0) > 0;
    const wantsReduction = behavior === 'reduzida' || behavior === 'reduzida_st';
    const withSt = behavior.endsWith('_st');
    if (reduced && !wantsReduction) {
      return { gap: `${label}: a nota original teve redução da base do ICMS, e a regra de devolução usa o CST ${code}, sem redução. Escolha uma regra de devolução com CST ${withSt ? '70' : '20'} (o contador valida).` };
    }
    if (!reduced && wantsReduction) {
      return { gap: `${label}: a nota original não teve redução da base do ICMS, e a regra de devolução usa o CST ${code}, com redução. Escolha uma regra de devolução com CST ${withSt ? '10' : '00'} (o contador valida).` };
    }
    return {};
  }
  if (credits && !line?.informative) {
    return { gap: `${label}: a nota original não deu crédito de ICMS do Simples neste item, e a regra de devolução usa o CSOSN ${code}, com crédito. Escolha uma regra de devolução com CSOSN sem crédito (o contador valida).` };
  }
  if (own && own.amountCents > 0) {
    return { warning: `${label}: a nota original destacou ICMS, e a regra de devolução (${code}) não destaca. Quem recebe a devolução pode precisar do imposto na nota: confirme com o contador antes de emitir.` };
  }
  return {};
}
