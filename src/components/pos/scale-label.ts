import { divideRoundHalfEven } from "../../../backend/shared/src/rounding";

/**
 * F5-D7 (PEND-86) — etiqueta de balança: EAN-13 que começa com "2" (faixa de uso interno da loja).
 *
 * Formato padrão (o mais comum nas balanças do varejo): `2` + código do produto (5 dígitos) + 1 dígito livre (a balança
 * costuma gravar 0) + valor (5 dígitos) + dígito verificador. O valor é o **preço** da porção em centavos ("01500" = R$ 15,00)
 * ou o **peso** em gramas ("00750" = 0,750 kg), conforme a empresa configura a balança. As posições ficam num objeto de
 * formato para a configuração por empresa (a escolha "preço × peso" e as posições ainda não têm rota no servidor — PEND-86).
 */
export interface ScaleLabelFormat {
  kind: "preco" | "peso";
  codeStart: number;
  codeLength: number;
  valueStart: number;
  valueLength: number;
}

export const DEFAULT_SCALE_LABEL_FORMAT: ScaleLabelFormat = { kind: "preco", codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 };

export interface ScaleLabel {
  productCode: string;
  kind: "preco" | "peso";
  /** Etiqueta de preço: valor da porção em centavos. */
  valueCents: number | null;
  /** Etiqueta de peso: gramas (= milésimos de quilo). */
  weightGrams: number | null;
}

/** Dígito verificador do EAN-13 a partir dos 12 primeiros dígitos (pesos 1 e 3 alternados). */
export function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let index = 0; index < 12; index += 1) sum += Number(first12[index]) * (index % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/** Lê a etiqueta; `null` quando o código não é etiqueta de balança (outro prefixo, tamanho, letras, verificador errado, valor 0). */
export function parseScaleLabel(code: string, format: ScaleLabelFormat = DEFAULT_SCALE_LABEL_FORMAT): ScaleLabel | null {
  const text = code.trim();
  if (!/^2\d{12}$/u.test(text)) return null;
  if (ean13CheckDigit(text.slice(0, 12)) !== Number(text[12])) return null;
  const productCode = text.slice(format.codeStart, format.codeStart + format.codeLength);
  const value = Number(text.slice(format.valueStart, format.valueStart + format.valueLength));
  if (!(value > 0)) return null;
  return format.kind === "preco"
    ? { productCode, kind: "preco", valueCents: value, weightGrams: null }
    : { productCode, kind: "peso", valueCents: null, weightGrams: value };
}

/**
 * Etiqueta de PREÇO → quantidade em milésimos pelo preço do quilo do catálogo (meio para o par). É uma conversão de
 * quantidade, não um total: o valor cobrado continua sendo o da prévia do servidor (que recalcula a linha).
 */
export function quantityFromPriceLabel(valueCents: number, unitPriceCents: number): number | null {
  if (!(unitPriceCents > 0) || !(valueCents > 0)) return null;
  const qtyMilli = Number(divideRoundHalfEven(BigInt(valueCents) * 1000n, BigInt(unitPriceCents)));
  return qtyMilli > 0 ? qtyMilli : null;
}

/** O produto da etiqueta: SKU igual ao código (com ou sem zeros à esquerda) ou o campo "código de balança" do cadastro. */
export function matchesScaleCode(product: { sku?: string | null; skillFields?: Record<string, string> }, productCode: string): boolean {
  const plain = productCode.replace(/^0+/u, "");
  const candidates = [product.sku, product.skillFields?.scaleCode, product.skillFields?.codigoBalanca].filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return candidates.some((candidate) => candidate === productCode || candidate.replace(/^0+/u, "") === plain);
}
