/**
 * F4-M8b — leitura de texto do gás. O consumo e as leituras são TEXTO decimal de 4 casas (`"1234.5000"`): aqui só se separa o texto em
 * milhares para mostrar. Nunca vira número (sem `Number`, sem float): nenhuma conta de consumo é feita no navegador.
 */
export function formatDecimalText(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(value.trim());
  if (!match) return value;
  const grouped = match[2]!.replace(/\B(?=(\d{3})+(?!\d))/gu, ".");
  return `${match[1]}${grouped}${match[3] !== undefined ? `,${match[3]}` : ""}`;
}
