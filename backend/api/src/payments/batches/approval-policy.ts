/**
 * F3-E8: alçadas de aprovação do pagamento em lote (regra 0.8: dinheiro nunca sai sem humano).
 *
 * - Faixa = [minCents, maxCents] em centavos (os dois inclusos; `maxCents: null` = sem teto) e quantas
 *   aprovações ela exige (1 a 3). As faixas de uma empresa cobrem de R$ 0,00 ao infinito, em ordem, sem
 *   sobreposição e sem buraco (`validateApprovalPolicies`).
 * - Sem faixa cadastrada vale o padrão do plano: até R$ 5.000,00 → 1 aprovação; acima → 2.
 * - Total que não cai em nenhuma faixa (só com dado corrompido) falha FECHADO: a maior exigência das
 *   faixas, nunca menos de 2.
 * - `batchItemsHash`: SHA-256 do lote em forma canônica (conta, data e itens por linha). Toda aprovação
 *   guarda o hash que viu; qualquer mudança de conta, data, item, valor, forma ou alvo muda o hash.
 */
import { createHash } from 'node:crypto';

export interface ApprovalPolicy {
  minCents: number;
  maxCents: number | null;
  requiredApprovals: number;
}

export const MAX_APPROVALS = 3;
export const MAX_APPROVAL_POLICIES = 10;
/** Teto do dinheiro nas tabelas novas (bigint seguro no JS). */
export const MAX_BATCH_CENTS = Number.MAX_SAFE_INTEGER;

export const DEFAULT_APPROVAL_POLICIES: readonly ApprovalPolicy[] = Object.freeze([
  Object.freeze({ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }),
  Object.freeze({ minCents: 500_001, maxCents: null, requiredApprovals: 2 }),
]);

export class ApprovalPolicyError extends Error {
  readonly code = 'APPROVAL_POLICY_INVALID';
  readonly statusCode = 422;
  readonly expose = true;

  constructor(message: string) {
    super(message);
    this.name = 'ApprovalPolicyError';
  }
}

const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Confere e devolve em ordem. Recusa sobreposição, buraco, começo fora do zero, fim limitado e 1..3. */
export function validateApprovalPolicies(input: unknown): ApprovalPolicy[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_APPROVAL_POLICIES) {
    throw new ApprovalPolicyError(`Cadastre de 1 a ${MAX_APPROVAL_POLICIES} faixas de alçada.`);
  }
  const policies = input.map((raw): ApprovalPolicy => {
    const item = raw as Partial<ApprovalPolicy> | null;
    if (!item || typeof item !== 'object') throw new ApprovalPolicyError('Faixa de alçada inválida.');
    if (!isCents(item.minCents)) throw new ApprovalPolicyError('Valor inicial da faixa inválido (centavos, zero ou mais).');
    if (item.maxCents !== null && (!isCents(item.maxCents) || item.maxCents < item.minCents)) {
      throw new ApprovalPolicyError('Valor final da faixa inválido: precisa ser maior ou igual ao inicial (ou vazio, sem teto).');
    }
    if (typeof item.requiredApprovals !== 'number' || !Number.isInteger(item.requiredApprovals) || item.requiredApprovals < 1 || item.requiredApprovals > MAX_APPROVALS) {
      throw new ApprovalPolicyError(`Cada faixa exige de 1 a ${MAX_APPROVALS} aprovações.`);
    }
    return { minCents: item.minCents, maxCents: item.maxCents ?? null, requiredApprovals: item.requiredApprovals };
  }).sort((left, right) => left.minCents - right.minCents);

  if (policies[0]!.minCents !== 0) throw new ApprovalPolicyError('A primeira faixa começa em R$ 0,00.');
  for (let index = 1; index < policies.length; index += 1) {
    const previous = policies[index - 1]!;
    const current = policies[index]!;
    if (previous.maxCents === null || current.minCents <= previous.maxCents) throw new ApprovalPolicyError('Faixas de alçada sobrepostas: cada valor cai em uma faixa só.');
    if (current.minCents !== previous.maxCents + 1) throw new ApprovalPolicyError('Há um buraco entre as faixas: a próxima começa um centavo depois do fim da anterior.');
  }
  if (policies.at(-1)!.maxCents !== null) throw new ApprovalPolicyError('A última faixa não tem teto (deixe o valor final vazio).');
  return policies;
}

/** Quantas aprovações o total exige. Sem faixa → padrão; buraco → falha fechada (maior exigência, mínimo 2). */
export function requiredApprovalsFor(totalCents: number, policies: readonly ApprovalPolicy[]): number {
  const list = policies.length > 0 ? policies : DEFAULT_APPROVAL_POLICIES;
  const match = list.find((policy) => totalCents >= policy.minCents && (policy.maxCents === null || totalCents <= policy.maxCents));
  if (match) return match.requiredApprovals;
  return Math.max(2, ...list.map((policy) => policy.requiredApprovals));
}

export type BatchHashItem = { line: number; installmentId: string; amountCents: number; method: string; target: string };

/** SHA-256 (hex) do lote em forma canônica: conta, data e itens em ordem de linha. */
export function batchItemsHash(input: { bankAccountId: string; scheduledFor: string; items: readonly BatchHashItem[] }): string {
  const items = [...input.items]
    .sort((left, right) => left.line - right.line)
    .map((item) => [item.line, item.installmentId.toLowerCase(), item.amountCents, item.method, item.target]);
  const canonical = JSON.stringify(['dz23:lote:v1', input.bankAccountId.toLowerCase(), input.scheduledFor, items]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
