import { createContext, useContext } from "react";

import type { InstantZone } from "@/lib/instante";
import { FUSO_PADRAO } from "@/lib/date-br";

/**
 * FUSO-3: o fuso da empresa ativa para MOSTRAR data e hora. Quem lê o fuso é o `CompanyZoneProvider` (uma consulta para o app inteiro, a
 * mesma do `useBusinessDay`). Sem provedor (tela pública, administração da plataforma, teste isolado) não há empresa: vale o padrão do
 * produto. `null` = ainda lendo ou erro: `formatInstant` escreve a hora de Brasília e diz que é de Brasília.
 */
export const CompanyZoneContext = createContext<InstantZone>(FUSO_PADRAO);

export function useCompanyZone(): InstantZone {
  return useContext(CompanyZoneContext);
}