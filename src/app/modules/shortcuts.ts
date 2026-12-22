import { SALES_PATH } from "@/features/fiscal/paths";
import { openNewRecord } from "@/features/new-record/openNewRecord";
import { salesFormHref } from "@/features/sales/openSalesForm";
import type { SalesFormKind } from "@/features/sales/sales-form.schema";

import type { AccessAction, AccessResource } from "../../../backend/shared/src/access-control";
import { MODULE_REGISTRY } from "./registry";
import { CURRENT_PHASE, isAvailable, type ModuleId, type Phase } from "./types";

/**
 * Tipos de "Novo registro" (F1-A5 criou os ids; F1-G3 completou com rótulo, atalho, permissão,
 * fase e destino).
 *
 * Daqui saem o menu "Novo" do topo, os atalhos N + letra e a seção "Criar" da paleta (Ctrl+K).
 * "Nada anunciado sem funcionar": um tipo só aparece quando o formulário dele abre e salva na
 * fase atual (`availableFrom`).
 */
export const NEW_RECORD_IDS = [
  "cliente",
  "fornecedor",
  "produto",
  "servico",
  "tarefa",
  "compromisso",
  "oportunidade",
  "receita",
  "despesa",
  "compra",
  "contrato",
  "venda",
  "orcamento",
  "transferencia",
  "cobranca",
  "extrato",
  "nota",
  // F5-H3: valem a partir da F5 (a virada de fase é da J1).
  "pedido_compra",
  "os",
] as const;

export type NewRecordId = (typeof NEW_RECORD_IDS)[number];

export interface NewRecordType {
  id: NewRecordId;
  label: string;
  /** Sequência: N e depois a letra, com o foco fora de campo editável. */
  keys: readonly ["n", string];
  /** O servidor exige `create` neste recurso; o navegador só esconde o que ele já nega. */
  access: { resource: AccessResource; action: "create" };
  availableFrom: Phase;
  /** F5-H3: a partir desta fase outro tipo faz o mesmo e este sai do menu (sem dois itens para a mesma coisa). */
  supersededFrom?: Phase;
  /** Tela onde o formulário mora. */
  moduleId: ModuleId;
  /** Parâmetro extra quando a mesma tela tem mais de um formulário (`?tipo=`). */
  variant?: string;
  /** Palavras que a paleta também aceita ("novo contato" acha "Novo cliente"). */
  keywords: readonly string[];
  /** Pede a abertura do formulário (ver `openNewRecord`). */
  open(): void;
}

/**
 * Combinações que o navegador ou o sistema já usam. Nenhum atalho do DZ23 cai aqui: Alt+D e
 * Alt+F são do navegador no Windows, Alt+E abre menu, e Ctrl+Alt vira AltGr no teclado ABNT2.
 */
export const RESERVED_SHORTCUTS = ["ctrl+t", "ctrl+w", "ctrl+n", "ctrl+l", "alt+d", "alt+f", "alt+e"] as const;

/** Parâmetros do endereço que abrem o formulário (mesmo padrão de `useRecordFromUrl`). */
export const NEW_RECORD_QUERY = { open: "novo", variant: "tipo" } as const;

type NewRecordSpec = Omit<NewRecordType, "id" | "open">;

const SPECS: Readonly<Record<NewRecordId, NewRecordSpec>> = {
  cliente: {
    label: "Novo cliente", keys: ["n", "c"], access: { resource: "customers", action: "create" },
    availableFrom: "F1", moduleId: "clientes", keywords: ["contato", "cadastrar"],
  },
  // F2-J1: cadastro próprio de fornecedor (pessoas, F2-G1), com o recurso `suppliers`.
  fornecedor: {
    label: "Novo fornecedor", keys: ["n", "f"], access: { resource: "suppliers", action: "create" },
    availableFrom: "F2", moduleId: "fornecedores", keywords: ["cadastrar", "transportadora"],
  },
  produto: {
    label: "Novo produto", keys: ["n", "p"], access: { resource: "products", action: "create" },
    availableFrom: "F1", moduleId: "produtos", keywords: ["item", "cadastrar"],
  },
  servico: {
    label: "Novo serviço", keys: ["n", "s"], access: { resource: "products", action: "create" },
    availableFrom: "F1", moduleId: "produtos", variant: "servico", keywords: ["item", "cadastrar"],
  },
  tarefa: {
    label: "Nova tarefa", keys: ["n", "a"], access: { resource: "tasks", action: "create" },
    availableFrom: "F1", moduleId: "tarefas", keywords: ["afazer", "lembrete"],
  },
  compromisso: {
    label: "Novo compromisso", keys: ["n", "e"], access: { resource: "calendar", action: "create" },
    availableFrom: "F1", moduleId: "agenda", keywords: ["agendamento", "agenda", "reuniao"],
  },
  oportunidade: {
    label: "Nova oportunidade", keys: ["n", "l"], access: { resource: "sales", action: "create" },
    // F2-J1: a oportunidade mora no Funil (`/dashboard/funil?novo=1`).
    availableFrom: "F2", moduleId: "funil", keywords: ["negocio", "venda", "lead"],
  },
  receita: {
    label: "Nova receita", keys: ["n", "r"], access: { resource: "finance_receivables", action: "create" },
    availableFrom: "F1", moduleId: "financeiro", variant: "receber", keywords: ["conta a receber", "entrada"],
  },
  despesa: {
    label: "Nova despesa", keys: ["n", "d"], access: { resource: "finance_payables", action: "create" },
    availableFrom: "F1", moduleId: "financeiro", variant: "pagar", keywords: ["conta a pagar", "saida", "gasto"],
  },
  compra: {
    label: "Nova compra", keys: ["n", "m"], access: { resource: "purchases", action: "create" },
    // F5-H3: na F5 o "Novo pedido de compra" (N G) faz o mesmo com o formulário novo de pedidos e esta entrada sai do menu.
    availableFrom: "F1", supersededFrom: "F5", moduleId: "compras", keywords: ["pedido", "fornecedor"],
  },
  contrato: {
    label: "Novo contrato", keys: ["n", "k"], access: { resource: "contracts", action: "create" },
    // F2-J1: Contratos saiu do menu (é aba de Vendas); N K abre o formulário único no modo contrato.
    availableFrom: "F1", moduleId: "vendas", keywords: ["acordo", "recorrente", "assinatura"],
  },
  venda: {
    label: "Nova venda", keys: ["n", "v"], access: { resource: "sales", action: "create" },
    availableFrom: "F2", moduleId: "vendas", keywords: ["pedido"],
  },
  orcamento: {
    label: "Novo orçamento", keys: ["n", "o"], access: { resource: "sales", action: "create" },
    availableFrom: "F2", moduleId: "vendas", keywords: ["proposta"],
  },
  transferencia: {
    label: "Nova transferência", keys: ["n", "t"], access: { resource: "bank_accounts", action: "create" },
    availableFrom: "F3", moduleId: "bancos", keywords: ["conta bancaria"],
  },
  cobranca: {
    label: "Nova cobrança", keys: ["n", "b"], access: { resource: "charges", action: "create" },
    availableFrom: "F3", moduleId: "cobrancas", keywords: ["boleto", "pix", "link de pagamento", "receber"],
  },
  // F3-I8: Importar extrato abre a Conciliação na aba "A conciliar", onde fica o botão de importar. A letra é I (de
  // Importar): N E já é Novo compromisso desde a F1 e o plano da F3 previa E, que ficaria sem efeito na sequência.
  extrato: {
    label: "Importar extrato", keys: ["n", "i"], access: { resource: "reconciliation", action: "create" },
    availableFrom: "F3", moduleId: "conciliacao", keywords: ["ofx", "csv", "banco", "conciliar", "conciliacao"],
  },
  nota: {
    label: "Nova nota fiscal", keys: ["n", "n"], access: { resource: "fiscal", action: "create" },
    availableFrom: "F4", moduleId: "notas", keywords: ["nfe", "nfce", "emitir"],
  },
  // F5-H3: pedido de compra novo (aba Pedidos de Compras; `purchases.create`) e ordem de serviço (`service_orders.create`). As letras
  // G e W estavam livres: M já é "Nova compra" até a F5 e O, S e P são de orçamento, serviço e produto.
  pedido_compra: {
    label: "Novo pedido de compra", keys: ["n", "g"], access: { resource: "purchases", action: "create" },
    availableFrom: "F5", moduleId: "compras", keywords: ["compra", "pedido", "fornecedor", "comprar"],
  },
  os: {
    label: "Nova OS", keys: ["n", "w"], access: { resource: "service_orders", action: "create" },
    availableFrom: "F5", moduleId: "ordens-servico", keywords: ["ordem de servico", "ordem", "conserto", "assistencia", "atendimento tecnico"],
  },
};

export const NEW_RECORD_TYPES: readonly NewRecordType[] = NEW_RECORD_IDS.map((id) => ({
  id,
  ...SPECS[id],
  open: () => openNewRecord(id),
}));

const BY_ID = new Map(NEW_RECORD_TYPES.map((type) => [type.id, type]));

export function newRecordType(id: NewRecordId): NewRecordType {
  return BY_ID.get(id)!;
}

/** Tipo pela segunda tecla da sequência N + letra (maiúscula ou minúscula). */
export function newRecordTypeByKey(key: string): NewRecordType | undefined {
  const letter = key.toLowerCase();
  return NEW_RECORD_TYPES.find((type) => type.keys[1] === letter);
}

/**
 * F2-G5: venda e orçamento abrem o formulário único da G3 (`/dashboard/vendas/novo?novo=...`), não a
 * lista de vendas. F2-J1: o contrato (N K) vai direto ao mesmo formulário no modo contrato
 * (`/dashboard/vendas/novo?novo=contrato`), sem passar pelo redirecionamento de `/dashboard/contratos`.
 */
const SALES_FORM_KIND: Partial<Record<NewRecordId, SalesFormKind>> = {
  venda: "venda",
  orcamento: "orcamento",
  contrato: "recorrente",
};

/**
 * F3-I8: destinos que não são "tela + ?novo=1". A Conciliação não tem formulário de criação: "Importar extrato" leva à
 * aba onde o botão de importar fica. F4-I7: a nota fiscal nasce de uma operação (venda, contrato ou PDV; não há emissão
 * avulsa), então "Nova nota fiscal" leva às vendas, onde fica o "Emitir nota".
 */
const FIXED_HREF: Partial<Record<NewRecordId, string>> = {
  extrato: "/dashboard/conciliacao?aba=conciliar",
  nota: SALES_PATH,
};

/** Caminho da tela com o formulário aberto (`/dashboard/financeiro?novo=1&tipo=pagar`). */
export function newRecordHref(id: NewRecordId, path?: string): string {
  const salesKind = SALES_FORM_KIND[id];
  if (salesKind) return salesFormHref(salesKind);
  const fixed = FIXED_HREF[id];
  if (fixed) return fixed;
  const type = newRecordType(id);
  const base = path ?? MODULE_REGISTRY.find((entry) => entry.id === type.moduleId)!.path;
  const params = new URLSearchParams({ [NEW_RECORD_QUERY.open]: "1" });
  if (type.variant) params.set(NEW_RECORD_QUERY.variant, type.variant);
  return `${base}?${params.toString()}`;
}

/** Quem pode o quê. Hoje vem do guarda atual; com a C5, é o `useAccess().can`. */
export type CanAccess = (resource: AccessResource, action: AccessAction) => boolean;

/**
 * Tipos para o menu "Novo": disponíveis na fase atual, permitidos (`create`) e na ordem do ramo
 * (`BranchProfile.newRecordOrder`). `phase` existe para os testes provarem o que muda na virada.
 */
export function availableNewRecordTypes(order: readonly NewRecordId[], can: CanAccess, phase: Phase = CURRENT_PHASE): NewRecordType[] {
  const seen = new Set<NewRecordId>();
  const ordered = [...order, ...NEW_RECORD_IDS].filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
  return ordered
    .map((id) => newRecordType(id))
    .filter((type) => isAvailable(type.availableFrom, phase)
      && !(type.supersededFrom && isAvailable(type.supersededFrom, phase))
      && can(type.access.resource, type.access.action));
}
