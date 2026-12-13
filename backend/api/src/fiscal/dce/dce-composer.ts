/**
 * F4-M4: compositor da DC-e para a emissão da D4 (porta `FiscalDocumentComposer`). Sem cálculo de imposto — a DC-e é
 * declaração, não nota: o snapshot do cálculo (C1) sai SEM regra e SEM linha de tributo, só para ligar a nota ao
 * momento e à prévia (ONB-015 pede `calculo.id`). Confere a declaração com as regras da fonte (422), confere o papel
 * credenciado pelo provedor (409 `FISCAL_CAPABILITY_UNAVAILABLE`, nada enviado) e monta o corpo do `open_notas_br`.
 *
 * O ambiente (simulação, homologação ou produção) vem do roteador de provedores: ele decide o literal do nome do
 * destinatário na homologação (E04-20). Compositor dos outros modelos: `withDceComposer` entrega cada modelo ao seu.
 */

import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, buildTaxCalculationSnapshot } from '../tax-engine/calculation.repository.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { EMITTER_UNAVAILABLE } from '../providers/capability-error-code.js';
import { assertDceRoleCredentialed, dceRolesFromCapabilitiesItem } from './dce-capabilities.js';
import { buildDceDocument, dceTotalCents } from './dce-document.builder.js';
import { dcePreviewHash } from './dce-resolver.js';
import { assertDceDeclaration } from './dce-rules.js';

import type { EmitterUnavailable } from '../providers/capability-error-code.js';
import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';
import type { FiscalDocumentComposer, FiscalDocumentComposition, FiscalProviderResolver, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type { DceRoleCapabilities } from './dce-capabilities.js';
import type { DceResolved } from './dce.types.js';

export interface DceEnvironmentSource {
  environmentFor(scope: FiscalScope, input: { establishmentId: string; cityIbge: string | null }): Promise<FiscalEnvironment>;
}

/** O ambiente é o do provedor que a D5 escolher para emitir DC-e neste estabelecimento. */
export function environmentFromResolver(resolver: Pick<FiscalProviderResolver, 'forIssue'>): DceEnvironmentSource {
  return {
    async environmentFor(scope, input) {
      return (await resolver.forIssue(scope, { type: 'dce', establishmentId: input.establishmentId, cityIbge: input.cityIbge })).environment;
    },
  };
}

/**
 * FIX-O15: os papéis que o `preflight` já leu do emissor (`null` = não informou → pendente), sem perguntar de novo.
 * FIX-O16: `EMITTER_UNAVAILABLE` (não foi possível perguntar) passa adiante como está.
 */
function rolesAlreadyRead(roles: readonly string[] | null | EmitterUnavailable): DceRoleCapabilities {
  return { rolesFor: async () => (roles === null || roles === EMITTER_UNAVAILABLE ? roles : dceRolesFromCapabilitiesItem({ papeis: [...roles] })) };
}

export interface DceComposerOptions {
  capabilities: DceRoleCapabilities;
  environment: DceEnvironmentSource;
}

export function createDceFiscalDocumentComposer(options: DceComposerOptions): FiscalDocumentComposer {
  return {
    // FIX-O15 (item 5 da auditoria): os papéis credenciados (`/v2/capacidades`, HTTP) são lidos antes da transação da emissão.
    async preflight(scope, input) {
      if (input.type !== 'dce') return {};
      return { dceRoles: await options.capabilities.rolesFor(scope, input.establishmentId) };
    },
    async compose(_tx, input): Promise<FiscalDocumentComposition> {
      if (input.type !== 'dce') throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'O compositor da DC-e só compõe DC-e (modelo 99).');
      if (input.origin.kind !== 'declaracao_conteudo') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: input.origin.kind });
      if (input.purpose !== 'normal') {
        throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'A DC-e só tem finalidade normal: não há devolução, complementar nem ajuste de DC-e.');
      }
      const resolved = (input.origin.payload as { dce?: DceResolved }).dce;
      if (!resolved) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'A declaração de conteúdo não trouxe os dados para a DC-e. Abra a declaração e tente de novo.');
      if (resolved.issuer.establishmentId.toLowerCase() !== input.establishmentId.toLowerCase()) {
        throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND', 'A declaração é de outro estabelecimento. Emita pelo estabelecimento da declaração.');
      }
      assertDceDeclaration(resolved);
      const roles = input.preflight?.dceRoles;
      const capabilities = roles === undefined ? options.capabilities : rolesAlreadyRead(roles);
      await assertDceRoleCredentialed(capabilities, input.scope, input.establishmentId, resolved.emitterRole);

      const previewHash = dcePreviewHash(resolved);
      const environment = await options.environment.environmentFor(input.scope, {
        establishmentId: input.establishmentId, cityIbge: resolved.issuer.address?.cityIbge || null,
      });
      const totalCents = dceTotalCents(resolved.items);
      const calculation: TaxCalculationSnapshotInput = {
        tenantId: input.scope.tenantId,
        companyId: input.scope.companyId,
        establishmentId: input.establishmentId,
        input: { model: 'dce', declarationId: resolved.declarationId, previewHash, role: resolved.emitterRole, taxes: 'sem-grupo-de-tributo' },
        factDate: input.origin.factDate,
        knownAt: input.knownAt,
        engineVersion: FISCAL_ENGINE_VERSION,
        roundingRule: FISCAL_ROUNDING_RULE,
        rules: [],
        result: {
          items: resolved.items.map((_item, index) => ({ itemId: String(index + 1), taxes: [] })),
          totals: {},
          warnings: [],
          previewHash,
          model: 'dce',
        },
        totalCents: 0,
        createdBy: input.actorId,
      };
      const calculationId = buildTaxCalculationSnapshot(calculation).id;
      return {
        previewHash,
        calculation,
        totals: { documentCents: totalCents, withheldCents: 0, expectedNetCents: totalCents },
        document: buildDceDocument({ ...resolved, calculationId, issuedAt: input.knownAt.toISOString(), environment }),
        cityIbge: resolved.issuer.address?.cityIbge || null,
      };
    },
  };
}

/** DC-e vai ao compositor da DC-e; todo outro modelo, ao compositor deles (C5 e as tarefas M*). */
export function withDceComposer(base: FiscalDocumentComposer, dce: FiscalDocumentComposer): FiscalDocumentComposer {
  return {
    compose: (tx, input) => (input.type === 'dce' ? dce.compose(tx, input) : base.compose(tx, input)),
    async preflight(scope, input) {
      const target = input.type === 'dce' ? dce : base;
      return target.preflight ? target.preflight(scope, input) : {};
    },
  };
}
