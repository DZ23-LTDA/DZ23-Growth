import { describe, expect, it } from "vitest";

import { isPlatformBypassRole } from "@/features/billing/licenseFeatures";
import { AppRoleSchema } from "@/lib/contracts";
import { roleLabel } from "@/lib/role-label";
import { normalizeAuthSession } from "@/services/auth/auth-mappers";
import { INVITABLE_TEAM_ROLES, toBackendMembershipRole } from "@/services/team.service";
import {
  APP_ROLES,
  APP_ROLE_LABELS,
  PLATFORM_ROLE,
  TENANT_SELECTABLE_ROLES,
  isPlatformRole,
  normalizeAppRole,
} from "@/types/auth";

/**
 * ADM-SEP (pedido da dona em 08/12/2026): "Dono da Plataforma DZ23" e "Super Admin DZ23" faziam a
 * mesma coisa e apareciam lado a lado. Fica um papel só, o que o servidor e o banco já usam
 * (`platform_owner`); `super_admin` vira apelido legado aceito na leitura e nunca oferecido.
 */
describe("ADM-SEP: um único papel de plataforma", () => {
  it("o papel canônico é platform_owner, com o nome que a dona usa", () => {
    expect(PLATFORM_ROLE).toBe("platform_owner");
    expect(APP_ROLE_LABELS.platform_owner).toBe("Dono da Plataforma DZ23");
    expect(APP_ROLES.filter(isPlatformRole)).toEqual(["platform_owner"]);
  });

  it("super_admin não existe mais como papel do app nem tem rótulo próprio", () => {
    expect(APP_ROLES as readonly string[]).not.toContain("super_admin");
    expect(Object.keys(APP_ROLE_LABELS)).not.toContain("super_admin");
    expect(Object.values(APP_ROLE_LABELS)).not.toContain("Super Admin DZ23");
  });

  it("o apelido legado super_admin é lido como platform_owner", () => {
    expect(normalizeAppRole("super_admin")).toBe("platform_owner");
    expect(normalizeAppRole("platform_owner")).toBe("platform_owner");
    expect(normalizeAppRole("tenant_owner")).toBe("admin");
    expect(normalizeAppRole("qualquer_coisa")).toBe("employee");
    expect(normalizeAppRole(undefined)).toBe("employee");
    expect(isPlatformRole("super_admin")).toBe(true);
    expect(isPlatformRole("admin")).toBe(false);
  });

  it("o contrato do /me aceita o apelido e devolve o canônico; papel desconhecido continua recusado", () => {
    expect(AppRoleSchema.parse("super_admin")).toBe("platform_owner");
    expect(AppRoleSchema.parse("platform_owner")).toBe("platform_owner");
    expect(AppRoleSchema.safeParse("dono_supremo").success).toBe(false);
  });

  it("nenhum seletor de papel do app comum oferece papel de plataforma", () => {
    expect(TENANT_SELECTABLE_ROLES.length).toBeGreaterThan(0);
    expect(TENANT_SELECTABLE_ROLES.some((role) => isPlatformRole(role))).toBe(false);
    expect(TENANT_SELECTABLE_ROLES as readonly string[]).not.toContain("super_admin");
    expect(TENANT_SELECTABLE_ROLES as readonly string[]).not.toContain("platform_owner");
  });

  it("convite e troca de papel da equipe nunca mandam papel de plataforma ao servidor", () => {
    const sent = INVITABLE_TEAM_ROLES.map((role) => toBackendMembershipRole(role));
    expect(sent.every(Boolean)).toBe(true);
    for (const role of sent) {
      expect(["platform_owner", "system", "tenant_owner", "company_owner", "super_admin"]).not.toContain(role);
    }
  });

  it("o rótulo do papel é o mesmo para o canônico e para o apelido", () => {
    expect(roleLabel("platform_owner")).toBe("Dono da Plataforma DZ23");
    expect(roleLabel("super_admin")).toBe("Dono da Plataforma DZ23");
  });

  it("a sessão do servidor com platform_owner fica platform_owner no navegador (não vira super_admin)", () => {
    const session = normalizeAuthSession({
      accessToken: "token",
      effectiveRole: "platform_owner",
      user: { id: "u1", email: "dona@dz23.com.br" },
    });
    expect(session.user.role).toBe("platform_owner");
    expect(session.effectiveRole).toBe("platform_owner");
    expect(session.user.isPlatformAdmin).toBe(true);
  });

  it("uma sessão antiga com super_admin é lida como platform_owner", () => {
    const session = normalizeAuthSession({
      accessToken: "token",
      effectiveRole: "super_admin",
      user: { id: "u1", email: "dona@dz23.com.br" },
    });
    expect(session.user.role).toBe("platform_owner");
    expect(session.effectiveRole).toBe("platform_owner");
  });

  it("a licença continua liberada para o canônico e para o apelido legado", () => {
    expect(isPlatformBypassRole("platform_owner")).toBe(true);
    expect(isPlatformBypassRole("super_admin")).toBe(true);
    expect(isPlatformBypassRole("admin")).toBe(false);
  });
});
