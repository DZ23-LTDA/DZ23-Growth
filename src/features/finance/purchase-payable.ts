import { useMutation, useQueryClient } from "@tanstack/react-query";

import { createDocument, listCategories, type FinanceCategory } from "./api";
import { useFinanceCompanyId } from "./hooks";
import { financeKeys } from "./keys";

/**
 * F3-C6 — conta a pagar de uma compra no financeiro novo (`POST /api/finance/documents`, direção "pagar").
 * Substitui a gravação no recurso antigo do financeiro (rota raiz sem subcaminho). A categoria é a de despesa chamada "Fornecedores"; se a
 * empresa não tiver, vale a primeira categoria de despesa ativa; sem nenhuma, a compra não é aprovada e a tela
 * explica o que cadastrar (nunca grava título sem categoria).
 */

export interface PurchasePayableInput {
  /** Id da compra: vira a chave de idempotência (aprovar duas vezes não gera duas contas). */
  purchaseId: string;
  number: string;
  productName: string;
  supplierId?: string;
  totalCents: number;
  /** Vencimento `AAAA-MM-DD`. */
  dueDate: string;
  competenceDate: string;
}

export const NO_EXPENSE_CATEGORY_MESSAGE = "Cadastre uma categoria de despesa (por exemplo, Fornecedores) em Configurações do financeiro antes de gerar a conta a pagar.";

export function pickPurchaseCategory(categories: readonly FinanceCategory[]): FinanceCategory | null {
  const expenses = categories.filter((category) => category.kind === "despesa" && category.active);
  return expenses.find((category) => category.name.trim().toLowerCase() === "fornecedores") ?? expenses[0] ?? null;
}

export function buildPurchasePayableBody(input: PurchasePayableInput, categoryId: string) {
  return {
    idempotencyKey: `compra-${input.purchaseId}`,
    direction: "pagar",
    ...(input.supplierId ? { partyId: input.supplierId } : {}),
    description: `Compra ${input.number} · ${input.productName}`,
    competenceDate: input.competenceDate,
    allocations: [{ categoryId, amountCents: input.totalCents }],
    installments: [{ dueDate: input.dueDate, amountCents: input.totalCents }],
    fineBp: 0,
    interestMonthlyBp: 0,
  };
}

export function useCreatePurchasePayable() {
  const client = useQueryClient();
  const companyId = useFinanceCompanyId();
  return useMutation({
    mutationFn: async (input: PurchasePayableInput): Promise<{ id: string }> => {
      const category = pickPurchaseCategory(await listCategories());
      if (!category) throw new Error(NO_EXPENSE_CATEGORY_MESSAGE);
      const document = await createDocument(buildPurchasePayableBody(input, category.id));
      return { id: document.document.id };
    },
    onSuccess: () => client.invalidateQueries({ queryKey: financeKeys.all(companyId) }),
  });
}

/** Data local `AAAA-MM-DD`, `plusDays` dias a partir de hoje. */
export function isoDateFromToday(plusDays = 0, base: Date = new Date()): string {
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate() + plusDays);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
