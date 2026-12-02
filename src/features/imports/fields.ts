/**
 * F2-G7 — o que a tela oferece no assistente: destinos, origens e os campos do mapeamento.
 * Espelho do contrato da E1/E2 (`backend/api/src/imports/templates.ts` e `sources/*`), conferido
 * por `fields.contract.test.ts`: se o backend mudar, o teste reprova.
 */
import type { AccessResource } from "../../../backend/shared/src/access-control";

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
}

export const TARGET_INFO: Readonly<Record<ImportTarget, TargetInfo>> = {
  clientes: { label: "Clientes", plural: "clientes", description: "Pessoas e empresas que compram de você.", resource: "customers", listPath: "/dashboard/contatos" },
  fornecedores: { label: "Fornecedores", plural: "fornecedores", description: "Empresas e pessoas de quem você compra.", resource: "suppliers", listPath: "/dashboard/fornecedores" },
  produtos: { label: "Produtos", plural: "produtos", description: "Itens com código, preço, NCM e unidade.", resource: "products", listPath: "/dashboard/produtos" },
  servicos: { label: "Serviços", plural: "serviços", description: "Serviços com código da LC 116 e NBS.", resource: "products", listPath: "/dashboard/produtos" },
};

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
  conta_azul: ["clientes", "fornecedores", "produtos"],
  bling: ["clientes", "fornecedores", "produtos"],
  omie: ["clientes", "fornecedores", "produtos"],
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
  const base: FieldOption[] = isParty
    ? PARTY_FIELDS.map(({ field, label, required }) => ({ field, label, required: required === true }))
    : ITEM_FIELDS.filter((option) => !option.only || option.only === target).map(({ field, label, required }) => ({ field, label, required: required === true }));
  const supportsTarget = ERP_TARGETS[source]?.includes(target) ?? false;
  const extras = supportsTarget ? (isParty ? PARTY_EXTRAS[source] : ITEM_EXTRAS[source]) ?? [] : [];
  return [...base, ...extras.map(({ field, label }) => ({ field, label, required: false, extra: true }))];
}

/** Rótulo do campo para a tela (campo desconhecido aparece como veio). */
export function fieldLabel(target: ImportTarget, source: ImportSourceId, field: string): string {
  return fieldOptions(target, source).find((option) => option.field === field)?.label ?? field;
}
