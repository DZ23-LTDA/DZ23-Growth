/**
 * F5-E5 — rascunho dos itens da OS no formulário: o que a pessoa digitou (texto) vira centavos e milésimos por texto, sem ponto
 * flutuante, e cada linha tem o que falta antes de enviar. O servidor confere de novo (catálogo, depósito, total).
 */
import type { ServiceOrderItem, ServiceOrderItemInput } from "./api";
import { centsToField, qtyText, readMoneyCents, readQuantity } from "./format";
/** Uma linha do formulário: o que a pessoa digitou (texto) e, nas linhas já salvas, o total que o servidor calculou. */
export interface ItemDraft {
  /** Chave da linha na tela (não vai ao servidor). */
  key: string;
  /** Id do item já salvo na OS; sem id = item novo. */
  id?: string;
  kind: "peca" | "servico" | "mao_de_obra";
  productId: string | null;
  /** Nome do item do catálogo escolhido (o texto do campo de busca). */
  productName: string;
  description: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  locationId: string | null;
  /** Total da linha como o servidor devolveu; `null` = linha nova (o total aparece depois de salvar). */
  serverTotalCents: number | null;
  /** Item gerado pelo apontamento: segue como está. */
  generated?: ServiceOrderItem;
}

let counter = 0;
export const newItemKey = (): string => {
  counter += 1;
  return `item-${counter}`;
};

export function emptyDraft(kind: "peca" | "servico" = "servico"): ItemDraft {
  return { key: newItemKey(), kind, productId: null, productName: "", description: "", quantity: "1", unitPrice: "", discount: "", locationId: null, serverTotalCents: null };
}

export function draftsFromOrder(items: readonly ServiceOrderItem[]): ItemDraft[] {
  return items.map((item) => ({
    key: newItemKey(), id: item.id, kind: item.kind, productId: item.productId, productName: item.productId ? item.description : "", description: item.description, quantity: qtyText(item.qtyMilli),
    unitPrice: centsToField(item.unitPriceCents), discount: item.discountCents > 0 ? centsToField(item.discountCents) : "", locationId: item.locationId,
    serverTotalCents: item.totalCents, ...(item.kind === "mao_de_obra" ? { generated: item } : {}),
  }));
}

export interface ItemProblems {
  product?: string;
  description?: string;
  quantity?: string;
  unitPrice?: string;
  discount?: string;
}

/** O que falta em cada linha antes de enviar. O servidor confere de novo (catálogo, depósito, total). */
export function validateDrafts(drafts: readonly ItemDraft[]): { problems: Map<string, ItemProblems>; inputs: ServiceOrderItemInput[]; ok: boolean } {
  const problems = new Map<string, ItemProblems>();
  const inputs: ServiceOrderItemInput[] = [];
  for (const draft of drafts) {
    if (draft.generated) {
      const item = draft.generated;
      inputs.push({ id: item.id, kind: item.kind, productId: item.productId, description: item.description, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, locationId: item.locationId });
      continue;
    }
    const issue: ItemProblems = {};
    const qtyMilli = readQuantity(draft.quantity);
    const unitPriceCents = readMoneyCents(draft.unitPrice);
    const discountCents = draft.discount.trim() === "" ? 0 : readMoneyCents(draft.discount);
    if (draft.kind === "servico" && draft.productId === null) issue.product = "Escolha o serviço no catálogo: a venda e a nota precisam dele.";
    // G-16: o servidor exige o produto na peça (a reserva e a baixa de estoque precisam dele).
    if (draft.kind === "peca" && draft.productId === null) issue.product = "Escolha a peça no catálogo: a baixa de estoque precisa dela.";
    if (draft.description.trim() === "") issue.description = "Descreva o item.";
    if (qtyMilli === null) issue.quantity = "Quantidade inválida: use números e vírgula para decimais (por exemplo 1,5).";
    if (unitPriceCents === null) issue.unitPrice = "Informe o valor unitário em reais (por exemplo 150,00).";
    if (discountCents === null) issue.discount = "Desconto inválido: informe em reais (por exemplo 10,00).";
    if (Object.keys(issue).length > 0) {
      problems.set(draft.key, issue);
      continue;
    }
    inputs.push({
      ...(draft.id ? { id: draft.id } : {}), kind: draft.kind, productId: draft.productId, description: draft.description.trim(),
      qtyMilli: qtyMilli!, unitPriceCents: unitPriceCents!, discountCents: discountCents!, locationId: draft.locationId,
    });
  }
  return { problems, inputs, ok: problems.size === 0 };
}
