import type { FastifyRequest } from 'fastify';

/**
 * F2-FIX7: quem pode ver o HISTÓRICO de um registro que não é de `workspace_records`
 * (`GET /api/audit/records/:resource/:recordId`). Cada domínio novo (pessoas, catálogo…) registra a
 * sua regra aqui, ao subir as suas rotas, com o MESMO critério do próprio detalhe; recurso sem regra
 * registrada segue para a regra dos cadastros de `workspace_records` (desconhecido: 400/404).
 *
 * A regra devolve a empresa da sessão, o nome do recurso como a trilha o grava e o id normalizado,
 * ou lança 401/403/404 (registro que não existe mais: só quem vê o recurso inteiro; o resto, 404).
 */
export type RecordHistoryTarget = { tenantId: string; companyId: string; resource: string; id: string };

export type RecordHistoryAuthorizer = (request: FastifyRequest, recordId: string) => Promise<RecordHistoryTarget>;

export class RecordHistoryAccessRegistry {
  private readonly byResource = new Map<string, RecordHistoryAuthorizer>();

  register(resource: string, authorize: RecordHistoryAuthorizer): void {
    if (this.byResource.has(resource)) throw new Error(`RECORD_HISTORY_ACCESS_DUPLICATE:${resource}`);
    this.byResource.set(resource, authorize);
  }

  get(resource: string): RecordHistoryAuthorizer | undefined {
    return this.byResource.get(resource);
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** F2-FIX7: regras do histórico por recurso fora de workspace_records (registradas por cada plugin). */
    recordHistoryAccess: RecordHistoryAccessRegistry;
  }
}

/** Liga a regra do recurso, se a trilha de auditoria está registrada neste app (senão não há a rota). */
export function registerRecordHistoryAccess(
  app: { hasDecorator(name: string): boolean; recordHistoryAccess?: RecordHistoryAccessRegistry },
  resource: string,
  authorize: RecordHistoryAuthorizer,
): void {
  if (!app.hasDecorator('recordHistoryAccess') || !app.recordHistoryAccess) return;
  app.recordHistoryAccess.register(resource, authorize);
}
