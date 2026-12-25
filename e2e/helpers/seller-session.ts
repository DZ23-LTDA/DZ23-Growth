import type { BrowserContext } from "@playwright/test";
import { PRESET_PROFILES } from "../../backend/api/src/access-control/presets";
import type { PresetProfileKey } from "../../backend/shared/src/access-control";
import { OWNER_SESSION_ID, prepareOwnerSession, type OwnerBranch, type PageTheme } from "./owner-session";

/**
 * Sessão simulada de quem NÃO é dono na empresa A (F1-I3; contador acrescentado na F1-J1).
 *
 * Reaproveita a sessão do dono (`prepareOwnerSession`: barreira de rede, API simulada, sessão no
 * `localStorage`) e troca só o `/api/auth/me`: o papel da pessoa na empresa e o acesso efetivo do
 * perfil pronto correspondente — a mesma matriz que o servidor grava (`PRESET_PROFILES`).
 *
 * O Playwright atende a rota registrada por último primeiro: este `/me` vale; o resto da API cai
 * na simulação do dono.
 */
export type Persona = "dono" | "vendedor" | "contador" | "financeiro" | "comprador" | "operador_caixa" | "tecnico" | "estoquista"
  | "somente_leitura" | "financeiro_centro_custo";

const COMPANY_A = { id: "empresa-a", name: "Empresa A Teste" };

/** Papel na empresa e usuário de cada pessoa que não é dono (papel → perfil pelo `COMPANY_ROLE_PRESETS`). */
const NON_OWNER: Record<Exclude<Persona, "dono">, { preset: PresetProfileKey; companyRole: string; userId: string; name: string }> = {
  vendedor: { preset: "vendedor", companyRole: "sales", userId: "vendedor-a", name: "Vendedor A" },
  contador: { preset: "contador", companyRole: "accountant", userId: "contador-a", name: "Contador A" },
  // F1-FIX9: o Financeiro abre Relatórios (achado: a tela inteira virava "sem permissão").
  financeiro: { preset: "financeiro", companyRole: "financial", userId: "financeiro-a", name: "Financeiro A" },
  // F4-J1: o Comprador (perfil pronto de compras e notas recebidas) entra na verificação do fiscal; não há papel de empresa próprio para ele, então usa o operador.
  comprador: { preset: "comprador", companyRole: "operator", userId: "comprador-a", name: "Comprador A" },
  // F5-J1: os três perfis novos da F5 (caixa, técnico e estoquista). Também não têm papel de empresa próprio: usam o operador.
  operador_caixa: { preset: "operador_caixa", companyRole: "operator", userId: "caixa-a", name: "Operador de caixa A" },
  tecnico: { preset: "tecnico", companyRole: "operator", userId: "tecnico-a", name: "Técnico A" },
  estoquista: { preset: "estoquista", companyRole: "operator", userId: "estoquista-a", name: "Estoquista A" },
  // F6-J1: quem só lê e o Financeiro limitado a um centro de custo (o mesmo perfil pronto, com escopo): os dois abrem Relatórios.
  somente_leitura: { preset: "somente_leitura", companyRole: "viewer", userId: "leitura-a", name: "Leitura A" },
  financeiro_centro_custo: { preset: "financeiro", companyRole: "financial", userId: "financeiro-cc-a", name: "Financeiro CC A" },
};

/** Centro de custo do Financeiro com escopo (F6-J1). */
const COST_CENTER_ID = "aaaaaaaa-0000-4000-8000-0000000000f6";

/** Perfil pronto por trás da pessoa (o Financeiro com centro de custo é o perfil Financeiro com escopo). */
export function presetOf(persona: Exclude<Persona, "dono">): PresetProfileKey {
  return NON_OWNER[persona].preset;
}

function personaMeBody(persona: Exclude<Persona, "dono">, branch: OwnerBranch) {
  const who = NON_OWNER[persona];
  const preset = PRESET_PROFILES[who.preset];
  return {
    success: true,
    data: {
      sessionId: OWNER_SESSION_ID,
      effectiveRole: who.companyRole,
      user: { userId: who.userId, email: `${who.userId.replace("-", ".")}@teste.local`, name: who.name, status: "active" },
      tenant: { tenantId: "tenant-a" },
      companies: [{ id: COMPANY_A.id, companyId: COMPANY_A.id, tenantId: "tenant-a", name: COMPANY_A.name, businessBranch: branch, role: who.companyRole }],
      activeCompanyId: COMPANY_A.id,
      memberships: { tenantRole: "member", companyRole: who.companyRole, status: "active", roles: [who.companyRole] },
      // JUNCAO-W6 (F2B): todos estes papéis gravam na empresa, menos quem só lê (`COMPANY_ROLE_PERMISSIONS`); quem limita é o perfil de acesso.
      permissions: persona === "somente_leitura" ? ["company:read", "workspace:data:read"] : ["company:read", "workspace:data:read", "workspace:data:write"],
      access: {
        profileId: `preset-${who.preset}`,
        profileName: preset.name,
        isOwner: preset.isOwner,
        grants: preset.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
        scopes: { bankAccountIds: "all", costCenterIds: persona === "financeiro_centro_custo" ? [COST_CENTER_ID] : "all" },
      },
      onboardingRequired: false,
      nextRoute: null,
    },
  };
}

/** Prepara o contexto com a pessoa pedida. Devolve os hosts externos que alguma página tentou alcançar. */
export async function preparePersonaSession(
  context: BrowserContext,
  apiUrl: string,
  persona: Persona,
  branch: OwnerBranch,
  theme: PageTheme = "escuro",
): Promise<string[]> {
  const external = await prepareOwnerSession(context, apiUrl, branch, theme);
  if (persona !== "dono") {
    const meUrl = `${new URL(apiUrl).origin}/api/auth/me`;
    await context.route(meUrl, async (route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: {
          "access-control-allow-origin": request.headers().origin ?? "*",
          "access-control-allow-credentials": "true",
        },
        body: JSON.stringify(personaMeBody(persona, branch)),
      });
    });
  }
  return external;
}
