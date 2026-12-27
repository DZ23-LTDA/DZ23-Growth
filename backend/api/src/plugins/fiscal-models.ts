import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { MODEL_AVAILABILITIES, NO_BRANCH, describeFiscalModels, modelActions } from '../fiscal/catalog/index.js';
import { FISCAL_ISSUER_LABEL } from '../fiscal/providers/issuer-view.js';
import { DEFAULT_ROUTING_PROFILE, chooseFiscalProvider } from '../fiscal/providers/router.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { modelsForBranch } from '../../../shared/src/fiscal-document-models.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalBranchReader, FiscalModelAvailability } from '../fiscal/catalog/index.js';
import type { IssuerSetupReader } from '../fiscal/issuer-account/index.js';
import type { FiscalProviderId } from '../fiscal/providers/fiscal-provider.port.js';
import type { FiscalProviderSource, FiscalRoutingProfiles } from '../fiscal/providers/router.js';

/**
 * F4-M7 (DEC-69, REQ-F4-114 e REQ-F4-115): catálogo de modelos de documento fiscal da empresa.
 *
 *   GET /api/fiscal/v2/models     fiscal: ver     os 15 modelos do catálogo único (D1b) com o emissor lido do registro de
 *                                                 provedores, o lugar de cada um no ramo e no subtipo da empresa da sessão
 *                                                 (principal, mais, outros) e, nos 4 sem motor, engine `sem_motor`.
 *
 * Só leitura: não existe rota de emissão, de consulta ou de busca para NF3e, NFAg, BP-e e GTV-e, e este plugin não cria
 * nenhuma. Nenhum parâmetro do pedido escolhe a empresa nem o ramo: valem os da sessão.
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa ativa → RBAC `workspace:data:read` → perfil `fiscal: ver` (403 ACCESS_*) —
 * tudo no `preValidation` — → zod (400) → resposta.
 *
 * Inventário de acesso: fragmento `f4-modelos`. Junção: `app.ts` chama `registerFiscalModelRoutes(app, { providers, branch })`
 * depois de `registerAccessControl`, com `providers` = o registro de provedores da D5 (`runtime.registry`) e `branch` =
 * `postgresFiscalBranchReader(app.database)`. Sem `branch`, a empresa aparece como "sem ramo definido"; sem `providers`, o
 * emissor aparece desligado (nada quebra, nada é prometido).
 */
export type FiscalModelsPluginDependencies = {
  /** Registro de provedores da D5 (só `get` e, para marcar simulação, `isSimulator`). */
  providers?: Pick<FiscalProviderSource, 'get'> & Partial<Pick<FiscalProviderSource, 'isSimulator'>>;
  /** Leitor do ramo da empresa (company_settings). */
  branch?: FiscalBranchReader;
  /**
   * F4-SRV-TELAS (C4): perfil fiscal do estabelecimento (ponte da Focus por modelo, F4-FOCUS-PONTE). Padrão: o do
   * `app.fiscalProviders` (D5). Sem ele, todo modelo é do `open_notas_br`.
   */
  profiles?: FiscalRoutingProfiles;
  /** F7-ON-AUTO: situação do emissor próprio nesta empresa. Sem leitor (ou com falha de leitura), `setup: null`: a tela diz que não deu para conferir. */
  issuerSetup?: IssuerSetupReader | undefined;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const listQuery = z.object({ establishmentId: UUID.optional() }).strict();

const PROVIDER_OFF = 'O emissor escolhido para este modelo está desligado neste servidor. Nada é enviado; peça ao administrador para ligar o emissor.';

const SIMULATION_NOTICE = 'O emissor está em simulação: nenhuma nota tem valor fiscal.';

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const schemas = {
  list: {
    tags: ['Fiscal'],
    security: [{ bearerAuth: [] }],
    summary: 'Modelos de documento fiscal da empresa (ramo, subtipo e emissor)',
    description: 'Query opcional establishmentId: as capacidades vêm do emissor que atende cada modelo NAQUELE estabelecimento (ponte da Focus por '
      + 'modelo); sem ele, do open_notas_br. Cada modelo com motor traz issuer { id, label, simulated } e actions { cancel, correctionLetter, voidNumbers, '
      + 'pdf, eventXml, returnNote, complementary, deliveryProof, cancelDeliveryProof, close, includeDriver, includeDfe } (sem motor: null; devolução e '
      + 'complementar pela capacidade da NF-e no emissor; comprovante de entrega e o cancelamento dele no CT-e; encerrar, incluir condutor e incluir '
      + 'DF-e no MDF-e — cada um só quando o emissor oferece). '
      + 'provider.setup { status: pronto | preparando | demorando | falhou | atencao | desligado, attention: propria | dz23 | null, production { status: liberada | falta | aguardando_liberacao | nao_conferida, checkedAt, released, '
      + 'missing } } diz se o emissor da empresa está pronto e se a emissão valendo já foi liberada (nao_conferida: a última resposta do emissor passou de 24 h ou não existe, e checkedAt diz quando foi; null: não deu para conferir agora). '
      + 'Devolve os 15 modelos do catálogo. Os com motor trazem as capacidades do emissor e o lugar no ramo (principal, mais, outros); '
      + `a disponibilidade é uma de ${MODEL_AVAILABILITIES.join(', ')}. NF3e, NFAg, BP-e e GTV-e vêm com engine sem_motor, `
      + 'ainda_nao_disponivel e nunca emitíveis. A empresa e o ramo são os da sessão. Exige notas fiscais: ver.',
    response: {
      200: { description: 'Modelos', type: 'object', additionalProperties: true },
      400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Parâmetro de consulta desconhecido'),
      401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
      403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
    },
  },
} as const;

function sessionScope(request: FastifyRequest) {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return scope;
}

/** Barreiras antes do pedido: sessão → empresa → RBAC → perfil. */
const accessFirst = async (request: FastifyRequest) => {
  sessionScope(request);
  await requireAccess(request, { resource: 'fiscal', action: 'view' });
};

export async function registerFiscalModelRoutes(app: FastifyInstance, dependencies: FiscalModelsPluginDependencies = {}): Promise<void> {
  app.get('/api/fiscal/v2/models', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst }, async (request) => {
    const scope = sessionScope(request);
    const query = listQuery.parse(request.query ?? {});

    const company = dependencies.branch ? await dependencies.branch.current({ tenantId: scope.tenantId, companyId: scope.companyId }) : NO_BRANCH;
    const client = dependencies.providers?.get('open_notas_br') ?? null;
    const simulated = client !== null && dependencies.providers?.isSimulator?.('open_notas_br') === true;
    const mode = client === null ? 'desligado' : simulated ? 'simulador' : 'real';
    const { primary, more } = modelsForBranch(company.branch, company.subtype);
    const describe = (providerId: FiscalProviderId) => {
      const issuer = dependencies.providers?.get(providerId) ?? null;
      return describeFiscalModels({ branch: company.branch, subtype: company.subtype, capabilities: issuer ? issuer.capabilities() : null });
    };
    // F4-SRV-TELAS (C4): o emissor de cada modelo no estabelecimento (perfil vigente), nunca adivinhado no navegador.
    const profiles = dependencies.profiles ?? (app.hasDecorator('fiscalProviders') ? app.fiscalProviders.profiles : undefined);
    const profile = query.establishmentId && profiles
      ? ((await profiles.current({ tenantId: scope.tenantId, companyId: scope.companyId }, query.establishmentId.toLowerCase())) ?? DEFAULT_ROUTING_PROFILE)
      : DEFAULT_ROUTING_PROFILE;
    const byProvider = new Map<FiscalProviderId, FiscalModelAvailability[]>();
    const viewOf = (providerId: FiscalProviderId) => {
      if (!byProvider.has(providerId)) byProvider.set(providerId, describe(providerId));
      return byProvider.get(providerId)!;
    };
    // F4-E4: a devolução e a complementar saem em NF-e: valem as capacidades da NF-e no emissor que atende NF-e aqui.
    const nfeProvider = chooseFiscalProvider(profile, 'nfe');
    const nfeCapabilities = dependencies.providers?.get(nfeProvider) == null ? null
      : viewOf(nfeProvider).find((entry) => entry.model === 'nfe')?.capabilities ?? null;
    const items = viewOf('open_notas_br').map((item) => {
      if (item.engine === 'sem_motor') return { ...item, issuer: null, actions: null };
      const providerId = chooseFiscalProvider(profile, item.model as Parameters<typeof chooseFiscalProvider>[1]);
      const chosen = viewOf(providerId).find((entry) => entry.model === item.model) ?? item;
      const off = dependencies.providers?.get(providerId) == null;
      const view = off && providerId !== 'open_notas_br'
        ? { ...chosen, availability: 'emissor_desligado' as const, emittable: false, capabilities: null, message: PROVIDER_OFF }
        : chosen;
      return {
        ...view,
        issuer: { id: providerId, label: FISCAL_ISSUER_LABEL[providerId], simulated: dependencies.providers?.isSimulator?.(providerId) === true },
        actions: modelActions(view.capabilities, item.model, nfeCapabilities),
      };
    });

    const setup = await dependencies.issuerSetup?.({ tenantId: scope.tenantId, companyId: scope.companyId }).catch((error: unknown) => {
      request.log.warn({ event: 'fiscal_issuer_setup_unread', code: (error as { code?: string }).code }, 'situação do emissor não lida');
      return null;
    }) ?? null;

    return successResponse({
      branch: company.branch,
      subtype: company.subtype,
      primary,
      more,
      items,
      provider: { id: 'open_notas_br', mode, simulated, setup },
      notice: simulated ? SIMULATION_NOTICE : null,
    }, request.id);
  });
}
