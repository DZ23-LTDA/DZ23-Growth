import { api } from "@/lib/api";
import type { Tenant } from "@/types/tenant";

export async function listTenants(_userId?: string) {
  const response = await api.get<unknown>("/api/auth/me");
  const data =
    response && typeof response === "object" && "data" in response
      ? (response as { data?: unknown }).data
      : response;
  const payload = data as { tenant?: Tenant | null; companies?: Tenant["company"][]; memberships?: Tenant["membership"][] };

  if (payload.tenant) return [payload.tenant];

  const companies = payload.companies ?? [];
  const memberships = payload.memberships ?? [];
  return companies
    .map((company) => {
      const membership = memberships.find((item) => item.companyId === company.id);
      if (!membership) return null;
      return {
        company,
        workspace: {
          id: membership.workspaceId,
          companyId: company.id,
          name: `${company.name} Workspace`,
          slug: `${company.slug}-workspace`,
        },
        membership,
      } satisfies Tenant;
    })
    .filter((item): item is Tenant => Boolean(item));
}
