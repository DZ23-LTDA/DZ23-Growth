/**
 * F2-G2 — regras puras do formulário do catálogo (sem React): valores digitados ↔ corpo da API,
 * grade de variações, total do kit, validação na tela e avisos.
 *
 * A tela só adianta o que dá para conferir sem servidor (campo vazio, formato, kit contendo ele
 * mesmo). A regra final é do servidor (F2-B2/B4), que devolve erros campo a campo.
 */
import type { ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { formatBRL, fromCents, parseBrazilianNumber, toCents } from "@/lib/money";

import { formatFiscalCode, normalizeFiscalCode } from "../../../backend/shared/src/fiscal-codes";
import { multiplyQuantity } from "../../../backend/shared/src/money";

import type { CatalogFormat, CatalogIssue, CatalogItem, CatalogItemBody, CatalogItemPatch, CatalogItemType, KitPricing } from "./api";

/** Unidades comerciais aceitas pelo catálogo (mesma lista do servidor, F2-B2). */
export const COMMERCIAL_UNITS = [
  "UN", "KG", "G", "MG", "T", "L", "ML", "M", "CM", "MM", "M2", "M3", "CX", "PC", "PCT", "DZ", "PAR", "H", "MIN",
  "DIA", "MES", "KIT", "FD", "SC", "RL", "GL", "LT", "FR", "BD", "AMP", "CJ", "JG", "KM", "MWH", "KWH", "SV",
] as const;

/** Origem da mercadoria (tabela A da NF-e). */
export const ORIGIN_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "0", label: "0 · Nacional" },
  { value: "1", label: "1 · Estrangeira, importação direta" },
  { value: "2", label: "2 · Estrangeira, comprada no mercado interno" },
  { value: "3", label: "3 · Nacional, mais de 40% de conteúdo importado" },
  { value: "4", label: "4 · Nacional, processo produtivo básico" },
  { value: "5", label: "5 · Nacional, até 40% de conteúdo importado" },
  { value: "6", label: "6 · Estrangeira, importação direta, sem similar nacional" },
  { value: "7", label: "7 · Estrangeira, mercado interno, sem similar nacional" },
  { value: "8", label: "8 · Nacional, mais de 70% de conteúdo importado" },
];

/** Nome do tipo na tela. */
export const TYPE_NAMES: Record<CatalogItemType, { one: string }> = {
  produto: { one: "produto" },
  servico: { one: "serviço" },
  kit: { one: "kit" },
};

/** Junta os ids de descrição que existem (`aria-describedby`); nenhum → `undefined`. */
export function describedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  const joined = ids.filter(Boolean).join(" ");
  return joined || undefined;
}

export const LIMITS = { name: 120, sku: 60, attribute: 60 } as const;

export interface AttributeDraft {
  name: string;
  values: string[];
}

export interface VariantRow {
  /** Chave estável da linha na tela (combinação dos atributos). */
  key: string;
  id?: string;
  attributes: Record<string, string>;
  sku: string;
  gtin: string;
  /** Preço próprio da variação (vazio = usa o preço do item). */
  price: string;
  /** Custo gravado da variação: a tela não edita, só devolve como veio (sem ele, salvar a grade apagaria o custo). */
  costPriceCents?: number;
  active: boolean;
}

export interface KitRow {
  key: string;
  componentItemId: string;
  componentName: string;
  componentVariantId?: string;
  quantity: string;
  unitPrice: string;
}

export interface CatalogFormValues {
  type: CatalogItemType;
  format: CatalogFormat;
  name: string;
  sku: string;
  gtin: string;
  unit: string;
  price: string;
  cost: string;
  categoryId: string;
  description: string;
  active: boolean;
  ncm: string;
  cest: string;
  origin: string;
  nbs: string;
  cClassTrib: string;
  serviceCodeLc116: string;
  /** Código de tributação nacional do serviço (cTribNac), com a máscara 01.07.01. */
  cTribNac: string;
  attributes: AttributeDraft[];
  variants: VariantRow[];
  kitPricing: KitPricing;
  kitComponents: KitRow[];
  /** FIX-O11B: controla lote (só produto). */
  tracksLots: boolean;
  /** FIX-O11B: o lote exige validade (só com lote). */
  tracksExpiry: boolean;
}

export function emptyCatalogForm(type: CatalogItemType): CatalogFormValues {
  return {
    type,
    format: "simples",
    name: "",
    sku: "",
    gtin: "",
    unit: type === "kit" ? "KIT" : "UN",
    price: "",
    cost: "",
    categoryId: "",
    description: "",
    active: true,
    ncm: "",
    cest: "",
    origin: "",
    nbs: "",
    cClassTrib: "",
    serviceCodeLc116: "",
    cTribNac: "",
    attributes: [],
    variants: [],
    kitPricing: "soma",
    kitComponents: [],
    tracksLots: false,
    tracksExpiry: false,
  };
}

/** Centavos → texto "49,90" para o campo. */
export function centsToInput(cents: number | undefined): string {
  if (cents === undefined) return "";
  return fromCents(cents).toFixed(2).replace(".", ",");
}

/** Texto digitado → centavos. Vazio = `undefined`; texto inválido ou negativo = `null`. */
export function moneyInputToCents(text: string): number | null | undefined {
  if (!text.trim()) return undefined;
  const value = parseBrazilianNumber(text);
  if (!Number.isFinite(value) || value < 0) return null;
  return toCents(value);
}

/** "0,5" → "0.5"; "2" → "2". Zero, negativo ou mais de 4 casas → `null`. */
export function normalizeQuantity(text: string): string | null {
  const raw = text.trim().replace(",", ".");
  const match = /^(\d{1,10})(?:\.(\d{1,10}))?$/u.exec(raw);
  if (!match) return null;
  const decimals = (match[2] ?? "").replace(/0+$/u, "");
  if (decimals.length > 4) return null;
  const integer = String(Number(match[1]));
  const value = decimals ? `${integer}.${decimals}` : integer;
  return /[1-9]/u.test(value) ? value : null;
}

/** Valores de um atributo digitados separados por vírgula, Tab ou Enter (sem repetir, sem caixa). */
export function splitAttributeValues(text: string): string[] {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of text.split(/[,\t\n\r]+/u)) {
    const value = part.trim();
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    values.push(value);
  }
  return values;
}

function attributesKey(attributes: Readonly<Record<string, string>>): string {
  return Object.entries(attributes)
    .map(([name, value]) => `${name.trim().toLowerCase()}=${value.trim().toLowerCase()}`)
    .sort()
    .join("|");
}

function skuPart(text: string): string {
  return text.trim().toUpperCase().normalize("NFD").replace(/[̀-ͯ]/gu, "").replace(/[^A-Z0-9]+/gu, "");
}

/**
 * Grade de variações: todas as combinações dos atributos (na ordem digitada). Linha que já existia
 * na mesma combinação mantém id, SKU, GTIN e preço; as novas ganham SKU sugerido `BASE-P-AZUL`.
 */
export function buildVariantGrid(attributes: readonly AttributeDraft[], existing: readonly VariantRow[], baseSku: string): VariantRow[] {
  const usable = attributes
    .map((attribute) => ({ name: attribute.name.trim(), values: attribute.values.filter((value) => value.trim()) }))
    .filter((attribute) => attribute.name && attribute.values.length > 0);
  if (usable.length === 0) return [];
  let combinations: Array<Record<string, string>> = [{}];
  for (const attribute of usable) {
    combinations = combinations.flatMap((combination) => attribute.values.map((value) => ({ ...combination, [attribute.name]: value })));
  }
  const byKey = new Map(existing.map((row) => [attributesKey(row.attributes), row]));
  const base = skuPart(baseSku);
  return combinations.map((combination) => {
    const key = attributesKey(combination);
    const previous = byKey.get(key);
    if (previous) return { ...previous, key, attributes: combination };
    const suffix = Object.values(combination).map(skuPart).filter(Boolean).join("-");
    return { key, attributes: combination, sku: [base, suffix].filter(Boolean).join("-"), gtin: "", price: "", active: true };
  });
}

/** Soma de quantidade × preço no kit, em centavos (mesma conta do servidor). Linha inválida não soma. */
export function kitTotalCents(rows: readonly KitRow[]): number {
  return rows.reduce((total, row) => {
    const quantity = normalizeQuantity(row.quantity);
    const unit = moneyInputToCents(row.unitPrice);
    if (quantity === null || typeof unit !== "number") return total;
    return total + multiplyQuantity(unit, quantity);
  }, 0);
}

const FISCAL_FIELDS = [
  { field: "ncm", type: "ncm", label: "O NCM tem 8 dígitos (ex.: 1006.30.21)." },
  { field: "cest", type: "cest", label: "O CEST tem 7 dígitos (ex.: 01.001.00)." },
  { field: "nbs", type: "nbs", label: "A NBS tem 9 dígitos (ex.: 1.0101.11.00)." },
  { field: "cClassTrib", type: "cclasstrib", label: "O cClassTrib tem 6 dígitos (ex.: 000001)." },
  { field: "cTribNac", type: "ctribnac", label: "O código de tributação nacional tem 6 dígitos (ex.: 01.07.01)." },
] as const;

function isGoods(type: CatalogItemType): boolean {
  return type !== "servico";
}

/** Erros que a tela já consegue apontar (campo → mensagem). Vazio = pode enviar. */
export function validateCatalogForm(values: CatalogFormValues, selfId?: string): Record<string, string> {
  const errors: Record<string, string> = {};
  const name = values.name.trim();
  if (!name) errors.name = "Informe o nome do item.";
  else if (name.length > LIMITS.name) errors.name = `Use até ${LIMITS.name} caracteres no nome.`;
  const sku = values.sku.trim();
  if (!sku) errors.sku = "Informe o código (SKU) do item.";
  else if (sku.length > LIMITS.sku) errors.sku = `Use até ${LIMITS.sku} caracteres no código.`;

  const needsPrice = !(values.type === "kit" && values.kitPricing === "soma");
  const price = moneyInputToCents(values.price);
  if (needsPrice && (price === undefined || price === null)) errors.price = "Informe um valor de venda válido (ex.: 49,90).";
  if (moneyInputToCents(values.cost) === null) errors.cost = "Informe um custo válido (ex.: 20,00) ou deixe em branco.";

  for (const { field, type, label } of FISCAL_FIELDS) {
    const raw = values[field].trim();
    if (!raw) continue;
    if (!isGoods(values.type) && (field === "ncm" || field === "cest")) continue;
    if (values.type !== "servico" && (field === "nbs" || field === "cTribNac")) continue;
    if (normalizeFiscalCode(type, raw) === null) errors[`fiscal.${field}`] = label;
  }
  if (values.type === "servico" && values.serviceCodeLc116.trim() && !/^\d{2}\.\d{2}$/u.test(values.serviceCodeLc116.trim())) {
    errors["fiscal.serviceCodeLc116"] = "Use o item da lista de serviços no formato 01.07.";
  }
  const nationalCode = values.type === "servico" ? normalizeFiscalCode("ctribnac", values.cTribNac.trim()) : null;
  const lc116 = values.serviceCodeLc116.trim();
  if (nationalCode && /^\d{2}\.\d{2}$/u.test(lc116) && nationalCode.slice(0, 4) !== lc116.replace(".", "")) {
    errors["fiscal.cTribNac"] = `Escolha um código do item ${lc116} da LC 116 (os 4 primeiros dígitos são o item e o subitem).`;
  }

  if (values.type === "produto" && values.format === "com_variacao") {
    if (values.variants.length === 0) errors.variants = "Digite ao menos um atributo com valores para gerar as variações.";
    values.variants.forEach((variant, index) => {
      if (!variant.sku.trim()) errors[`variants.${index}.sku`] = "Informe o código (SKU) da variação.";
      if (moneyInputToCents(variant.price) === null) errors[`variants.${index}.salePriceCents`] = "Preço inválido.";
    });
  }

  if (values.type === "kit") {
    if (values.kitComponents.length === 0) errors.kit = "Adicione ao menos um item ao kit.";
    values.kitComponents.forEach((row, index) => {
      const prefix = `kit.components.${index}`;
      if (selfId !== undefined && row.componentItemId === selfId) errors[`${prefix}.componentItemId`] = "O kit não pode conter ele mesmo.";
      if (normalizeQuantity(row.quantity) === null) errors[`${prefix}.quantity`] = "Quantidade maior que zero (ex.: 2 ou 0,5).";
      if (typeof moneyInputToCents(row.unitPrice) !== "number") errors[`${prefix}.unitPriceCents`] = "Preço no kit inválido.";
    });
  }
  return errors;
}

/** Avisos que não impedem salvar. */
export function formWarnings(values: CatalogFormValues): string[] {
  const warnings: string[] = [];
  if (isGoods(values.type) && !values.ncm.trim()) warnings.push("Sem NCM: a nota fiscal vai pedir.");
  if (values.type === "servico" && !values.serviceCodeLc116.trim() && !values.nbs.trim()) {
    warnings.push("Sem código de serviço (LC 116) ou NBS: a nota de serviço vai pedir.");
  }
  return warnings;
}

function digitsOf(type: (typeof FISCAL_FIELDS)[number]["type"], raw: string): string | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  return normalizeFiscalCode(type, text) ?? text;
}

/** Valores da tela → corpo da API (criação; na edição o mesmo corpo vai como PATCH, sem o tipo). */
export function toCatalogPayload(values: CatalogFormValues): CatalogItemBody {
  const fiscal: NonNullable<CatalogItemBody["fiscal"]> = {};
  if (isGoods(values.type)) {
    const ncm = digitsOf("ncm", values.ncm);
    const cest = digitsOf("cest", values.cest);
    if (ncm) fiscal.ncm = ncm;
    if (cest) fiscal.cest = cest;
    if (values.origin !== "") fiscal.origin = Number(values.origin);
  } else {
    const nbs = digitsOf("nbs", values.nbs);
    if (nbs) fiscal.nbs = nbs;
    if (values.serviceCodeLc116.trim()) fiscal.serviceCodeLc116 = values.serviceCodeLc116.trim();
    const cTribNac = digitsOf("ctribnac", values.cTribNac);
    if (cTribNac) fiscal.cTribNac = cTribNac;
  }
  const cClassTrib = digitsOf("cclasstrib", values.cClassTrib);
  if (cClassTrib) fiscal.cClassTrib = cClassTrib;

  const withVariants = values.type === "produto" && values.format === "com_variacao";
  const kit = values.type === "kit"
    ? {
      pricing: values.kitPricing,
      components: values.kitComponents.map((row) => ({
        componentItemId: row.componentItemId,
        ...(row.componentVariantId ? { componentVariantId: row.componentVariantId } : {}),
        quantity: normalizeQuantity(row.quantity) ?? row.quantity,
        unitPriceCents: moneyInputToCents(row.unitPrice) ?? 0,
      })),
    }
    : null;
  const price = values.type === "kit" && values.kitPricing === "soma"
    ? kitTotalCents(values.kitComponents)
    : moneyInputToCents(values.price) ?? 0;
  const cost = moneyInputToCents(values.cost);
  const gtin = values.gtin.trim();
  const description = values.description.trim();

  return {
    type: values.type,
    format: withVariants ? "com_variacao" : "simples",
    name: values.name.trim(),
    sku: values.sku.trim(),
    ...(gtin ? { gtin } : {}),
    unit: values.unit,
    salePriceCents: price,
    ...(typeof cost === "number" ? { costPriceCents: cost } : {}),
    ...(values.categoryId ? { categoryId: values.categoryId } : {}),
    ...(description ? { description } : {}),
    fiscal,
    variants: withVariants
      ? values.variants.map((variant) => {
        const variantPrice = moneyInputToCents(variant.price);
        const variantGtin = variant.gtin.trim();
        return {
          ...(variant.id ? { id: variant.id } : {}),
          attributes: variant.attributes,
          sku: variant.sku.trim(),
          ...(variantGtin ? { gtin: variantGtin } : {}),
          ...(typeof variantPrice === "number" ? { salePriceCents: variantPrice } : {}),
          ...(variant.costPriceCents !== undefined ? { costPriceCents: variant.costPriceCents } : {}),
          active: variant.active,
        };
      })
      : [],
    kit,
    active: values.active,
    // FIX-O11B: só produto controla lote/validade; os outros tipos não mandam as marcas (o servidor mantém falso).
    ...(values.type === "produto" ? { tracksLots: values.tracksLots, tracksExpiry: values.tracksLots && values.tracksExpiry } : {}),
  };
}

/** Item gravado → valores da tela (edição). */
export function formFromItem(item: CatalogItem): CatalogFormValues {
  const attributes: AttributeDraft[] = [];
  for (const variant of item.variants) {
    for (const [name, value] of Object.entries(variant.attributes)) {
      let attribute = attributes.find((entry) => entry.name === name);
      if (!attribute) {
        attribute = { name, values: [] };
        attributes.push(attribute);
      }
      if (!attribute.values.some((existing) => existing.toLowerCase() === value.toLowerCase())) attribute.values.push(value);
    }
  }
  const fiscal = item.fiscal ?? {};
  return {
    ...emptyCatalogForm(item.type),
    format: item.format,
    name: item.name,
    sku: item.sku,
    gtin: item.gtin ?? "",
    unit: item.unit,
    price: centsToInput(item.salePriceCents),
    cost: centsToInput(item.costPriceCents),
    categoryId: item.categoryId ?? "",
    description: item.description ?? "",
    active: item.active,
    ncm: fiscal.ncm ? formatFiscalCode("ncm", fiscal.ncm) : "",
    cest: fiscal.cest ? formatFiscalCode("cest", fiscal.cest) : "",
    origin: fiscal.origin === undefined ? "" : String(fiscal.origin),
    nbs: fiscal.nbs ? formatFiscalCode("nbs", fiscal.nbs) : "",
    cClassTrib: fiscal.cClassTrib ?? "",
    serviceCodeLc116: fiscal.serviceCodeLc116 ?? "",
    cTribNac: fiscal.cTribNac ? formatFiscalCode("ctribnac", fiscal.cTribNac) : "",
    attributes,
    variants: item.variants.map((variant) => ({
      key: attributesKey(variant.attributes),
      id: variant.id,
      attributes: variant.attributes,
      sku: variant.sku,
      gtin: variant.gtin ?? "",
      price: centsToInput(variant.salePriceCents),
      ...(variant.costPriceCents !== undefined ? { costPriceCents: variant.costPriceCents } : {}),
      active: variant.active,
    })),
    kitPricing: item.kit?.pricing ?? "soma",
    kitComponents: (item.kit?.components ?? []).map((component, index) => ({
      key: `${component.componentItemId}-${index}`,
      componentItemId: component.componentItemId,
      // O nome do componente não vem no item: a tela mostra o código até buscar o nome.
      componentName: "",
      ...(component.componentVariantId ? { componentVariantId: component.componentVariantId } : {}),
      quantity: component.quantity.replace(".", ","),
      unitPrice: centsToInput(component.unitPriceCents),
    })),
    tracksLots: item.tracksLots === true,
    tracksExpiry: item.tracksExpiry === true,
  };
}

/** Campos que o servidor confere juntos: mudou um, vão os dois. */
const LINKED_FIELDS = [["format", "variants"], ["tracksLots", "tracksExpiry"]] as const;

function toCatalogPatch(values: CatalogFormValues): CatalogItemPatch {
  const { type: _type, ...body } = toCatalogPayload(values);
  // Campo apagado vai vazio (o servidor limpa). Custo apagado não vai: a API não limpa custo.
  return { ...body, gtin: values.gtin.trim(), description: values.description.trim(), categoryId: values.categoryId };
}

/**
 * FIX-REV-E: só o que a pessoa mudou desde que abriu o item. Preço que ela não mexeu não vai: salvar a descrição não desfaz um reajuste em
 * massa. Nada mudou → vai só o nome, igual.
 */
export function changedCatalogPatch(values: CatalogFormValues, opened: CatalogFormValues): CatalogItemPatch {
  const typed = toCatalogPatch(values);
  const before = toCatalogPatch(opened);
  const keys = (Object.keys(typed) as Array<keyof CatalogItemPatch>).filter((key) => JSON.stringify(typed[key]) !== JSON.stringify(before[key]));
  const sent = new Set<keyof CatalogItemPatch>(keys.length > 0 ? keys : ["name"]);
  for (const pair of LINKED_FIELDS) if (pair.some((key) => sent.has(key))) pair.forEach((key) => sent.add(key));
  return Object.fromEntries(Object.entries(typed).filter(([key]) => sent.has(key as keyof CatalogItemPatch))) as CatalogItemPatch;
}

/** O que vai mudar no item de AGORA se a pessoa salvar o que digitou (só os campos que ela mexeu). */
export function catalogDifferences(current: CatalogItem, values: CatalogFormValues, patch: CatalogItemPatch, categoryName: (id: string) => string): ChangedRow[] {
  const rows: ChangedRow[] = [];
  const now = formFromItem(current);
  const add = (key: keyof CatalogItemPatch, label: string, read: (form: CatalogFormValues) => string) => {
    if (!(key in patch)) return;
    const [before, typed] = [read(now), read(values)];
    if (before !== typed) rows.push({ label, now: before, typed });
  };
  const text = (value: string) => value.trim() || "em branco";
  const money = (value: string) => {
    const cents = moneyInputToCents(value);
    return typeof cents === "number" ? formatBRL(fromCents(cents)) : "em branco";
  };
  const yesNo = (value: boolean) => (value ? "sim" : "não");
  add("name", "Nome", (form) => text(form.name));
  add("sku", "Código (SKU)", (form) => text(form.sku));
  add("salePriceCents", "Preço de venda", (form) => (form.type === "kit" && form.kitPricing === "soma" ? formatBRL(fromCents(kitTotalCents(form.kitComponents))) : money(form.price)));
  add("costPriceCents", "Custo", (form) => money(form.cost));
  add("unit", "Unidade", (form) => form.unit);
  add("categoryId", "Categoria", (form) => (form.categoryId ? categoryName(form.categoryId) : "sem categoria"));
  add("gtin", "Código de barras", (form) => text(form.gtin));
  add("description", "Descrição", (form) => text(form.description));
  add("active", "Ativo", (form) => yesNo(form.active));
  add("tracksLots", "Controla lote", (form) => yesNo(form.tracksLots));
  add("tracksExpiry", "Controla validade", (form) => yesNo(form.tracksExpiry));
  add("variants", "Variações", (form) => form.variants
    .map((row) => `${Object.values(row.attributes).join(" / ")} (${row.sku.trim()}): ${row.price.trim() ? money(row.price) : "preço do item"}${row.active ? "" : ", inativa"}`).join("; ") || "nenhuma");
  const kitNames = new Map(values.kitComponents.map((row) => [row.componentItemId, row.componentName]));
  add("kit", "Itens do kit", (form) => form.kitComponents.map((row) => `${row.quantity} × ${kitNames.get(row.componentItemId) || row.componentName || "outro item"} a ${money(row.unitPrice)}`).join("; ") || "nenhum");
  add("fiscal", "Dados fiscais", (form) => [form.ncm, form.cest, form.origin && `origem ${form.origin}`, form.serviceCodeLc116, form.nbs, form.cTribNac, form.cClassTrib].filter(Boolean).join(", ") || "em branco");
  return rows;
}

/** Erros de regra do servidor (só `error`, não avisos) por campo; sem campo vira `form`. */
export function issuesToFieldErrors(issues: readonly CatalogIssue[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    if (issue.severity !== "error") continue;
    const field = issue.field || "form";
    errors[field] ??= issue.message;
  }
  return errors;
}
