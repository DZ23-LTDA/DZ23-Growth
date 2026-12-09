import type { PdfBatch, PdfLine, PdfReviewLineInput } from "./api";

/**
 * F3-I3 — a conta da conferência do extrato em PDF: o que vale de cada linha (leitura + correções da pessoa), os totais da caixa
 * (centavos inteiros) e o corpo que vai ao servidor. Sem React: dá para testar a soma sozinha.
 */

/** O que a pessoa mudou numa linha (só o que difere do que foi lido do PDF). `null` = apagou o campo. */
export interface LineEdit {
  decision?: "importar" | "excluir";
  postedOn?: string | null;
  amountCents?: number | null;
  description?: string;
}

export interface EffectiveLine {
  line: PdfLine;
  postedOn: string | null;
  amountCents: number | null;
  description: string;
  /** `null` = linha marcada que ainda espera decisão. */
  decision: "importar" | "excluir" | null;
  edited: boolean;
}

export function effectiveLine(line: PdfLine, edit: LineEdit | undefined): EffectiveLine {
  const decision = edit?.decision ?? (line.decision !== "pendente" ? line.decision : line.reasons.length === 0 ? "importar" : null);
  return {
    line,
    postedOn: edit && "postedOn" in edit ? edit.postedOn ?? null : line.postedOn,
    amountCents: edit && "amountCents" in edit ? edit.amountCents ?? null : line.amountCents,
    description: edit?.description ?? line.description,
    decision,
    edited: Boolean(edit && ("postedOn" in edit || "amountCents" in edit || edit.description !== undefined)),
  };
}

export interface PdfTotals {
  importCount: number;
  sumCents: number;
  /** (saldo final − saldo inicial) − soma; `null` quando o PDF não trouxe os saldos. */
  differenceCents: number | null;
  undecided: number;
  incomplete: number;
}

/** Totais da caixa: tudo em centavos inteiros (`number` seguro), nunca ponto flutuante. */
export function computeTotals(batch: Pick<PdfBatch, "openingBalanceCents" | "closingBalanceCents">, lines: readonly EffectiveLine[]): PdfTotals {
  const toImport = lines.filter((entry) => entry.decision === "importar");
  const sumCents = toImport.reduce((sum, entry) => sum + (entry.amountCents ?? 0), 0);
  const known = batch.openingBalanceCents !== null && batch.closingBalanceCents !== null;
  return {
    importCount: toImport.length,
    sumCents,
    differenceCents: known ? (batch.closingBalanceCents! - batch.openingBalanceCents!) - sumCents : null,
    undecided: lines.filter((entry) => entry.decision === null).length,
    incomplete: toImport.filter((entry) => entry.postedOn === null || entry.amountCents === null || entry.amountCents === 0).length,
  };
}

/** O corpo do envio: só as linhas com decisão explícita ou correção. */
export function buildReviewLines(lines: readonly EffectiveLine[], edits: Readonly<Record<string, LineEdit>>): PdfReviewLineInput[] {
  const result: PdfReviewLineInput[] = [];
  for (const entry of lines) {
    const edit = edits[entry.line.id];
    const explicit = entry.line.reasons.length > 0 || edit !== undefined;
    if (!explicit || entry.decision === null) continue;
    const item: PdfReviewLineInput = { id: entry.line.id, decision: entry.decision };
    if (edit && "postedOn" in edit && edit.postedOn) item.postedOn = edit.postedOn;
    if (edit && "amountCents" in edit && edit.amountCents) item.amountCents = edit.amountCents;
    if (edit?.description !== undefined && edit.description.trim()) item.description = edit.description.trim();
    result.push(item);
  }
  return result;
}

