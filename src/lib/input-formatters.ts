const digits = (value: string) => value.replace(/\D/gu, "");

// F1-FIX2: CNPJ alfanumérico (IN RFB 2.229/2024) — letras nas 12 primeiras posições, 2 DV numéricos.
const alphanumeric = (value: string) => value.toUpperCase().replace(/[^0-9A-Z]/gu, "");
const CNPJ_SHAPE = /^[0-9A-Z]{12}\d{2}$/u;

export function formatCpfCnpj(value: string): string {
  const raw = alphanumeric(value).slice(0, 14);
  if (raw.length <= 11 && /^\d*$/u.test(raw)) {
    return raw.replace(/^(\d{3})(\d)/u, "$1.$2")
      .replace(/^(\d{3})\.(\d{3})(\d)/u, "$1.$2.$3")
      .replace(/\.(\d{3})(\d)/u, ".$1-$2");
  }
  return raw.replace(/^([0-9A-Z]{2})([0-9A-Z])/u, "$1.$2")
    .replace(/^([0-9A-Z]{2})\.([0-9A-Z]{3})([0-9A-Z])/u, "$1.$2.$3")
    .replace(/\.([0-9A-Z]{3})([0-9A-Z])/u, ".$1/$2")
    .replace(/\/([0-9A-Z]{4})([0-9A-Z])/u, "/$1-$2");
}

export function formatCep(value: string): string {
  return digits(value).slice(0, 8).replace(/^(\d{5})(\d)/u, "$1-$2");
}

export function formatBrazilPhone(value: string): string {
  let raw = digits(value).slice(0, 13);
  if (raw.startsWith("55") && raw.length > 11) raw = raw.slice(2);
  raw = raw.slice(0, 11);
  if (raw.length <= 10) {
    return raw.replace(/^(\d{2})(\d)/u, "($1) $2").replace(/(\d{4})(\d)/u, "$1-$2");
  }
  return raw.replace(/^(\d{2})(\d)/u, "($1) $2").replace(/(\d{5})(\d)/u, "$1-$2");
}

export function isValidCpfCnpjLength(value: string): boolean {
  const raw = alphanumeric(value);
  return /^\d{11}$/u.test(raw) || CNPJ_SHAPE.test(raw);
}

export function isValidCepLength(value: string): boolean {
  return digits(value).length === 8;
}

export function isValidBrazilPhoneLength(value: string): boolean {
  const raw = digits(value);
  const localLength = raw.startsWith("55") && raw.length > 11 ? raw.length - 2 : raw.length;
  return localLength === 10 || localLength === 11;
}

