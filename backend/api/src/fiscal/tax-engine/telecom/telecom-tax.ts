/**
 * F4-M5 (REQ-F4-112): impostos da NFCom — ICMS, PIS, COFINS e IBS/CBS pelo núcleo das notas por contrato
 * (`utility/utility-tax.ts`, que reusa a C3 e a C4), mais o que é só da NFCom:
 * - cClass do item conferido na tabela oficial `nfcom_cclass` pela data do fato (MOC NFCom 1.00a Anexo I, campo 94, regra
 *   G83 / rejeição 276); fora da tabela vigente → recusa com o código;
 * - FUST e FUNTTEL (grupos `imposto/FUST` e `imposto/FUNTTEL`, campos 165–172): `pendente_fonte` — a Lei 9.998/2000 (FUST),
 *   a Lei 10.052/2000 (FUNTTEL) e os regulamentos vigentes ainda não foram baixados (PEND-55; contrato §5.2). Item que o
 *   contador marcou com FUST/FUNTTEL recusa o cálculo com a lei que falta — nunca alíquota inventada.
 * Puro: sem banco, sem relógio.
 */
import { calculateUtilityTaxes } from '../utility/utility-tax.js';

import type { FiscalProfileVersion, OperationRule } from '../../profile/fiscal-profile.types.js';
import type { TaxGap } from '../calculation.types.js';
import type { UtilityTaxDependencies, UtilityTaxOutcome } from '../utility/utility-tax.js';

export interface TelecomTaxItem {
  itemId: string;
  /** vProd do item, em centavos. */
  valueCents: number;
  /** cClass do perfil da NFCom do serviço (7 dígitos). */
  cClass: string;
  /** O contador marcou que o item tem FUST/FUNTTEL destacado. */
  fustFunttel: boolean;
}

export interface TelecomTaxInput {
  factDate: string;
  knownAt: Date;
  establishment: { id: string; uf: string; cityIbge: string; profile: FiscalProfileVersion };
  /** Local do consumo: município da instalação do assinante. */
  consumer: { uf: string; cityIbge: string };
  /** Regra por operação "Serviço de comunicação" (C2) vigente na data do fato. */
  operation: OperationRule;
  items: TelecomTaxItem[];
}

/** Atos que faltam para o FUST e o FUNTTEL (PEND-55). */
export const FUST_FUNTTEL_PENDING_SOURCE = 'Lei 9.998/2000 (FUST) e Lei 10.052/2000 (FUNTTEL), com os regulamentos vigentes (Planalto/Anatel)';

const BR_DATE = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

async function cClassGaps(input: TelecomTaxInput, deps: UtilityTaxDependencies): Promise<TaxGap[]> {
  const gaps: TaxGap[] = [];
  for (const item of input.items) {
    const where = `Item ${item.itemId}`;
    if (!/^[0-9]{7}$/u.test(item.cClass ?? '')) {
      gaps.push({ code: 'TAX_SETUP_MISSING', itemId: item.itemId, taxKind: null,
        message: `${where}: o cClass da NFCom deve ter 7 dígitos (MOC NFCom 1.00a Anexo I, campo 94). Corrija o perfil do serviço.` });
      continue;
    }
    const status = await deps.codes('nfcom_cclass', item.cClass, input.factDate);
    if (status.status === 'valid') continue;
    if (status.status === 'not_valid_on') {
      gaps.push({ code: 'FISCAL_CODE_NOT_VALID_ON', itemId: item.itemId, taxKind: null,
        message: `${where}: o cClass ${item.cClass} não vale em ${BR_DATE(input.factDate)} na tabela oficial da NFCom. Troque pelo código vigente.` });
    } else if (status.status === 'not_found') {
      gaps.push({ code: 'FISCAL_CODE_NOT_FOUND', itemId: item.itemId, taxKind: null,
        message: `${where}: o cClass ${item.cClass} não está na tabela oficial carregada (Informe Técnico de atualização da cClass; a tabela-base ainda não tem `
          + 'arquivo oficial — PEND-58). Confira o perfil do serviço.' });
    } else {
      gaps.push({ code: 'FISCAL_CODE_TABLE_MISSING', itemId: item.itemId, taxKind: null,
        message: `${where}: a tabela oficial de cClass da NFCom não foi carregada. Carregue as tabelas fiscais.` });
    }
  }
  return gaps;
}

function fustGaps(input: TelecomTaxInput): TaxGap[] {
  return input.items.filter((item) => item.fustFunttel).map((item) => ({
    code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE' as const, itemId: item.itemId, taxKind: null,
    message: `Item ${item.itemId}: FUST e FUNTTEL aguardando ato oficial — falta baixar a ${FUST_FUNTTEL_PENDING_SOURCE} (PEND-55). `
      + 'Sem a fonte o DZ23 não calcula o FUST/FUNTTEL; nada foi enviado.',
  }));
}

/**
 * ICMS, PIS, COFINS e IBS/CBS por item da NFCom, com o cClass conferido e o FUST/FUNTTEL `pendente_fonte`. Recusa com
 * TODAS as lacunas juntas (`{ ok: false, gaps }`).
 */
export async function calculateTelecomTaxes(input: TelecomTaxInput, deps: UtilityTaxDependencies): Promise<UtilityTaxOutcome> {
  // Insumo malformado (sem lista de itens) não confere código: o núcleo recusa com o motivo (400).
  const wellFormed = Array.isArray(input?.items) && input.items.every((item) => item && typeof item === 'object');
  const extra = wellFormed && typeof deps?.codes === 'function' ? [...await cClassGaps(input, deps), ...fustGaps(input)] : [];
  return calculateUtilityTaxes({
    model: 'nfcom', factDate: input?.factDate, knownAt: input?.knownAt, establishment: input?.establishment, consumer: input?.consumer,
    operation: input?.operation, items: wellFormed ? input.items.map((item) => ({ itemId: item.itemId, valueCents: item.valueCents })) : [],
  }, deps, extra);
}
