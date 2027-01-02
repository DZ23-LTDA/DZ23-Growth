/**
 * F4-102 (ONB-014): valor calculado pelo DZ23 × valor apurado pela autoridade (prefeitura ou SEFIN nacional), na mesma nota.
 * O valor do DZ23 sai do cálculo gravado na emissão, com a mesma conta da visão da NFS-e (`nfse-view.ts`, `conference`): base do ISS e,
 * quando há cobrança, o valor do ISS; CBS, IBS e o total que o cliente paga. Antes do início da cobrança da CBS e do IBS o total da nota soma o
 * destaque (Anexo I v1.02, E1555), e o que se cobra é o líquido: compara-se o líquido. Serve à emissão e à reconsulta. Só compara: a situação da nota, o título e o cálculo não mudam.
 */
import { authorityDivergences } from '../providers/open-notas/v2/status-v2.js';
import { reformCharges } from '../tax-rules/reform-calendar.js';

import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';
import type { FiscalDocumentTotals, FiscalDocumentType } from './fiscal-document.types.js';

export type AuthorityField = 'vBC' | 'vISSQN' | 'vCBS' | 'vIBSTot' | 'vLiq' | 'vTotNF';
export type AuthorityDivergence = { field: AuthorityField; dz23Cents: number; authorityCents: number };
export type AuthorityDivergenceRecord = AuthorityDivergence & { detectedAt: string; reviewedAt: string | null; reviewedBy: string | null };

export const AUTHORITY_DIVERGENCE_CODE = 'FISCAL_AUTHORITY_VALUE_DIFFERS';

const FIELD_LABEL: Record<AuthorityField, string> = {
  vBC: 'base do ISS', vISSQN: 'valor do ISS', vCBS: 'valor da CBS', vIBSTot: 'valor do IBS', vLiq: 'valor líquido', vTotNF: 'total da nota',
};
const brl = (cents: number): string => `R$ ${Math.trunc(cents / 100).toLocaleString('pt-BR')},${String(cents % 100).padStart(2, '0')}`;

type Line = { taxKind: string; baseCents: number; amountCents: number; informative: boolean; withheld: boolean };

/** O que da nota entra na comparação. */
export type ComparedNote = { type: FiscalDocumentType; factDate: string; totals: FiscalDocumentTotals };

function issOf(result: TaxCalculationSnapshotInput['result']): Record<string, number> {
  const items = (result.items ?? []) as ReadonlyArray<{ taxes: readonly Line[] }>;
  const lines = items.flatMap((item) => item.taxes.filter((line) => line.taxKind === 'iss'));
  if (lines.length === 0) return {};
  const sum = (pick: (line: Line) => number) => lines.reduce((total, line) => total + pick(line), 0);
  const charged = lines.every((line) => !line.informative || line.withheld);
  return { vBC_cents: sum((line) => line.baseCents), ...(charged ? { vISSQN_cents: sum((line) => line.amountCents) } : {}) };
}

function conferenceOf(note: ComparedNote, result: TaxCalculationSnapshotInput['result']): Record<string, number> {
  if (note.type !== 'nfse' && note.type !== 'nfse_nacional') return {};
  const charges = reformCharges(note.factDate);
  const items = (result.items ?? []) as ReadonlyArray<{ taxes: readonly Line[] }>;
  const reform = (tag: string, kinds: readonly string[]): Record<string, number> => {
    const lines = items.flatMap((item) => item.taxes.filter((line) => kinds.includes(line.taxKind)));
    // Com a cobrança em vigor, nota sem linha de CBS ou IBS cobrou zero; antes, sem linha não há destaque a conferir.
    return lines.length === 0 && !charges ? {} : { [tag]: lines.reduce((total, line) => total + line.amountCents, 0) };
  };
  const { documentCents, withheldCents, payableCents } = note.totals;
  return {
    ...issOf(result), ...reform('vCBS_cents', ['cbs']), ...reform('vIBSTot_cents', ['ibs_uf', 'ibs_mun']),
    vLiq_cents: documentCents - withheldCents, ...(charges ? { vTotNF_cents: (payableCents ?? documentCents) - withheldCents } : {}),
  };
}

/** As diferenças desta resposta do emissor; só valor em centavos inteiros e não negativo conta. */
export function compareAuthorityValues(
  note: ComparedNote, result: TaxCalculationSnapshotInput['result'], raw: Record<string, unknown>,
): AuthorityDivergence[] {
  return authorityDivergences(conferenceOf(note, result), raw)
    .filter((item) => item.autoridade >= 0)
    .map((item) => ({ field: item.tag.replace(/_cents$/u, '') as AuthorityField, dz23Cents: item.dz23, authorityCents: item.autoridade }));
}

export function authorityDivergenceMessage(type: FiscalDocumentType, divergences: readonly AuthorityDivergence[]): string {
  const values = divergences.map((item) => `${FIELD_LABEL[item.field]} de ${brl(item.authorityCents)} e o DZ23 calculou ${brl(item.dz23Cents)}`).join('; ');
  return `${type === 'nfse' ? 'A prefeitura' : 'A SEFIN nacional'} apurou ${values}. A nota e o financeiro não mudaram: confira com o contador.`;
}
