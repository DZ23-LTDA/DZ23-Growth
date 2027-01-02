import type { FastifyInstance } from 'fastify';

type CompanyScope = { tenantId: string; companyId: string };
export type CompanyModuleGate = (scope: CompanyScope, moduleId: string) => Promise<boolean>;

/** Módulo desligado, fora da licença ou do plano (4xx) → `false`: o relatório, o conjunto ou o bloco some. Falha do banco (5xx) sobe. */
export async function moduleAllowed(check: Promise<void>): Promise<boolean> {
  try {
    await check;
    return true;
  } catch (error) {
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) return false;
    throw error;
  }
}

/**
 * O módulo está ligado na empresa (e no plano)? Os módulos perguntados com o MESMO objeto de escopo são conferidos sobre uma leitura só dos
 * registros e do plano. O escopo nasce em cada pedido (`reportSessionOf`, `buildReportScope`), e a leitura some com ele: o pedido seguinte
 * lê de novo.
 */
export function companyModuleGate(app: FastifyInstance): CompanyModuleGate {
  const options = { requireExternalReadiness: false };
  const checks = new WeakMap<CompanyScope, (moduleId: string) => Promise<void>>();
  return (scope, moduleId) => {
    let check = checks.get(scope);
    if (!check) {
      const access = app.workspaceModuleAccess;
      check = access.forRequest?.(scope, options) ?? ((id) => access.assertEnabled(scope, id, options));
      checks.set(scope, check);
    }
    return moduleAllowed(check(moduleId));
  };
}
