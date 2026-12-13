/**
 * F4-M2 (REQ-F4-108): CST do ICMS do CT-e → grupo do leiaute, e montagem do grupo em tag + unidade (ONB-012: dinheiro
 * `_cents`, alíquota `_ppm`).
 *
 * Fonte: PL CT-e 4.00 com a NT 2026.004 RTC v1.01 (`evidencias/F04/K2/fontes/cte-schemas-nt-2026-004-v1.01`,
 * `cteTiposBasico_v4.00.xsd`, tipo `TImp`) e MOC CT-e 4.00 Anexo I, campos 198–233:
 * - ICMS00  (CST 00): tributação normal — vBC, pICMS, vICMS;
 * - ICMS20  (CST 20): base reduzida — pRedBC, vBC, pICMS, vICMS;
 * - ICMS45  (CST 40 isenção, 41 não tributada, 51 diferido): sem valor;
 * - ICMS60  (CST 60): ICMS cobrado por substituição tributária, responsabilidade do tomador — vBCSTRet, vICMSSTRet,
 *   pICMSSTRet (e vCred do Convênio 106/96, que o DZ23 não calcula);
 * - ICMS90  (CST 90): outros — pRedBC opcional, vBC, pICMS, vICMS (vCred, crédito outorgado/presumido, não calculado);
 * - ICMSOutraUF (CST 90): ICMS devido à UF de início quando diferente da do emitente — pRedBCOutraUF, vBCOutraUF,
 *   pICMSOutraUF, vICMSOutraUF;
 * - ICMSSN (CST 90 pelo XSD; o texto do MOC, D36, diz "01") com indSN = 1: Simples Nacional, sem destaque.
 * Percentuais do leiaute têm 2 casas (TDec_0302): ppm múltiplo de 100, senão o cálculo recusa (não cabe no XML).
 *
 * Cópias sem alteração em `referencia/tabelas-fiscais/originais/transporte/` (SHA-256):
 * - MOC CT-e 4.00 Anexo I (`moc-cte-4.00-anexo1.pdf`): 3ce1914e5171908f5e6b9f311b19ebb8562ce6b2a0084c541e3ad0b0ced65c9b;
 * - schemas PL CT-e 4.00 + NT 2026.004 RTC v1.01 (`schemas-cte-nt-2026-004-v1.01.zip`):
 *   88f3e1f94e7c7d26b3e47367d273c303fe2b4643bf2bf01c4cdbf5f05b4e7714;
 * - NT CT-e 2025.001 v1.14b (grupo IBSCBS, vTotDFe): c664274f51ef2efee5e9bf934fb18cf1a78289592420a6cf3efb2eba2c95ce70;
 * - NT CT-e 2026.005 v1.01 (Simples): 38da0893a740784df85e21e4b939ab151ce93b6da3a0b75a371b431d6b16b7f6.
 */

import type { TaxGapCode } from '../calculation.types.js';
import type { TaxKind } from '../../tax-rules/tax-rule.types.js';

export interface TransportGap {
  code: TaxGapCode;
  taxKind: TaxKind | null;
  message: string;
  ruleIds?: string[];
}

export const CTE_ICMS_GROUPS = ['ICMS00', 'ICMS20', 'ICMS45', 'ICMS60', 'ICMS90', 'ICMSOutraUF', 'ICMSSN'] as const;
export type CteIcmsGroup = (typeof CTE_ICMS_GROUPS)[number];

/** CST do ICMS que o CT-e aceita (enumerações do `TImp`) e o grupo de cada um (UF de início = UF do emitente). */
export const CTE_ICMS_CST_GROUP: Readonly<Record<string, Exclude<CteIcmsGroup, 'ICMSOutraUF' | 'ICMSSN'>>> = Object.freeze({
  '00': 'ICMS00',
  '20': 'ICMS20',
  '40': 'ICMS45',
  '41': 'ICMS45',
  '51': 'ICMS45',
  '60': 'ICMS60',
  '90': 'ICMS90',
});

/** CST gravado no ICMSSN e no ICMSOutraUF (enumeração única do XSD). */
export const CTE_ICMS_SN_CST = '90';
export const CTE_ICMS_OTHER_UF_CST = '90';

export const MOC_CTE_TIMP = 'MOC CT-e 4.00 Anexo I (imp/ICMS, campos 198–233) e PL CT-e 4.00 (TImp)';

/** Cabe nas 2 casas do percentual do leiaute (TDec_0302)? */
export const fitsTwoDecimals = (ppm: number) => Number.isSafeInteger(ppm) && ppm >= 0 && ppm % 100 === 0;

export interface IcmsGroupValues {
  group: CteIcmsGroup;
  cst: string;
  baseCents: number;
  ratePpm: number | null;
  reductionPpm: number | null;
  amountCents: number;
}

/** Grupo `imp/ICMS` com UM filho, em tag + unidade. */
export function icmsGroupOf(values: IcmsGroupValues): Record<string, Record<string, unknown>> {
  const { group, cst, baseCents, ratePpm, reductionPpm, amountCents } = values;
  switch (group) {
    case 'ICMS00':
      return { ICMS00: { CST: cst, vBC_cents: baseCents, pICMS_ppm: ratePpm, vICMS_cents: amountCents } };
    case 'ICMS20':
      return { ICMS20: { CST: cst, pRedBC_ppm: reductionPpm, vBC_cents: baseCents, pICMS_ppm: ratePpm, vICMS_cents: amountCents } };
    case 'ICMS45':
      return { ICMS45: { CST: cst } };
    case 'ICMS60':
      return { ICMS60: { CST: cst, vBCSTRet_cents: baseCents, vICMSSTRet_cents: amountCents, pICMSSTRet_ppm: ratePpm } };
    case 'ICMS90':
      return { ICMS90: { CST: cst, ...(reductionPpm ? { pRedBC_ppm: reductionPpm } : {}), vBC_cents: baseCents, pICMS_ppm: ratePpm, vICMS_cents: amountCents } };
    case 'ICMSOutraUF':
      return { ICMSOutraUF: { CST: cst, ...(reductionPpm ? { pRedBCOutraUF_ppm: reductionPpm } : {}), vBCOutraUF_cents: baseCents, pICMSOutraUF_ppm: ratePpm,
        vICMSOutraUF_cents: amountCents } };
    case 'ICMSSN':
      return { ICMSSN: { CST: cst, indSN: '1' } };
  }
}
