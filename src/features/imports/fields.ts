/**
 * F2-G7 — o que a tela oferece no assistente: destinos, origens e os campos do mapeamento.
 * Espelho do contrato da E1/E2 (`backend/api/src/imports/templates.ts` e `sources/*`), conferido
 * por `fields.contract.test.ts`: se o backend mudar, o teste reprova.
 */
import type { AccessAction, AccessResource } from "../../../backend/shared/src/access-control";

import type { ImportSourceId, ImportTarget } from "./api";

export interface TargetInfo {
  label: string;
  /** Plural em minúsculas para frases ("Seu perfil não pode cadastrar clientes"). */
  plural: string;
  description: string;
  /** Recurso de acesso do destino (o servidor exige `create` nele; `atualizar` exige `edit`). */
  resource: AccessResource;
  /** Tela da lista, para "Ver os cadastros" no fim. */
  listPath: string;
  /** F3-C7: basta a ação em UM destes recursos (títulos: a receber OU a pagar; a linha confere a direção). */
  resources?: readonly AccessResource[];
  /** F3-C7: título e saldo inicial nunca são atualizados pela planilha (a duplicada é sempre pulada). */
  neverUpdates?: boolean;
}

export const TARGET_INFO: Readonly<Record<ImportTarget, TargetInfo>> = {
  clientes: { label: "Clientes", plural: "clientes", description: "Pessoas e empresas que compram de você.", resource: "customers", listPath: "/dashboard/contatos" },
  fornecedores: { label: "Fornecedores", plural: "fornecedores", description: "Empresas e pessoas de quem você compra.", resource: "suppliers", listPath: "/dashboard/fornecedores" },
  produtos: { label: "Produtos", plural: "produtos", description: "Itens com código, preço, NCM e unidade.", resource: "products", listPath: "/dashboard/produtos" },
  servicos: { label: "Serviços", plural: "serviços", description: "Serviços com código da LC 116 e NBS.", resource: "products", listPath: "/dashboard/produtos" },
  "finance-titles": {
    label: "Contas a pagar e a receber",
    plural: "títulos",
    description: "Contas em aberto e pagas de outro sistema, uma linha por parcela.",
    resource: "finance_receivables",
    resources: ["finance_receivables", "finance_payables"],
    listPath: "/dashboard/financeiro",
    neverUpdates: true,
  },
  "bank-opening-balances": {
    label: "Saldos iniciais das contas",
    plural: "saldos iniciais",
    description: "Saldo de cada conta na data de corte; a conta precisa estar sem movimento.",
    resource: "bank_accounts",
    listPath: "/dashboard/financeiro",
    neverUpdates: true,
  },
};

/**
 * O que o servidor exige no destino (F3-C7): a ação em UM dos recursos dele; no saldo inicial, que altera
 * a conta, qualquer ação além de ver pede `edit` em bank_accounts.
 */
export function canOnTarget(can: (resource: AccessResource, action: AccessAction) => boolean, target: ImportTarget, action: AccessAction): boolean {
  const info = TARGET_INFO[target];
  return (info.resources ?? [info.resource]).some((resource) => can(resource, resource === "bank_accounts" && action !== "view" ? "edit" : action));
}

export const SOURCE_LABELS: Readonly<Record<ImportSourceId, string>> = {
  dz23: "Modelo do DZ23",
  planilha: "Outra planilha (ligo as colunas)",
  conta_azul: "Conta Azul",
  bling: "Bling",
  omie: "Omie",
  tiny: "Tiny (Olist)",
};

/** ERPs na ordem do backend (E2). Tiny só tem layout público de produtos. */
export const ERP_SOURCES: readonly ImportSourceId[] = ["conta_azul", "bling", "omie", "tiny"];
const ERP_TARGETS: Readonly<Record<string, readonly ImportTarget[]>> = {
  conta_azul: ["clientes", "fornecedores", "produtos", "finance-titles"],
  bling: ["clientes", "fornecedores", "produtos", "finance-titles"],
  omie: ["clientes", "fornecedores", "produtos", "finance-titles"],
  tiny: ["produtos"],
};

/** ERPs com layout para este destino. */
export function sourcesFor(target: ImportTarget): ImportSourceId[] {
  return ERP_SOURCES.filter((source) => ERP_TARGETS[source]!.includes(target));
}

export interface FieldOption {
  field: string;
  label: string;
  required: boolean;
  /** Campo que só existe na origem (ex.: CNPJ separado do CPF na Conta Azul). */
  extra?: boolean;
}

const PARTY_FIELDS: ReadonlyArray<Omit<FieldOption, "required"> & { required?: boolean }> = [
  { field: "name", label: "Nome", required: true },
  { field: "kind", label: "Tipo de pessoa" },
  { field: "document", label: "CPF/CNPJ" },
  { field: "tradeName", label: "Nome fantasia" },
  { field: "stateRegistration", label: "Inscrição estadual" },
  { field: "email", label: "E-mail" },
  { field: "phone", label: "Telefone" },
  { field: "mobile", label: "Celular" },
  { field: "birthDate", label: "Data de nascimento" },
  { field: "postalCode", label: "CEP" },
  { field: "street", label: "Endereço" },
  { field: "number", label: "Número" },
  { field: "complement", label: "Complemento" },
  { field: "district", label: "Bairro" },
  { field: "city", label: "Cidade" },
  { field: "state", label: "UF" },
  { field: "notes", label: "Observações" },
  { field: "tags", label: "Etiquetas" },
  { field: "creditLimit", label: "Limite de crédito" },
  { field: "paymentTermsDays", label: "Prazo de pagamento (dias)" },
];

type ItemField = Omit<FieldOption, "required"> & { required?: boolean; only?: ImportTarget };
const ITEM_FIELDS: readonly ItemField[] = [
  { field: "name", label: "Nome", required: true },
  { field: "sku", label: "Código (SKU)", required: true },
  { field: "unit", label: "Unidade" },
  { field: "salePrice", label: "Preço de venda" },
  { field: "costPrice", label: "Preço de custo" },
  { field: "gtin", label: "Código de barras (GTIN)", only: "produtos" },
  { field: "ncm", label: "NCM", only: "produtos" },
  { field: "cest", label: "CEST", only: "produtos" },
  { field: "origin", label: "Origem", only: "produtos" },
  { field: "serviceCodeLc116", label: "Código do serviço (LC 116)", only: "servicos" },
  { field: "nbs", label: "NBS", only: "servicos" },
  { field: "description", label: "Descrição" },
];

/** F3-C7: contas a pagar e a receber (uma linha por parcela). */
const FINANCE_TITLE_FIELDS: ReadonlyArray<Omit<FieldOption, "required"> & { required?: boolean }> = [
  { field: "direction", label: "Direção" },
  { field: "party", label: "Pessoa" },
  { field: "description", label: "Descrição" },
  { field: "category", label: "Categoria", required: true },
  { field: "costCenter", label: "Centro de custo" },
  { field: "competence", label: "Competência" },
  { field: "dueDate", label: "Vencimento", required: true },
  { field: "amount", label: "Valor", required: true },
  { field: "paidAmount", label: "Valor pago" },
  { field: "paidOn", label: "Data do pagamento" },
  { field: "account", label: "Conta" },
  { field: "paymentMethod", label: "Forma de pagamento" },
  { field: "documentNumber", label: "Documento" },
];

/** F3-C7: saldo inicial de cada conta na data de corte. */
const BANK_BALANCE_FIELDS: ReadonlyArray<Omit<FieldOption, "required"> & { required?: boolean }> = [
  { field: "account", label: "Conta", required: true },
  { field: "date", label: "Data", required: true },
  { field: "balance", label: "Saldo", required: true },
];

const FINANCE_TITLE_EXTRAS: Readonly<Record<string, ReadonlyArray<{ field: string; label: string }>>> = {
  conta_azul: [
    { field: "partyDocument", label: "CNPJ/CPF da pessoa (Conta Azul)" },
    { field: "notes", label: "Observações (Conta Azul)" },
  ],
  bling: [
    { field: "partyDocument", label: "CNPJ da pessoa (Bling)" },
    { field: "issueDate", label: "Data de emissão (Bling)" },
    { field: "status", label: "Situação (Bling)" },
  ],
  omie: [
    { field: "installmentLabel", label: "Parcela (Omie)" },
    { field: "notes", label: "Observação (Omie)" },
  ],
};

const PARTY_EXTRAS: Readonly<Record<string, ReadonlyArray<{ field: string; label: string }>>> = {
  conta_azul: [
    { field: "legalName", label: "Razão social (Conta Azul)" },
    { field: "cnpj", label: "CNPJ (Conta Azul)" },
    { field: "ieIndicator", label: "Indicador de inscrição estadual (Conta Azul)" },
  ],
  omie: [{ field: "personFlag", label: "Pessoa física? S/N (Omie)" }],
};
const ITEM_EXTRAS: Readonly<Record<string, ReadonlyArray<{ field: string; label: string }>>> = {
  tiny: [{ field: "productKind", label: "Tipo de produto (Tiny)" }],
};

/** Campos do mapeamento: os do modelo DZ23 do destino e, quando a origem tem, os extras dela. */
export function fieldOptions(target: ImportTarget, source: ImportSourceId): FieldOption[] {
  const isParty = target === "clientes" || target === "fornecedores";
  const plain = (options: ReadonlyArray<Omit<FieldOption, "required"> & { required?: boolean }>): FieldOption[] =>
    options.map(({ field, label, required }) => ({ field, label, required: required === true }));
  const base: FieldOption[] = target === "finance-titles"
    ? plain(FINANCE_TITLE_FIELDS)
    : target === "bank-opening-balances"
      ? plain(BANK_BALANCE_FIELDS)
      : isParty
        ? plain(PARTY_FIELDS)
        : plain(ITEM_FIELDS.filter((option) => !option.only || option.only === target));
  const supportsTarget = ERP_TARGETS[source]?.includes(target) ?? false;
  const extrasOf = target === "finance-titles" ? FINANCE_TITLE_EXTRAS : target === "bank-opening-balances" ? {} : isParty ? PARTY_EXTRAS : ITEM_EXTRAS;
  const extras = supportsTarget ? extrasOf[source] ?? [] : [];
  return [...base, ...extras.map(({ field, label }) => ({ field, label, required: false, extra: true }))];
}

/** Rótulo do campo para a tela (campo desconhecido aparece como veio). */
export function fieldLabel(target: ImportTarget, source: ImportSourceId, field: string): string {
  return fieldOptions(target, source).find((option) => option.field === field)?.label ?? field;
}
