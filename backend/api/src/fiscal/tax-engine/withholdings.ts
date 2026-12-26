/**
 * F4-C3: retenções federais na NFS-e (o tomador retém; a pessoa marca na prévia — o DZ23 não adivinha a natureza do
 * serviço nem quem é o tomador). As alíquotas vêm das regras (catálogo nacional, `nacionais.json`); a dispensa e as
 * exclusões vêm do ato, com o arquivo oficial guardado (`referencia/tabelas-fiscais/originais/regras-fiscais/`):
 *
 * - PJ de direito privado (Lei 10.833/2003, arts. 30 a 32; `planalto-lei-10833-2003-cofins/l10833compilado.htm`):
 *   PIS 0,65%, COFINS 3%, CSLL 1% (art. 31); dispensa da retenção de valor IGUAL OU INFERIOR a R$ 10,00 (art. 31, § 3º,
 *   soma das três); prestador optante pelo Simples não sofre retenção (art. 32, III).
 * - Órgão da administração pública federal (IN RFB 1.234/2012, arts. 2º a 4º; `rfb-in-1234-2012/…multivigente.json`):
 *   CSLL 1%, COFINS 3%, PIS 0,65% (art. 3º, §§ 3º e 4º) e o IR pela alíquota do Anexo I conforme a natureza (regra da
 *   empresa: o motor recusa a regra nacional do IR aqui); dispensa de valor INFERIOR a R$ 10,00 (art. 3º, § 6º, soma
 *   de IR e contribuições); Simples fora (art. 4º, XI).
 * - Desde 01/01/2027 (LC 214, arts. 502, 509 e 544, III; IN RFB 2.356/2026) não há PIS nem COFINS a reter: ficam a CSLL e o IR. O fim está
 *   nas regras do catálogo. A base da retenção quando a CBS e o IBS são cobrados é conferida em `calculate.ts`.
 * - IRRF de serviço profissional (Decreto 9.580/2018, art. 714): sem dispensa aplicada (a do art. 67 da Lei 9.430/1996 é
 *   para rendimento da declaração de ajuste da pessoa física).
 * - INSS na cessão de mão de obra (IN RFB 2.110/2022, art. 110): 11% do valor bruto. A dispensa do art. 115, I depende do
 *   "limite mínimo estabelecido pela RFB para recolhimento", que não está nas fontes: o motor só AVISA abaixo de R$ 10,00.
 *
 * Base de cada retenção: valor do serviço do item (bruto − desconto incondicional). Linhas por item (NBR 5891), dispensa
 * conferida no total da nota.
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { RULE_EFFECT_TAGS } from './ibs-cbs.js';
import { line, lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { TaxKind, TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, ItemTaxLine, WithholdingInput } from './calculation.types.js';
import type { CalculationLog } from './rule-lookup.js';

/** Dispensas de retenção (ato, artigo, arquivo oficial e SHA-256 conferidos pelo teste contra a pasta dos originais). */
export const WITHHOLDING_WAIVERS = Object.freeze({
  pj_privada: Object.freeze({
    act: 'Lei nº 10.833, de 29 de dezembro de 2003',
    article: 'art. 31, § 3º',
    documentFile: 'regras-fiscais/planalto-lei-10833-2003-cofins/l10833compilado.htm',
    documentSha256: '841cd4338501ef799302d1fbc55118332db556afd32fbe80436bc55e8fed53ff',
    limitCents: 1000,
    /** "valor igual ou inferior" */
    inclusive: true,
  }),
  orgao_federal: Object.freeze({
    act: 'Instrução Normativa RFB nº 1.234, de 11 de janeiro de 2012',
    article: 'art. 3º, § 6º',
    documentFile: 'regras-fiscais/rfb-in-1234-2012/in-rfb-1234-2012-multivigente.json',
    documentSha256: 'dd756b01917aa0dd85ebc2ebce1dd308a459700a384dd8b9f5072f61ef0b353c',
    limitCents: 1000,
    /** "valor inferior" */
    inclusive: false,
  }),
  inss_aviso: Object.freeze({
    act: 'Instrução Normativa RFB nº 2.110 (17 de outubro, multivigente)',
    article: 'art. 115, I',
    /** O mesmo arquivo oficial da regra nacional do INSS (`documentFile` dela no nacionais.json). */
    documentRuleId: 'nacional.inss.cessao-mao-de-obra',
    documentSha256: '9efd3fb4cd6254218c24822177382aee676e6024b680b3dc44d7648629752b07',
    limitCents: 1000,
    inclusive: false,
  }),
});

export interface WithholdingItem {
  itemId: string;
  netCents: number;
  match: TaxRuleMatch;
}

/** Dispensado? (`inclusive`: até o limite, inclusive; senão só abaixo.) */
export function waived(totalCents: number, waiver: { limitCents: number; inclusive: boolean }): boolean {
  return waiver.inclusive ? totalCents <= waiver.limitCents : totalCents < waiver.limitCents;
}

const brl = (cents: number) => `R$ ${Math.trunc(cents / 100)},${String(cents % 100).padStart(2, '0')}`;

/**
 * Linhas de retenção por item (todas `withheld = true`). `simplesProvider`: o prestador é do Simples (Lei 10.833,
 * art. 32, III; IN RFB 1.234, art. 4º, XI).
 */
export async function computeWithholdings(resolve: BoundTaxRuleResolve, context: { factDate: string; knownAt: Date; ufOrigin: string;
  withholding: WithholdingInput; simplesProvider: boolean; items: readonly WithholdingItem[] }, log: CalculationLog): Promise<Map<string, ItemTaxLine[]>> {
  const out = new Map<string, ItemTaxLine[]>(context.items.map((item) => [item.itemId, []]));
  const { withholding } = context;

  const perItem = async (taxKind: TaxKind, options: { requireCompanyRule?: string } = {}) => {
    const lines: Array<{ itemId: string; line: ItemTaxLine }> = [];
    for (const item of context.items) {
      const rule = await lookupRule(resolve, { taxKind, factDate: context.factDate, knownAt: context.knownAt, match: item.match,
        jurisdiction: { uf: context.ufOrigin } }, log, { itemId: item.itemId });
      if (!rule) continue;
      // PIS e COFINS retidos: extintos por regra com fonte e vigência (LC 214, art. 509). Sem linha e sem lacuna.
      if (rule.ratePpm === null && rule.scenarios.includes(RULE_EFFECT_TAGS.ended)) {
        log.use(refOf(rule));
        continue;
      }
      if (options.requireCompanyRule && rule.scope.kind === 'nacional') {
        log.gap('TAX_RULE_NOT_APPLICABLE', item.itemId, taxKind, `Item ${item.itemId}: ${options.requireCompanyRule}`, [`${rule.id}@v${rule.version}`]);
        continue;
      }
      const ratePpm = rateOf(rule, log, item.itemId);
      if (ratePpm === null) continue;
      const ref = log.use(refOf(rule));
      lines.push({ itemId: item.itemId, line: line(taxKind, ref, { cst: null, baseCents: item.netCents, ratePpm,
        amountCents: taxOf(item.netCents, ratePpm), withheld: true }) });
    }
    return lines;
  };
  const keep = (lines: Array<{ itemId: string; line: ItemTaxLine }>) => {
    for (const entry of lines) out.get(entry.itemId)!.push(entry.line);
  };
  const total = (lines: Array<{ line: ItemTaxLine }>) => lines.reduce((sum, entry) => sum + entry.line.amountCents, 0);

  if (withholding.federal !== 'nenhuma') {
    const waiver = WITHHOLDING_WAIVERS[withholding.federal];
    if (context.simplesProvider) {
      log.warnings.push(`Prestador optante pelo Simples: sem retenção de PIS, COFINS e CSLL (${withholding.federal === 'pj_privada'
        ? 'Lei 10.833, art. 32, III' : 'IN RFB 1.234, art. 4º, XI'}).`);
    } else {
      const group = [...await perItem('pis_retido'), ...await perItem('cofins_retido'), ...await perItem('csll')];
      if (withholding.federal === 'orgao_federal') {
        group.push(...await perItem('irrf', { requireCompanyRule: 'órgão federal retém o IR pela alíquota do Anexo I da IN RFB 1.234 conforme a natureza do '
          + 'serviço. Cadastre a regra de IRRF da empresa para esta operação (o contador valida).' }));
      }
      const sum = total(group);
      if (group.length > 0 && waived(sum, waiver)) {
        log.warnings.push(`Retenção de ${brl(sum)} dispensada (${waiver.act.split(',')[0]}, ${waiver.article}): `
          + `${waiver.inclusive ? 'igual ou inferior' : 'inferior'} a ${brl(waiver.limitCents)}.`);
      } else {
        keep(group);
      }
    }
  }
  if (withholding.irrf && withholding.federal !== 'orgao_federal') keep(await perItem('irrf'));
  if (withholding.inss) {
    const inss = await perItem('inss');
    const sum = total(inss);
    if (inss.length > 0 && waived(sum, WITHHOLDING_WAIVERS.inss_aviso)) {
      log.warnings.push(`INSS retido de ${brl(sum)}: abaixo de ${brl(WITHHOLDING_WAIVERS.inss_aviso.limitCents)} a IN RFB 2.110 (art. 115, I) pode dispensar a `
        + 'retenção pelo limite mínimo de recolhimento da RFB, que não está nas fontes do DZ23. Confirme com o contador.');
    }
    keep(inss);
  }
  return out;
}
