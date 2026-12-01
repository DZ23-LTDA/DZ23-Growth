// F1-FIX1 item 4: campo de CNPJ do cadastro da empresa aceita o CNPJ alfanumérico (IN RFB 2.229/2024),
// pela mesma regra única do backend (backend/shared/src/cnpj.ts).
import { normalizeCnpj } from "../../backend/shared/src/cnpj";

/** Mantém dígitos, letras (em maiúsculas) e a máscara (. / -); no máximo 18 caracteres. */
export function sanitizeCnpjInput(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z./-]/g, "").slice(0, 18);
}

/** A busca de dados só sai com CNPJ válido (formato e dígitos verificadores). */
export function canLookupCnpj(value: string): boolean {
  return normalizeCnpj(value) !== null;
}
