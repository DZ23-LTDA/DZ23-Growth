import { dateTimeBr } from "../detail/labels";

/** Classe da mensagem de erro de um campo (ligada ao campo por `aria-describedby`). */
export const FIELD_ERROR = "text-xs text-danger";

/** "10/01/2027" (data do instante no fuso da empresa), sem a hora. */
export const dateOnly = (iso: string | null | undefined): string => dateTimeBr(iso).slice(0, 10);
