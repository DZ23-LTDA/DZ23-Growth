/**
 * F4-M3: compositor do MDF-e para a emissão da D4 (porta `FiscalDocumentComposer`). SEM cálculo de imposto — o MDF-e não
 * tem grupo de tributo: o snapshot do cálculo (C1) sai SEM regra e SEM linha, só para ligar a nota ao momento e à prévia
 * (ONB-015 pede `calculo.id`), como a DC-e (M4). Totais do documento em zero (o MDF-e não tem valor de operação; o valor
 * da carga vai em `tot/vCarga`) e sem `AccountingEvent` (H3).
 *
 * Confere: modelo `mdfe` só de origem `manifesto`, finalidade normal, mesmo estabelecimento, as regras de composição
 * (`assertMdfeComposable`: RNTRC do prestador, condutor, IE e endereço do emitente, municípios da tabela oficial,
 * F18/F19) e monta o corpo (`buildMdfeDocument`) com o `dhEmi` no fuso do estabelecimento.
 * `withMdfeComposer` entrega o MDF-e a este compositor e os outros modelos ao compositor deles (junção da rota).
 */
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, buildTaxCalculationSnapshot } from '../tax-engine/calculation.repository.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { dhEmiFor } from '../dh-emi.js';
import { assertMdfeComposable, buildMdfeDocument, mdfePreviewHash, mdfePreviewSummary } from './mdfe-document.builder.js';
import { ManifestError } from './manifest.types.js';
import { readManifestOrigin } from './mdfe-origin-reader.js';
import { rntrcGateFor } from '../transport/carrier-settings.js';

import type { FiscalEmitterChoice } from '../providers/router.js';
import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';
import type { FiscalComposePreflight, FiscalDocumentComposer, FiscalDocumentComposition } from '../issuance/fiscal-document.types.js';
import type { ManifestBackend } from './manifest.repository.js';
import type { MdfeOriginPayload } from './mdfe-origin-reader.js';

export interface MdfeComposerOptions {
  /** FIX-O10 (5): o emissor do MDF-e no estabelecimento (portão do RNTRC). Sem ele, vale o padrão (open_notas_br). */
  emitter?: FiscalEmitterChoice;
}

/**
 * FIX-O10 (5) + FIX-O11: o RNTRC do prestador conferido pelo emissor do MDF-e (cofre do open_notas_br; pela Focus, cadastro do
 * DZ23 ou RNTRC da conexão da Focus). O que o portão leu da conexão (sim/não) só vale para a conferência: o corpo e o
 * `previewHash` saem do manifesto como lido.
 */
async function assertComposableFor(
  payload: MdfeOriginPayload, scope: { tenantId: string; companyId: string }, emitter: FiscalEmitterChoice | undefined, preflight?: FiscalComposePreflight,
): Promise<void> {
  if (payload.manifest.emitterType !== 'prestador_servico') {
    assertMdfeComposable(payload);
    return;
  }
  const gate = await rntrcGateFor(payload.carrier, emitter, scope, payload.manifest.establishmentId, 'mdfe', preflight);
  try {
    assertMdfeComposable({ ...payload, carrier: gate.carrier }, gate.provider);
  } catch (error) {
    // FIX-O16: mesma ordem das conferências; só a recusa do RNTRC muda quando o emissor não pôde ser perguntado.
    if (gate.emitterUnavailable && (error as { code?: unknown }).code === 'MDFE_RNTRC_NOT_CONFIGURED') throw new ManifestError('MDFE_EMITTER_UNAVAILABLE');
    throw error;
  }
}

export function createMdfeDocumentComposer(options: MdfeComposerOptions = {}): FiscalDocumentComposer {
  return {
    // FIX-O15: o cofre do open_notas_br (HTTP) é lido antes da transação da emissão (o tipo do manifesto só se sabe dentro dela).
    async preflight(scope, input) {
      const reader = options.emitter?.openNotasRntrcConfigured;
      if (!reader || input.type !== 'mdfe') return {};
      // FIX-O16: sim, não ou "indisponível" (a recusa diz "não foi possível confirmar agora").
      return { openNotasRntrcConfigured: await reader(scope, input.establishmentId, 'mdfe') };
    },
    async compose(_tx, input): Promise<FiscalDocumentComposition> {
      if (input.type !== 'mdfe') throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'O compositor do MDF-e só compõe MDF-e (modelo 58).');
      if (input.origin.kind !== 'manifesto') {
        throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', 'O MDF-e sai de um manifesto. Registre o manifesto (veículo, condutores e documentos) e emita a partir dele.',
          { originKind: input.origin.kind });
      }
      if (input.purpose !== 'normal') throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'O MDF-e só tem finalidade normal.');
      const payload = input.origin.payload as unknown as MdfeOriginPayload;
      if (!payload?.manifest) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'O manifesto não trouxe os dados para o MDF-e. Abra o manifesto e tente de novo.');
      if (payload.manifest.establishmentId !== input.establishmentId.toLowerCase()) {
        throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND', 'O manifesto é de outro estabelecimento. Emita pelo estabelecimento do manifesto.');
      }
      await assertComposableFor(payload, input.scope, options.emitter, input.preflight);

      const previewHash = mdfePreviewHash(payload);
      const calculation: TaxCalculationSnapshotInput = {
        tenantId: input.scope.tenantId,
        companyId: input.scope.companyId,
        establishmentId: input.establishmentId,
        // Sem dado pessoal: só ids, versão e o hash da prévia.
        input: { model: 'mdfe', manifestId: payload.manifest.id, rowVersion: payload.manifest.rowVersion, previewHash, taxes: 'sem-grupo-de-tributo' },
        factDate: input.origin.factDate,
        knownAt: input.knownAt,
        engineVersion: FISCAL_ENGINE_VERSION,
        roundingRule: FISCAL_ROUNDING_RULE,
        rules: [],
        result: { items: [], totals: {}, warnings: [], previewHash, model: 'mdfe' },
        totalCents: 0,
        createdBy: input.actorId,
      };
      const calculationId = buildTaxCalculationSnapshot(calculation).id;
      return {
        previewHash,
        calculation,
        totals: { documentCents: 0, withheldCents: 0, expectedNetCents: 0 },
        document: buildMdfeDocument(payload, { calculationId, dhEmi: dhEmiFor(input.knownAt, payload.emitter.timeZone) }),
        cityIbge: payload.emitter.cityIbge,
      };
    },
  };
}

/**
 * Prévia da emissão do MDF-e (`POST /api/fiscal/v2/manifests/:id/preview`): lê o manifesto como a D4 vai ler, confere
 * as regras de composição e devolve o `previewHash` que a emissão exige e um resumo SEM CPF inteiro. "Só os seus": o
 * manifesto de outra pessoa não existe para quem pede.
 */
export async function previewMdfeIssue<Tx>(
  backend: ManifestBackend<Tx>, ctx: { tenantId: string; companyId: string; actorId: string; ownOnly: boolean }, id: string, options: MdfeComposerOptions = {},
): Promise<{ type: 'mdfe'; origin: { kind: 'manifesto'; id: string }; establishmentId: string; factDate: string; previewHash: string; summary: Record<string, unknown> }> {
  const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
  const { row, payload } = await backend.transaction(scope, (tx) => readManifestOrigin(backend, tx, scope, id, ctx.ownOnly ? ctx.actorId : undefined));
  // FIX-O15 (item 5 da auditoria): as conferências (e a pergunta ao emissor pelo cofre do RNTRC) depois de fechar a transação.
  await assertComposableFor(payload, scope, options.emitter);
  return {
    type: 'mdfe', origin: { kind: 'manifesto', id: row.id }, establishmentId: row.establishmentId, factDate: payload.manifest.factDate, previewHash: mdfePreviewHash(payload), summary: mdfePreviewSummary(payload),
  };
}

/** MDF-e vai ao compositor do manifesto; todo outro modelo, ao compositor deles (C5, M1, M4...). */
export function withMdfeComposer(base: FiscalDocumentComposer, mdfe: FiscalDocumentComposer): FiscalDocumentComposer {
  return {
    compose: (tx, input) => (input.type === 'mdfe' ? mdfe.compose(tx, input) : base.compose(tx, input)),
    async preflight(scope, input) {
      const target = input.type === 'mdfe' ? mdfe : base;
      return target.preflight ? target.preflight(scope, input) : {};
    },
  };
}
