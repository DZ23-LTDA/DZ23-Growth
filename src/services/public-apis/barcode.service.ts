// Código de barras / GTIN — validação local. BYO para enriquecimento.
import type { BarcodeLookupResult } from "@/types/publicApis";
import { api } from "@/lib/api";
import { runtime } from "@/config/runtime";

export function sanitizeBarcode(input: string): string {
  return (input ?? "").replace(/\D/g, "");
}

function gtinChecksum(code: string): boolean {
  const s = sanitizeBarcode(code);
  if (![8, 12, 13, 14].includes(s.length)) return false;
  const digits = s.split("").map(Number);
  const check = digits.pop()!;
  digits.reverse();
  const sum = digits.reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

export function lookupBarcodeLocal(code: string): BarcodeLookupResult {
  const s = sanitizeBarcode(code);
  let format: BarcodeLookupResult["format"] = "unknown";
  if (s.length === 8) format = "EAN-8";
  else if (s.length === 13) format = "EAN-13";
  else if (s.length === 14) format = "GTIN-14";
  const valid = gtinChecksum(s);
  return {
    code: s,
    format,
    status: "valid_local",
    warning: valid
      ? "Código válido (checksum OK). Enriquecimento de catálogo exige provedor BYO (ex.: GS1)."
      : "Checksum inválido. Confira o código de barras.",
  };
}

type OpenFoodFactsEnvelope = {
  data: {
    code: string;
    found: boolean;
    name?: string;
    brands?: string;
    provider: "open_food_facts";
    sourceUrl: string;
  };
};

export async function lookupBarcode(code: string): Promise<BarcodeLookupResult> {
  const local = lookupBarcodeLocal(code);
  if (local.format === "unknown" || local.warning.startsWith("Checksum inválido")) return local;
  if (!runtime.USE_REST_API) return local;
  const response = await api.get<OpenFoodFactsEnvelope>(`/api/public-lookups/barcodes/${encodeURIComponent(local.code)}`, {
    retry: false,
    skipGlobalErrorHandler: true,
  });
  const result = response.data;
  return {
    code: result.code,
    format: local.format,
    ...(result.name ? { name: result.name } : {}),
    ...(result.brands ? { brand: result.brands } : {}),
    status: result.found ? "provider" : "not_found",
    provider: result.provider,
    sourceUrl: result.sourceUrl,
    warning: result.found
      ? "Dados comunitários encontrados no Open Food Facts. Confira o rótulo antes de usar em operação fiscal ou estoque."
      : "Código válido, mas não encontrado no Open Food Facts. Cadastre o produto manualmente ou consulte a GS1.",
  };
}

export function openGs1External(): void {
  window.open("https://gs1br.org/", "_blank", "noopener,noreferrer");
}
