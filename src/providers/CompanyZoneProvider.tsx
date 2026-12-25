import type { ReactNode } from "react";

import { CompanyZoneContext } from "@/contexts/company-zone";
import { useBusinessDay } from "@/hooks/useBusinessDay";

/** FUSO-3: entrega às telas o fuso da empresa ativa, para mostrar data e hora. Trocar de empresa ou de fuso redesenha quem mostra. */
export function CompanyZoneProvider({ children }: { children: ReactNode }) {
  const { timeZone } = useBusinessDay();
  return <CompanyZoneContext.Provider value={timeZone}>{children}</CompanyZoneContext.Provider>;
}