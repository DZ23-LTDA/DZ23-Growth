import type { FiscalStatus } from "./api";

export interface FiscalFilterValues {
  /** Data do fato gerador, AAAA-MM-DD. */
  from: string;
  to: string;
  status: FiscalStatus | "";
  establishmentId: string;
  partyId: string;
  partyName: string;
  /** Número, chave ou referência (o servidor procura nos três). */
  q: string;
}

export const NO_FISCAL_FILTERS: FiscalFilterValues = { from: "", to: "", status: "", establishmentId: "", partyId: "", partyName: "", q: "" };