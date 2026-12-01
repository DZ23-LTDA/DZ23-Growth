import { useQuery } from "@tanstack/react-query";

import { resolveBranchProfile, type BranchProfile } from "@/app/modules/branch-profiles";
import { useTenant } from "@/hooks/useTenant";
import { CompanySettingsApiClient } from "@/services/company-settings.service";

/**
 * Perfil do ramo da empresa atual (F1-A5).
 *
 * Até a C4 expor `businessBranch` em `/api/auth/me`, o ramo vem das configurações da
 * empresa (mesma chave de cache que as telas já usam). Enquanto carrega, sem ramo ou se a
 * leitura falha, devolve o perfil "nao_definido": a ordem do registro, sem destaques —
 * nunca um menu menor (DEC-63).
 */
export function useBranchProfile(): BranchProfile {
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  const settings = useQuery({
    queryKey: ["company-settings", companyId],
    queryFn: () => CompanySettingsApiClient.get(companyId),
    enabled: Boolean(companyId),
    retry: false,
    staleTime: 5 * 60_000,
  });
  return resolveBranchProfile(settings.data?.businessBranch);
}
