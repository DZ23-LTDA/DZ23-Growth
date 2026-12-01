import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * F1-C5 — varredura: um só controle de acesso no navegador (`useAccess`). Os quatro sistemas
 * antigos (usePermissions, core/permissions, rolesStore persistido, ROLE_PERMISSIONS de
 * types/auth) e os guardas PermissionGuard/ModuleGuard saíram e não podem voltar por import.
 */
const SRC = resolve(process.cwd(), "src");
const THIS_FILE = "features/access/no-legacy-access.test.ts";

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/u.test(name)) out.push(full);
  }
  return out;
}

const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["rolesStore", /stores\/rolesStore|useRolesStore/u],
  ["usePermissions", /hooks\/usePermissions|\busePermissions\b/u],
  ["core/permissions", /core\/permissions/u],
  ["PermissionGuard", /\bPermissionGuard\b/u],
  ["ModuleGuard", /\bModuleGuard\b/u],
  ["ROLE_PERMISSIONS", /\bROLE_PERMISSIONS\b/u],
  ["permissionsForRole", /\bpermissionsForRole\b/u],
  ["ponte legacy-permissions", /legacy-permissions|LEGACY_VIEW_PERMISSION/u],
];

describe("um só controle de acesso no navegador (F1-C5)", () => {
  const files = listSourceFiles(SRC).filter((file) => relative(SRC, file).replaceAll("\\", "/") !== THIS_FILE);

  it.each(FORBIDDEN)("nenhum arquivo em src usa %s", (_name, pattern) => {
    const offenders = files
      .filter((file) => pattern.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(offenders).toEqual([]);
  });

  it("os arquivos dos sistemas antigos não existem mais", () => {
    for (const path of [
      "hooks/usePermissions.ts",
      "core/permissions/index.ts",
      "stores/rolesStore.ts",
      "components/auth/PermissionGuard.tsx",
      "components/auth/ModuleGuard.tsx",
      "app/modules/legacy-permissions.ts",
    ]) {
      expect(existsSync(join(SRC, path)), path).toBe(false);
    }
  });

  it("types/auth não tem mais a matriz de permissões por papel", () => {
    const source = readFileSync(join(SRC, "types/auth.ts"), "utf8");
    expect(source).not.toMatch(/export type Permission\b/u);
    expect(source).not.toMatch(/ROLE_PERMISSIONS|VIEW_ALL/u);
  });
});
