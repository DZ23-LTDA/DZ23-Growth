const digits = (value: string) => value.replace(/\D/gu, "");

export function formatCpfCnpj(value: string): string {
  const raw = digits(value).slice(0, 14);
  if (raw.length <= 11) {
    return raw.replace(/^(\d{3})(\d)/u, "$1.$2")
      .replace(/^(\d{3})\.(\d{3})(\d)/u, "$1.$2.$3")
      .replace(/\.(\d{3})(\d)/u, ".$1-$2");
  }
  return raw.replace(/^(\d{2})(\d)/u, "$1.$2")
    .replace(/^(\d{2})\.(\d{3})(\d)/u, "$1.$2.$3")
    .replace(/\.(\d{3})(\d)/u, ".$1/$2")
    .replace(/(\d{4})(\d)/u, "$1-$2");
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
  const length = digits(value).length;
  return length === 11 || length === 14;
}

export function isValidCepLength(value: string): boolean {
  return digits(value).length === 8;
}

export function isValidBrazilPhoneLength(value: string): boolean {
  const raw = digits(value);
  const localLength = raw.startsWith("55") && raw.length > 11 ? raw.length - 2 : raw.length;
  return localLength === 10 || localLength === 11;
}

