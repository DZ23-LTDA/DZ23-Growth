// Validadores locais — CPF/CNPJ (formato), e-mail, telefone BR.
import type { ValidationResult } from "@/types/publicApis";
import { normalizeCnpj } from "../../../backend/shared/src/cnpj";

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
  // F1-FIX2: mesma regra do backend (CNPJ numérico e alfanumérico, IN RFB 2.229/2024).
  const candidate = (input ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  if (candidate.length !== 14) {
    return { valid: false, message: "CNPJ deve ter 14 caracteres (números, ou letras e números)." };
  }
  if (normalizeCnpj(candidate) === null) {
    return { valid: false, message: "CNPJ inválido. Confira os 14 caracteres e o dígito verificador." };
  }
  return { valid: true, message: "CNPJ válido (formato). Use a consulta CNPJ para dados cadastrais." };
}

/** F2-FIX5: documento opcional do cadastro. Vazio passa; 11 dígitos = CPF; o resto segue a regra do CNPJ. */
export function validateCpfOrCnpj(input: string): ValidationResult {
  const raw = (input ?? "").replace(/[^0-9A-Za-z]/g, "");
  if (!raw) return { valid: true, message: "" };
  if (/^\d{11}$/.test(raw)) return validateCpfFormat(raw);
  if (raw.length === 14) return validateCnpjFormat(raw);
  return { valid: false, message: "Documento inválido: CPF tem 11 dígitos e CNPJ tem 14 caracteres." };
}
