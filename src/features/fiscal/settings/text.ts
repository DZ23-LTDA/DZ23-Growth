import { formatInstant, type InstantZone } from "@/lib/instante";

/** Classe da mensagem de erro de um campo (ligada ao campo por `aria-describedby`). */
export const FIELD_ERROR = "text-xs text-danger";

/** "10/01/2027" (dia do instante no fuso dado), sem a hora. */
export const dateOnly = (iso: string | null | undefined, zone: InstantZone): string => formatInstant(iso, zone, "data", "");
