import { MAX_MONEY_CENTS, multiplyQuantity } from '../../../shared/src/money.js';

import type {
  CatalogIssue,
  CatalogIssueCode,
  CatalogItemInput,
  CatalogKit,
  CatalogRuleContext,
  CatalogVariantInput,
} from './catalog.types.js';

/**
 * F2-B2: regras puras do catálogo. Erro (`severity: 'error'`) bloqueia a gravação; aviso não.
 *
 * O que depende do banco fica no repositório e no próprio banco: SKU único na empresa entre itens
 * e variações (`SKU_DUPLICATE`), componente existente e da mesma empresa. Aqui só o que se decide
 * com o item na mão (e, para kit, o tipo/estado dos componentes que o repositório passa em
 * `context.components`).
 *
 * Formato dos códigos fiscais: só dígitos (NCM 8, CEST 7, NBS 9, cClassTrib 6; LC 116 "01.07").
 * A conferência contra as tabelas oficiais (NCM existe?) é da B4 com a A5 (`fiscal-codes.ts`);
 * estas expressões são o mínimo que o banco também exige (CHECK).
 */

/** Unidades comerciais aceitas (uCom da NF-e tem até 6 caracteres). */
export const COMMERCIAL_UNITS: readonly string[] = [
  'UN', 'KG', 'G', 'MG', 'T', 'L', 'ML', 'M', 'CM', 'MM', 'M2', 'M3', 'CX', 'PC', 'PCT', 'DZ', 'PAR', 'H', 'MIN',
  'DIA', 'MES', 'KIT', 'FD', 'SC', 'RL', 'GL', 'LT', 'FR', 'BD', 'AMP', 'CJ', 'JG', 'KM', 'MWH', 'KWH', 'SV',
];

export const CATALOG_LIMITS = { name: 120, sku: 60, description: 10_000, indOp: 20, attribute: 60 } as const;

const QUANTITY_PATTERN = /^\d{1,10}(?:\.\d{1,4})?$/u;
const FISCAL_PATTERNS = {
  ncm: /^\d{8}$/u,
  cest: /^\d{7}$/u,
  nbs: /^\d{9}$/u,
  cClassTrib: /^\d{6}$/u,
  serviceCodeLc116: /^\d{2}\.\d{2}$/u,
  cTribNac: /^\d{6}$/u,
} as const;

const messages: Record<CatalogIssueCode, string> = {
  NAME_REQUIRED: 'Informe o nome do item.',
  NAME_TOO_LONG: `Use um nome com até ${CATALOG_LIMITS.name} caracteres (limite da nota fiscal).`,
  SKU_REQUIRED: 'Informe o código (SKU) do item.',
  SKU_INVALID: `Use um código (SKU) com até ${CATALOG_LIMITS.sku} caracteres.`,
  SKU_DUPLICATE: 'Este código (SKU) já está em uso nesta empresa. Use outro código.',
  UNIT_INVALID: 'Escolha uma unidade da lista (UN, KG, L, CX, H…).',
  PRICE_INVALID: 'Informe um valor em reais, sem número negativo.',
  WEIGHT_INVALID: 'Informe o peso em kg com ponto e até 4 casas (ex.: 0.25).',
  DESCRIPTION_TOO_LONG: `Use uma descrição com até ${CATALOG_LIMITS.description} caracteres.`,
  TYPE_INVALID: 'Escolha o tipo: produto, serviço ou kit.',
  FORMAT_INVALID: 'Escolha o formato: simples ou com variação.',
  GTIN_INVALID: 'O código de barras (GTIN/EAN) não confere. Confira os números ou deixe em branco.',
  FISCAL_FORMAT_INVALID: 'O código fiscal está em formato errado. Confira os dígitos.',
  VARIANTS_REQUIRED: 'Cadastre ao menos uma variação ou mude o formato para simples.',
  VARIANTS_NOT_ALLOWED: 'Item simples não tem variação. Mude o formato para "com variação".',
  VARIANT_ATTRIBUTES_REQUIRED: 'Cada variação precisa de ao menos um atributo preenchido (ex.: Cor: Azul).',
  VARIANT_DUPLICATE: 'Já existe uma variação com estes mesmos atributos. Mude um dos valores.',
  SERVICE_VARIANT: 'Serviço não tem variação. Cadastre um serviço para cada opção.',
  KIT_REQUIRED: 'Adicione ao menos um item ao kit.',
  KIT_NOT_ALLOWED: 'Só um kit tem itens dentro. Mude o tipo para kit ou remova os itens.',
  KIT_VARIANT: 'Kit não tem variação. Escolha a variação de cada item dentro do kit.',
  KIT_NESTED: 'Um kit não pode conter outro kit. Adicione os itens dele diretamente.',
  KIT_SELF: 'O kit não pode conter ele mesmo. Remova este item da lista.',
  KIT_COMPONENT_DUPLICATE: 'Este item já está no kit. Ajuste a quantidade em vez de repetir.',
  KIT_COMPONENT_NOT_FOUND: 'Item do kit não encontrado nesta empresa. Escolha outro item.',
  KIT_COMPONENT_INACTIVE: 'Item do kit está inativo. Ative o item ou tire-o do kit.',
  KIT_QUANTITY_INVALID: 'Informe uma quantidade maior que zero, com até 4 casas.',
  NCM_MISSING: 'Sem NCM: a nota fiscal vai pedir. Preencha quando puder.',
  SERVICE_CODE_MISSING: 'Sem código de serviço (LC 116 ou NBS): a nota de serviço vai pedir. Preencha quando puder.',
  CTRIBNAC_NOT_SERVICE: 'O código de tributação nacional (cTribNac) é só de serviço. Tire o código ou mude o tipo para serviço.',
  CTRIBNAC_LC116_MISMATCH: 'O código de tributação nacional não é do item da LC 116 deste serviço: os 4 primeiros dígitos têm de ser o item e o subitem (ex.: 01.07 → 01.07.01). Escolha um código do mesmo item.',
  LOT_CONTROL_PRODUCT_ONLY: 'Só produto controla lote e validade. Desmarque o controle de lote e de validade deste item.',
  EXPIRY_REQUIRES_LOT_CONTROL: 'Para controlar validade, ligue também o controle de lote (a validade é de cada lote).',
};

const WARNINGS = new Set<CatalogIssueCode>(['NCM_MISSING', 'SERVICE_CODE_MISSING']);

export function catalogIssueMessage(code: CatalogIssueCode): string {
  return messages[code];
}

/** `2026-06-30` → `30/06/2026`. */
function brazilianDate(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

/**
 * F4-B6: texto do aviso FISCAL_CODE_NOT_VALID_ON (NCM, CEST, NBS ou cClassTrib que não vale na data). A conferência
 * depende da tabela oficial e é do serviço; aqui só a frase, com a data consultada e a vigência em DD/MM/AAAA.
 * `code` já vem com a máscara oficial. Sem vigência (código fora da tabela inteira) diz que não consta.
 */
export function catalogFiscalNotValidOnMessage(input: { label: string; code: string; on: string; validFrom?: string | null; validTo?: string | null }): string {
  const subject = `${input.label} ${input.code}`;
  const next = 'Você pode salvar, mas a nota fiscal não sai com ele: escolha o código vigente na data da operação (busque pela descrição).';
  if (!input.validFrom) return `O ${subject} não consta na tabela oficial em ${brazilianDate(input.on)}. ${next}`;
  const range = input.validTo
    ? `vigente de ${brazilianDate(input.validFrom)} até ${brazilianDate(input.validTo)}`
    : `vigente desde ${brazilianDate(input.validFrom)}`;
  return `O ${subject} não vale em ${brazilianDate(input.on)} (${range}). ${next}`;
}

export function catalogIssue(code: CatalogIssueCode, field?: string): CatalogIssue {
  return { code, severity: WARNINGS.has(code) ? 'warning' : 'error', ...(field === undefined ? {} : { field }), message: messages[code] };
}

/** Valida o item inteiro; devolve erros e avisos na ordem dos campos (lista vazia = tudo certo). */
export function validateCatalogItem(item: CatalogItemInput, context: CatalogRuleContext = {}): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const add = (code: CatalogIssueCode, field?: string) => issues.push(catalogIssue(code, field));

  if (!['produto', 'servico', 'kit'].includes(item.type)) add('TYPE_INVALID', 'type');
  if (!['simples', 'com_variacao'].includes(item.format)) add('FORMAT_INVALID', 'format');

  const name = text(item.name);
  if (!name) add('NAME_REQUIRED', 'name');
  else if (name.length > CATALOG_LIMITS.name) add('NAME_TOO_LONG', 'name');

  checkSku(item.sku, 'sku', add);
  if (present(item.gtin) && !isValidGtin(text(item.gtin))) add('GTIN_INVALID', 'gtin');
  if (!COMMERCIAL_UNITS.includes(text(item.unit).toUpperCase())) add('UNIT_INVALID', 'unit');
  if (!isMoney(item.salePriceCents)) add('PRICE_INVALID', 'salePriceCents');
  if (item.costPriceCents !== undefined && !isMoney(item.costPriceCents)) add('PRICE_INVALID', 'costPriceCents');
  for (const field of ['grossWeightKg', 'netWeightKg'] as const) {
    const value = item[field];
    if (present(value) && !QUANTITY_PATTERN.test(text(value))) add('WEIGHT_INVALID', field);
  }
  if ((item.description ?? '').length > CATALOG_LIMITS.description) add('DESCRIPTION_TOO_LONG', 'description');

  checkVariants(item, add);
  checkKit(item, context, add);
  checkFiscal(item, add);
  checkInventoryControl(item, add);
  return issues;
}

/**
 * FIX-O11B (ADR-0007 §2.7): só produto controla lote/validade, e validade exige lote (o mesmo CHECK
 * catalog_items_tracks_expiry_check do banco). A conferência do estoque ao mudar é do serviço (inventory-control.ts).
 */
function checkInventoryControl(item: CatalogItemInput, add: Add): void {
  const lots = item.tracksLots === true;
  const expiry = item.tracksExpiry === true;
  if (item.type !== 'produto') {
    // JUNCAO-O12 (T-O11-13): os dois erros de uma vez, para não pedir duas rodadas de 422.
    if (lots) add('LOT_CONTROL_PRODUCT_ONLY', 'tracksLots');
    if (expiry) add('LOT_CONTROL_PRODUCT_ONLY', 'tracksExpiry');
    return;
  }
  if (expiry && !lots) add('EXPIRY_REQUIRES_LOT_CONTROL', 'tracksExpiry');
}

export function hasCatalogErrors(issues: readonly CatalogIssue[]): boolean {
  return issues.some((issue) => issue.severity === 'error');
}

/** Preço do kit: soma dos componentes (quantidade × preço no kit) ou o preço fixo do item. */
export function kitPriceCents(item: { salePriceCents: number; kit: CatalogKit | null | undefined }): number {
  if (!item.kit || item.kit.pricing === 'fixo') return item.salePriceCents;
  return item.kit.components.reduce((sum, component) => sum + multiplyQuantity(component.unitPriceCents, component.quantity), 0);
}

/**
 * Chave da combinação de atributos, sem caixa e sem espaço nas pontas, em ordem de nome:
 * { Cor: 'Azul', Tamanho: 'P' } e { tamanho: ' p ', cor: 'AZUL' } dão a mesma chave.
 */
export function variantAttributesKey(attributes: Readonly<Record<string, string>>): string {
  const entries = Object.entries(attributes)
    .map(([key, value]) => [key.trim().toLowerCase(), String(value ?? '').trim().toLowerCase()] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify(entries);
}

/** Atributos com nome e valor sem espaço nas pontas; pares vazios saem. */
export function normalizeVariantAttributes(attributes: Readonly<Record<string, string>>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    const name = key.trim();
    const content = String(value ?? '').trim();
    if (name && content) normalized[name] = content;
  }
  return normalized;
}

/** GTIN-8, 12, 13 ou 14 com dígito verificador GS1 (módulo 10, pesos 3 e 1 da direita). */
export function isValidGtin(value: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/u.test(value)) return false;
  const digits = [...value].map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** Quantidade decimal maior que zero, com ponto e até 4 casas. */
export function isValidCatalogQuantity(value: unknown): value is string {
  return typeof value === 'string' && QUANTITY_PATTERN.test(value) && /[1-9]/u.test(value);
}

type Add = (code: CatalogIssueCode, field?: string) => void;

function checkSku(value: unknown, field: string, add: Add): void {
  const sku = text(value);
  if (!sku) add('SKU_REQUIRED', field);
  else if (sku.length > CATALOG_LIMITS.sku) add('SKU_INVALID', field);
}

function checkVariants(item: CatalogItemInput, add: Add): void {
  const variants: readonly CatalogVariantInput[] = item.variants ?? [];
  const wantsVariants = item.format === 'com_variacao' || variants.length > 0;
  if (item.type === 'servico' && wantsVariants) return add('SERVICE_VARIANT', 'variants');
  if (item.type === 'kit' && wantsVariants) return add('KIT_VARIANT', 'variants');
  if (item.format === 'com_variacao' && variants.length === 0) return add('VARIANTS_REQUIRED', 'variants');
  if (item.format !== 'com_variacao' && variants.length > 0) return add('VARIANTS_NOT_ALLOWED', 'variants');

  const combinations = new Set<string>();
  const skus = new Set<string>([text(item.sku).toLowerCase()]);
  variants.forEach((variant, index) => {
    const prefix = `variants.${index}`;
    const attributes = normalizeVariantAttributes(variant.attributes);
    if (Object.keys(attributes).length === 0) add('VARIANT_ATTRIBUTES_REQUIRED', `${prefix}.attributes`);
    else if (Object.entries(attributes).some(([key, value]) => key.length > CATALOG_LIMITS.attribute || value.length > CATALOG_LIMITS.attribute)) {
      add('VARIANT_ATTRIBUTES_REQUIRED', `${prefix}.attributes`);
    } else {
      const key = variantAttributesKey(attributes);
      if (combinations.has(key)) add('VARIANT_DUPLICATE', `${prefix}.attributes`);
      combinations.add(key);
    }
    checkSku(variant.sku, `${prefix}.sku`, add);
    const sku = text(variant.sku).toLowerCase();
    if (sku) {
      if (skus.has(sku)) add('SKU_DUPLICATE', `${prefix}.sku`);
      skus.add(sku);
    }
    if (present(variant.gtin) && !isValidGtin(text(variant.gtin))) add('GTIN_INVALID', `${prefix}.gtin`);
    if (variant.salePriceCents !== undefined && !isMoney(variant.salePriceCents)) add('PRICE_INVALID', `${prefix}.salePriceCents`);
    if (variant.costPriceCents !== undefined && !isMoney(variant.costPriceCents)) add('PRICE_INVALID', `${prefix}.costPriceCents`);
  });
}

function checkKit(item: CatalogItemInput, context: CatalogRuleContext, add: Add): void {
  const kit = item.kit ?? null;
  if (item.type !== 'kit') {
    if (kit && kit.components.length > 0) add('KIT_NOT_ALLOWED', 'kit');
    return;
  }
  if (!kit || kit.components.length === 0) return add('KIT_REQUIRED', 'kit');
  if (kit.pricing !== 'soma' && kit.pricing !== 'fixo') add('KIT_REQUIRED', 'kit.pricing');

  const seen = new Set<string>();
  kit.components.forEach((component, index) => {
    const prefix = `kit.components.${index}`;
    if (context.selfId !== undefined && component.componentItemId === context.selfId) return add('KIT_SELF', `${prefix}.componentItemId`);
    const key = `${component.componentItemId}|${component.componentVariantId ?? ''}`;
    if (seen.has(key)) add('KIT_COMPONENT_DUPLICATE', `${prefix}.componentItemId`);
    seen.add(key);
    if (!isValidCatalogQuantity(component.quantity)) add('KIT_QUANTITY_INVALID', `${prefix}.quantity`);
    if (!isMoney(component.unitPriceCents)) add('PRICE_INVALID', `${prefix}.unitPriceCents`);
    if (!context.components) return;
    const info = context.components.get(component.componentItemId);
    if (!info) return add('KIT_COMPONENT_NOT_FOUND', `${prefix}.componentItemId`);
    if (info.type === 'kit') return add('KIT_NESTED', `${prefix}.componentItemId`);
    if (component.componentVariantId !== undefined && !(info.variantIds ?? []).includes(component.componentVariantId)) {
      return add('KIT_COMPONENT_NOT_FOUND', `${prefix}.componentVariantId`);
    }
    if (!info.active) add('KIT_COMPONENT_INACTIVE', `${prefix}.componentItemId`);
  });
}

function checkFiscal(item: CatalogItemInput, add: Add): void {
  const fiscal = item.fiscal ?? {};
  for (const [field, pattern] of Object.entries(FISCAL_PATTERNS) as Array<[keyof typeof FISCAL_PATTERNS, RegExp]>) {
    const value = fiscal[field];
    if (present(value) && !pattern.test(text(value))) add('FISCAL_FORMAT_INVALID', `fiscal.${field}`);
  }
  if (fiscal.origin !== undefined && !(Number.isInteger(fiscal.origin) && fiscal.origin >= 0 && fiscal.origin <= 8)) {
    add('FISCAL_FORMAT_INVALID', 'fiscal.origin');
  }
  if (present(fiscal.indOp) && text(fiscal.indOp).length > CATALOG_LIMITS.indOp) add('FISCAL_FORMAT_INVALID', 'fiscal.indOp');

  if (present(fiscal.cTribNac) && FISCAL_PATTERNS.cTribNac.test(text(fiscal.cTribNac))) {
    if (item.type !== 'servico') add('CTRIBNAC_NOT_SERVICE', 'fiscal.cTribNac');
    else if (present(fiscal.serviceCodeLc116) && text(fiscal.serviceCodeLc116).replace('.', '') !== text(fiscal.cTribNac).slice(0, 4)) {
      add('CTRIBNAC_LC116_MISMATCH', 'fiscal.cTribNac');
    }
  }
  if (item.type === 'servico') {
    if (!present(fiscal.serviceCodeLc116) && !present(fiscal.nbs)) add('SERVICE_CODE_MISSING', 'fiscal.serviceCodeLc116');
  } else if (!present(fiscal.ncm)) {
    add('NCM_MISSING', 'fiscal.ncm');
  }
}

function isMoney(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_MONEY_CENTS;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function present(value: unknown): boolean {
  return text(value).length > 0;
}
