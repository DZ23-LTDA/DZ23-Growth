/**
 * F3-I4 — formatação mínima da página pública (sem puxar o Financeiro inteiro para o pacote do cliente).
 * Dinheiro vem em centavos inteiros; data em AAAA-MM-DD.
 */
const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

export function moneyBr(cents: number): string {
  return BRL.format(cents / 100);
}

export function dateBrPublic(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}
