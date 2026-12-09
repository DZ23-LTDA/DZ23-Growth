/**
 * F3-I7 — faixas de alçada do pagamento em lote (E8), conferidas na tela com as mesmas regras do servidor
 * (`validateApprovalPolicies`): a 1ª faixa começa em R$ 0,00; a próxima começa 1 centavo depois do fim da
 * anterior (sem buraco, sem sobreposição); a última não tem teto; cada faixa exige de 1 a 3 aprovações; até 10 faixas.
 * Dinheiro em centavos inteiros; o texto do campo só é convertido aqui.
 */
import { centsToInput, parseMoneyCents } from "@/features/finance/format";

import type { ApprovalPolicy } from "./api";

export const MAX_RANGES = 10;
export const MAX_APPROVALS = 3;

export interface RangeRow {
  /** Id só da tela (chave de lista e ligação do erro). */
  key: string;
  minText: string;
  maxText: string;
  noCeiling: boolean;
  approvals: number;
  /** O começo é "1 centavo depois do fim da faixa de cima" e acompanha quando ela muda; digitar nele desliga o automático. */
  minAuto?: boolean;
}

export interface RangeCheck {
  /** Erro por faixa (chave = `RangeRow.key`). */
  rows: Map<string, string[]>;
  /** Erros que não são de uma faixa só. */
  general: string[];
  /** Faixas convertidas e em ordem; `null` quando algo está inválido. */
  policies: ApprovalPolicy[] | null;
}

let counter = 0;
export const newRowKey = (): string => `faixa-${++counter}`;

export function rowsFromPolicies(policies: readonly ApprovalPolicy[]): RangeRow[] {
  return policies.map((policy, index) => ({
    key: newRowKey(),
    minAuto: index > 0 && policies[index - 1]!.maxCents !== null && policy.minCents === policies[index - 1]!.maxCents! + 1,
    minText: centsToInput(policy.minCents),
    maxText: policy.maxCents === null ? "" : centsToInput(policy.maxCents),
    noCeiling: policy.maxCents === null,
    approvals: policy.requiredApprovals,
  }));
}

const brl = (cents: number): string => `R$ ${centsToInput(cents)}`;

function parseField(text: string): number | null | "empty" {
  if (text.trim() === "") return "empty";
  return parseMoneyCents(text);
}

/** Confere as faixas como estão na tela. Os erros falam do que a pessoa digitou, em reais. */
export function checkRanges(rows: readonly RangeRow[]): RangeCheck {
  const errors = new Map<string, string[]>();
  const general: string[] = [];
  const add = (key: string, message: string) => errors.set(key, [...(errors.get(key) ?? []), message]);

  if (rows.length === 0) general.push("Cadastre pelo menos uma faixa.");
  if (rows.length > MAX_RANGES) general.push(`No máximo ${MAX_RANGES} faixas.`);

  type Parsed = { row: RangeRow; min: number; max: number | null };
  const parsed: Parsed[] = [];
  for (const row of rows) {
    const min = parseField(row.minText);
    const max = row.noCeiling ? null : parseField(row.maxText);
    let valid = true;
    if (min === "empty") { add(row.key, "Informe a partir de quanto vale esta faixa."); valid = false; }
    else if (min === null) { add(row.key, "Valor inicial inválido. Use reais, por exemplo 5.000,00."); valid = false; }
    if (!row.noCeiling) {
      if (max === "empty") { add(row.key, "Informe até quanto vai esta faixa (ou marque “Sem teto”)."); valid = false; }
      else if (max === null) { add(row.key, "Valor final inválido. Use reais, por exemplo 5.000,00."); valid = false; }
    }
    if (!Number.isInteger(row.approvals) || row.approvals < 1 || row.approvals > MAX_APPROVALS) {
      add(row.key, `Cada faixa exige de 1 a ${MAX_APPROVALS} aprovações.`);
      valid = false;
    }
    if (valid && typeof min === "number" && (max === null || typeof max === "number")) {
      if (max !== null && max < min) { add(row.key, `O valor final (${brl(max)}) não pode ser menor que o inicial (${brl(min)}).`); valid = false; }
      if (valid) parsed.push({ row, min, max });
    }
  }

  if (parsed.length === rows.length && rows.length > 0) {
    const sorted = [...parsed].sort((a, b) => a.min - b.min);
    if (sorted[0]!.min !== 0) add(sorted[0]!.row.key, "A primeira faixa começa em R$ 0,00.");
    for (let i = 1; i < sorted.length; i += 1) {
      const previous = sorted[i - 1]!;
      const current = sorted[i]!;
      if (previous.max === null || current.min <= previous.max) {
        const until = previous.max === null ? "sem teto" : `vai até ${brl(previous.max)}`;
        add(current.row.key, `Sobreposta: esta faixa começa em ${brl(current.min)}, mas a anterior ${until}. Cada valor tem de cair em uma faixa só.`);
      } else if (current.min !== previous.max + 1) {
        add(current.row.key, `Buraco: de ${brl(previous.max + 1)} a ${brl(current.min - 1)} nenhum lote teria regra. Esta faixa deve começar em ${brl(previous.max + 1)}.`);
      }
    }
    const last = sorted[sorted.length - 1]!;
    if (last.max !== null) add(last.row.key, "A última faixa não pode ter teto: marque “Sem teto”.");
  }

  const clean = errors.size === 0 && general.length === 0 && parsed.length === rows.length;
  const policies = clean
    ? [...parsed].sort((a, b) => a.min - b.min).map((p): ApprovalPolicy => ({ minCents: p.min, maxCents: p.max, requiredApprovals: p.row.approvals }))
    : null;
  return { rows: errors, general, policies };
}

/** Ao mudar o "Até" de uma faixa, a próxima começa 1 centavo depois, enquanto o começo dela for o automático. */
export function followMax(rows: readonly RangeRow[], index: number, newMaxText: string): RangeRow[] {
  const newMax = parseField(newMaxText);
  return rows.map((row, i) => {
    if (i === index) return { ...row, maxText: newMaxText };
    if (i !== index + 1 || !row.minAuto || typeof newMax !== "number") return row;
    return { ...row, minText: centsToInput(newMax + 1) };
  });
}

export function sameRanges(a: readonly ApprovalPolicy[], b: readonly ApprovalPolicy[]): boolean {
  return a.length === b.length && a.every((p, i) => p.minCents === b[i]!.minCents && p.maxCents === b[i]!.maxCents && p.requiredApprovals === b[i]!.requiredApprovals);
}
