// Validadores locais — CPF/CNPJ (formato), e-mail, telefone BR.
import type { ValidationResult } from "@/types/publicApis";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function validateEmail(input: string): ValidationResult {
  const v = (input ?? "").trim();
  if (!v) return { valid: false, message: "Informe um e-mail." };
  if (v.length > 255) return { valid: false, message: "E-mail muito longo." };
  return EMAIL_RE.test(v)
    ? { valid: true, message: "Formato válido." }
    : { valid: false, message: "Formato de e-mail inválido." };
}

export function sanitizePhone(input: string): string {
  return (input ?? "").replace(/\D/g, "");
}

export function validatePhone(input: string): ValidationResult {
  const d = sanitizePhone(input);
  if (d.length === 0) return { valid: false, message: "Informe um telefone." };
  // Aceita 10 (fixo) ou 11 (móvel) dígitos; opcional +55 (13 com DDI)
  const len = d.startsWith("55") && d.length > 11 ? d.length - 2 : d.length;
  const ddd = (d.startsWith("55") && d.length > 11 ? d.slice(2, 4) : d.slice(0, 2)) || "";
  if (len !== 10 && len !== 11) return { valid: false, message: "Telefone deve ter 10 ou 11 dígitos.", details: { ddd } };
  return {
    valid: true,
    message: len === 11 ? "Celular válido." : "Fixo válido.",
    details: { ddd, type: len === 11 ? "mobile" : "landline" },
  };
}

function digitsOnly(s: string): string {
  return (s ?? "").replace(/\D/g, "");
}

export function validateCpfFormat(input: string): ValidationResult {
  const d = digitsOnly(input);
  if (d.length !== 11) return { valid: false, message: "CPF deve ter 11 dígitos." };
  if (/^(\d)\1{10}$/.test(d)) return { valid: false, message: "CPF inválido." };
  const calc = (slice: number) => {
    let sum = 0;
    for (let i = 0; i < slice; i++) sum += Number(d[i]) * (slice + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  const v1 = calc(9);
  const v2 = calc(10);
  if (v1 !== Number(d[9]) || v2 !== Number(d[10])) {
    return { valid: false, message: "CPF inválido (dígito verificador)." };
  }
  return {
    valid: true,
    message:
      "CPF válido (formato). Consulta de situação cadastral exige provedor autorizado e base legal — não disponível nesta versão.",
  };
}

export function validateCnpjFormat(input: string): ValidationResult {
  const d = digitsOnly(input);
  if (d.length !== 14) return { valid: false, message: "CNPJ deve ter 14 dígitos." };
  if (/^(\d)\1{13}$/.test(d)) return { valid: false, message: "CNPJ inválido." };
  const weights1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const weights2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const calc = (slice: number, weights: number[]) => {
    let sum = 0;
    for (let i = 0; i < slice; i++) sum += Number(d[i]) * weights[i];
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  if (calc(12, weights1) !== Number(d[12]) || calc(13, weights2) !== Number(d[13])) {
    return { valid: false, message: "CNPJ inválido (dígito verificador)." };
  }
  return { valid: true, message: "CNPJ válido (formato). Use a consulta CNPJ para dados cadastrais." };
}
