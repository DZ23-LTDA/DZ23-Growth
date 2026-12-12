/**
 * F4-SRV-TELAS (A4): IBS e CBS destacados de uma nota, lidos do snapshot do cálculo (`fiscal_tax_calculations.result`, C1).
 * IBS = `ibs_uf` + `ibs_mun`; CBS = `cbs`. FIX-CODEX-O6 (C12): "há destaque" só quando algum item tem LINHA de um desses
 * tributos (o motor inicializa os totais de todos os tributos em zero, então o total sozinho não distingue "sem destaque"
 * de "destaque calculado em zero"). Sem linha: `null`. A consulta do Postgres (`fiscal-document.repository.ts`) faz a
 * MESMA conta em SQL; o repositório em memória usa esta função.
 */

import type { FiscalReformTaxes } from './fiscal-document.types.js';

const REFORM_KINDS: readonly string[] = ['cbs', 'ibs_uf', 'ibs_mun'];

function amountOf(totals: Record<string, unknown>, kind: string): number {
  const entry = totals[kind];
  if (!entry || typeof entry !== 'object') return 0;
  const amount = (entry as { amountCents?: unknown }).amountCents;
  return typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0 ? amount : 0;
}

function hasReformLine(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    const taxes = item && typeof item === 'object' ? (item as { taxes?: unknown }).taxes : null;
    return Array.isArray(taxes) && taxes.some((line) => line && typeof line === 'object' && REFORM_KINDS.includes(String((line as { taxKind?: unknown }).taxKind)));
  });
}

export function reformTaxesOf(result: { items?: unknown; totals?: Record<string, unknown> | null } | null | undefined): FiscalReformTaxes | null {
  if (!result || typeof result !== 'object' || !hasReformLine(result.items)) return null;
  const totals = result.totals && typeof result.totals === 'object' ? result.totals : {};
  return { ibsCents: amountOf(totals, 'ibs_uf') + amountOf(totals, 'ibs_mun'), cbsCents: amountOf(totals, 'cbs') };
}
