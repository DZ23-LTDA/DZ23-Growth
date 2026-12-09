/**
 * Fusos de negócio que a empresa pode escolher (F3-FUSO: muda "hoje", vencimentos e o horário da régua).
 * São as zonas IANA do Brasil que o servidor aceita; o rótulo mostra a cidade e a diferença para UTC.
 * Ordem: do fuso mais adiantado (Noronha) ao mais atrasado (Acre).
 */
export interface BrazilTimezone {
  id: string;
  label: string;
}

export const BRAZIL_TIMEZONES: readonly BrazilTimezone[] = [
  { id: "America/Noronha", label: "Fernando de Noronha (UTC−2)" },
  { id: "America/Sao_Paulo", label: "Brasília e São Paulo (UTC−3)" },
  { id: "America/Bahia", label: "Salvador (UTC−3)" },
  { id: "America/Fortaleza", label: "Fortaleza (UTC−3)" },
  { id: "America/Recife", label: "Recife (UTC−3)" },
  { id: "America/Maceio", label: "Maceió (UTC−3)" },
  { id: "America/Belem", label: "Belém (UTC−3)" },
  { id: "America/Araguaina", label: "Araguaína (UTC−3)" },
  { id: "America/Santarem", label: "Santarém (UTC−3)" },
  { id: "America/Manaus", label: "Manaus (UTC−4)" },
  { id: "America/Cuiaba", label: "Cuiabá (UTC−4)" },
  { id: "America/Campo_Grande", label: "Campo Grande (UTC−4)" },
  { id: "America/Porto_Velho", label: "Porto Velho (UTC−4)" },
  { id: "America/Boa_Vista", label: "Boa Vista (UTC−4)" },
  { id: "America/Rio_Branco", label: "Rio Branco (UTC−5)" },
  { id: "America/Eirunepe", label: "Eirunepé (UTC−5)" },
];

const BY_ID: ReadonlyMap<string, string> = new Map(BRAZIL_TIMEZONES.map((zone) => [zone.id, zone.label]));

/** Rótulo da zona; fora da lista, o próprio nome (nunca some nem vira outra). */
export function timezoneOptionLabel(id: string): string {
  return BY_ID.get(id) ?? id;
}
