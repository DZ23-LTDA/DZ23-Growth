import { createHash } from 'node:crypto';

import { assertSafeCents, sumCents } from '../../../../shared/src/money.js';
import { SHIFT_CLOSING_METHODS, ShiftError } from './shift.types.js';

import type { ClosingFacts, ClosingLine, ExpectedLine, InformedLine, ShiftClosingMethod, ShiftGuardReport, ShiftStatus } from './shift.types.js';

/**
 * F5-D2 (ADR-0008 §2.3): o fechamento do turno, puro (sem banco), tudo em centavos inteiros.
 *
 * Esperado por forma:
 * - dinheiro = inicial + Σ dinheiro ENTREGUE nas vendas do turno − Σ TROCO dessas vendas + Σ suprimentos − Σ sangrias
 *   − Σ devoluções em dinheiro de cancelamentos feitos neste turno;
 * - cada outra forma = Σ pagamentos da forma nas vendas do turno − Σ estornos da forma em cancelamentos feitos neste turno.
 * Venda cancelada no próprio turno entra nas duas parcelas e se anula.
 *
 * Linhas do fechamento: dinheiro sempre; as outras formas quando o esperado ≠ 0 ou quando a pessoa informou algo nelas.
 * Diferença = informado − esperado; qualquer diferença ≠ 0 exige justificativa (10 a 500 caracteres) naquela forma.
 */

const isMethod = (value: unknown): value is ShiftClosingMethod => typeof value === 'string' && (SHIFT_CLOSING_METHODS as readonly string[]).includes(value);

function cents(value: number | undefined, field: string): number {
  return assertSafeCents(value ?? 0, field);
}

/** Esperado por forma, na ordem fixa (dinheiro primeiro); as outras formas só quando ≠ 0. */
export function expectedByMethod(facts: ClosingFacts): ExpectedLine[] {
  const cash = sumCents([
    cents(facts.initialCents, 'initialCents'),
    cents(facts.paymentsByMethod.dinheiro, 'dinheiro'),
    -cents(facts.changeCents, 'changeCents'),
    cents(facts.suprimentoCents, 'suprimentoCents'),
    -cents(facts.sangriaCents, 'sangriaCents'),
    -cents(facts.cashRefundCents, 'cashRefundCents'),
  ]);
  const lines: ExpectedLine[] = [{ method: 'dinheiro', expectedCents: cash }];
  for (const method of SHIFT_CLOSING_METHODS) {
    if (method === 'dinheiro') continue;
    const expected = sumCents([cents(facts.paymentsByMethod[method], method), -cents(facts.refundsByMethod[method], `estorno ${method}`)]);
    if (expected !== 0) lines.push({ method, expectedCents: expected });
  }
  return lines;
}

/** Dinheiro esperado na gaveta agora (limite da sangria e da devolução em dinheiro). */
export function availableCashCents(facts: ClosingFacts): number {
  return expectedByMethod(facts)[0]!.expectedCents;
}

/**
 * Monta as linhas do fechamento a partir do esperado e do informado. Recusa (422):
 * - forma repetida, forma desconhecida ou valor fora do inteiro seguro / negativo → POS_SHIFT_INVALID;
 * - forma com esperado (dinheiro sempre) sem contagem informada → POS_CLOSING_LINES_INCOMPLETE (com as formas que faltam);
 * - diferença ≠ 0 sem justificativa de 10 a 500 caracteres → POS_CLOSING_JUSTIFICATION_REQUIRED (com as formas).
 */
export function buildClosingLines(expected: readonly ExpectedLine[], informed: readonly InformedLine[]): { lines: ClosingLine[]; status: Extract<ShiftStatus, 'fechado' | 'divergente'> } {
  const informedBy = new Map<ShiftClosingMethod, InformedLine>();
  for (const line of informed) {
    if (!isMethod(line.method)) throw new ShiftError('POS_SHIFT_INVALID', `Forma de pagamento desconhecida no fechamento: ${String(line.method)}.`);
    if (informedBy.has(line.method)) throw new ShiftError('POS_SHIFT_INVALID', `A forma ${line.method} apareceu duas vezes na contagem. Informe cada forma uma vez.`);
    if (!Number.isSafeInteger(line.informedCents) || line.informedCents < 0) {
      throw new ShiftError('POS_SHIFT_INVALID', `Contagem de ${line.method}: use um valor em centavos inteiro, zero ou positivo.`);
    }
    informedBy.set(line.method, line);
  }
  const expectedBy = new Map(expected.map((line) => [line.method, line.expectedCents] as const));
  const missing = expected.filter((line) => !informedBy.has(line.method)).map((line) => line.method);
  if (missing.length > 0) {
    throw new ShiftError('POS_CLOSING_LINES_INCOMPLETE', `Informe a contagem de: ${missing.join(', ')}.`, { methods: missing });
  }
  const lines: ClosingLine[] = [];
  const needJustification: ShiftClosingMethod[] = [];
  for (const method of SHIFT_CLOSING_METHODS) {
    const line = informedBy.get(method);
    if (!line && !expectedBy.has(method)) continue;
    const expectedCents = expectedBy.get(method) ?? 0;
    const informedCents = line?.informedCents ?? 0;
    const differenceCents = sumCents([informedCents, -expectedCents]);
    const text = typeof line?.justification === 'string' ? line.justification.trim() : '';
    if (text.length > 500) throw new ShiftError('POS_SHIFT_INVALID', `Justificativa de ${method}: use até 500 caracteres.`);
    if (differenceCents !== 0 && text.length < 10) needJustification.push(method);
    lines.push({ method, expectedCents, informedCents, differenceCents, justification: text.length >= 10 ? text : null });
  }
  if (needJustification.length > 0) {
    throw new ShiftError('POS_CLOSING_JUSTIFICATION_REQUIRED',
      `Há diferença em ${needJustification.join(', ')}. Escreva uma justificativa (de 10 a 500 caracteres) em cada forma com diferença.`,
      { methods: needJustification });
  }
  return { lines, status: lines.every((line) => line.differenceCents === 0) ? 'fechado' : 'divergente' };
}

/* ------------------------------------------------------------------------------------------------
 * Hashes (JSON canônico: chaves em ordem, sem espaços)
 * ---------------------------------------------------------------------------------------------- */

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export interface ClosingPreviewInput {
  shiftId: string;
  version: number;
  status: ShiftStatus;
  lines: readonly ExpectedLine[];
  facts: Pick<ClosingFacts, 'salesCount' | 'lastSale' | 'movementsCount'>;
}

/**
 * `previewHash` do fechamento (ADR-0008 §2.3): `{ shiftId, version, status, linhas: [forma, esperadoCents],
 * quantidadeDeVendas, ultimaVenda: [created_at, id], quantidadeDeMovimentos }`. Venda nova, cancelamento, sangria,
 * suprimento ou transição de estado mudam o hash.
 */
export function closingPreviewHash(input: ClosingPreviewInput): string {
  return sha256(canonicalJson({
    acao: 'fechar',
    shiftId: input.shiftId,
    version: input.version,
    status: input.status,
    linhas: input.lines.map((line) => [line.method, line.expectedCents]),
    quantidadeDeVendas: input.facts.salesCount,
    ultimaVenda: input.facts.lastSale ? [input.facts.lastSale.createdAt, input.facts.lastSale.id] : null,
    quantidadeDeMovimentos: input.facts.movementsCount,
  }));
}

/** Forçar fechamento: o hash do fechamento mais o que a guarda acusou (aparelhos, pendências, último aviso). */
export function forceClosePreviewHash(closingHash: string, guard: ShiftGuardReport): string {
  const devices = [...guard.devices]
    .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0))
    .map((device) => [device.deviceId, device.pendingCount, device.lastHeartbeatAt, device.oldestSoldAt]);
  // FIX-O10B (1B-B-02): as cobranças de cartão em aberto entram no hash só quando existem (o hash de antes não muda).
  // JUNCAO-O11 (triagem O10, T8 a): e QUAIS cobranças (ids ordenados) — trocar uma por outra de mesma contagem muda o hash.
  const cards = guard.cards ? { cartoes: [guard.cards.approvedWithoutSale, guard.cards.pendente, guard.cards.incerta], cobrancas: [...guard.cards.ids].sort() } : {};
  return sha256(canonicalJson({ acao: 'forcar_fechamento', fechamento: closingHash, aparelhos: devices, ...cards }));
}

/** Reabrir / aceitar divergência (ADR-0008 §2.4): `{ shiftId, version, status, closing_seq }`, com a ação no hash. */
export function approvalPreviewHash(action: 'reabrir' | 'aceitar_divergencia', input: { shiftId: string; version: number; status: ShiftStatus; closingSeq: number }): string {
  return sha256(canonicalJson({ acao: action, shiftId: input.shiftId, version: input.version, status: input.status, closing_seq: input.closingSeq }));
}

/** Impressão digital do pedido (idempotência de cada evento do turno): mesma chave + mesmo pedido → mesmo resultado. */
export function shiftRequestFingerprint(operation: string, payload: Record<string, unknown>): string {
  return sha256(`pos-shift-v2:${canonicalJson({ operacao: operation, ...payload })}`);
}

/** Motivo de aprovação (reabrir, forçar, aceitar divergência): 10 a 500 caracteres depois de aparar. */
export function requireReason(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 10 || text.length > 500) throw new ShiftError('POS_SHIFT_REASON_REQUIRED');
  return text;
}
