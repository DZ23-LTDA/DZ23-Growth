import { isLicenseGateExempt, isReadMethod, licenseGateCondition } from '../billing/licenses/license-gate.js';
import { PlanLicenseRequiredError } from '../billing/usage/plan-limit.service.js';
import { drizzlePrivacySubjectsStore } from '../privacy/subject-requests/index.js';
import { matchedRoutePath } from '../security/routes/matched-route.js';

import type { GenerationPauseStore } from '../billing/generation-gate/generation-gate.js';
import type { PrivacySubjectsStore } from '../privacy/subject-requests/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Só para o app de teste. Sem nada, vale a conferência de verdade (assinatura lida do banco a cada gravação). */
export type LicenseGateDependencies = {
  check?: (scope: { tenantId: string; companyId?: string | undefined }) => Promise<{ allowed: boolean }>;
  /** Pedidos do titular (LGPD). Padrão: Postgres. */
  subjects?: Pick<PrivacySubjectsStore<never>, 'listRequests'>;
  /** Pausas das rotinas que geram sozinhas (plugins/paused-generation.ts). Padrão: Postgres. */
  generationPauses?: GenerationPauseStore;
};

const lostAtOf = new WeakMap<FastifyRequest, string>();

/** Pedido aceito SEM assinatura em dia porque conclui algo anterior: quando a empresa perdeu o acesso. undefined = tem assinatura. */
export function licenseLostAtOf(request: FastifyRequest): string | undefined {
  return lostAtOf.get(request);
}

/**
 * Um ponto só, no servidor, para "tem assinatura em dia?". Vale para TODA rota que grava com sessão de
 * empresa; o que o navegador, o aplicativo instalado ou o corpo do pedido dizem não conta. Leitura e exportação continuam
 * (DEC-65). As exceções, com motivo, estão em billing/licenses/license-gate.ts.
 *
 * Roda logo depois da sessão (plugins/auth.ts) e antes de qualquer rota. Sem sessão de empresa não há o que conferir aqui: a
 * rota protegida responde 401, e as públicas, internas, da plataforma e por chave de API têm a conferência delas.
 * As poucas rotas em que o corpo decide (LICENSE_GATE_CONDITIONS) são conferidas assim que ele é lido, ainda antes da rota.
 * Banco de cobrança fora do ar: 503 e nada é gravado (falha fechada).
 */
export async function registerLicenseGatePlugin(app: FastifyInstance, dependencies: LicenseGateDependencies = {}): Promise<void> {
  const check = dependencies.check ?? ((scope) => app.billing.licenses.evaluateWriteAccess(scope));
  const subjects = dependencies.subjects ?? drizzlePrivacySubjectsStore(app.database);
  const correctionRequested = async (scope: { tenantId: string; companyId: string }, partyId: string) => {
    for (const status of ['aberto', 'em_andamento'] as const) {
      const { total } = await subjects.listRequests(scope, { type: 'correcao', partyId, status, page: 1, pageSize: 1 }, new Date());
      if (total > 0) return true;
    }
    return false;
  };
  const awaitingBody = new WeakSet<FastifyRequest>();
  app.addHook('onRequest', async (request) => {
    const membership = request.membershipContext;
    if (isReadMethod(request.method) || !membership) return;
    const path = matchedRoutePath(request);
    if (!path || isLicenseGateExempt(request.method, path)) return; // sem rota: 404
    if (membership.tenantRole === 'platform_owner') return; // equipe do DZ23, como em feature-flag.service.ts
    const license = await check({ tenantId: membership.tenantId, companyId: membership.companyId });
    if (license.allowed) return;
    if (!licenseGateCondition(request.method, path)) throw new PlanLicenseRequiredError();
    awaitingBody.add(request);
  });
  app.addHook('preValidation', async (request) => {
    if (!awaitingBody.has(request)) return;
    const membership = request.membershipContext;
    const condition = licenseGateCondition(request.method, matchedRoutePath(request) ?? '');
    const body = request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {};
    const lostAt = membership?.companyId
      ? await app.billing.licenses.accessLostAt({ tenantId: membership.tenantId, companyId: membership.companyId })
      : undefined;
    if (!condition?.accepts(body, lostAt)) throw new PlanLicenseRequiredError();
    if (condition.correctionRequest) {
      const partyId = (request.params as { id?: unknown } | undefined)?.id;
      if (!membership?.companyId || typeof partyId !== 'string'
        || !await correctionRequested({ tenantId: membership.tenantId, companyId: membership.companyId }, partyId)) throw new PlanLicenseRequiredError();
    }
    if (lostAt) lostAtOf.set(request, lostAt);
  });
}
