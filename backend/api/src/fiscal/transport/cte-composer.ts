/**
 * F4-M1: compositor do CT-e, CT-e OS e CT-e Simplificado (porta `FiscalDocumentComposer` da D4).
 *
 *  1. confere que a origem é uma prestação e que o modelo pedido é o da prestação (carga → CT-e; carga simplificada →
 *     CT-e Simplificado; pessoas e valores → CT-e OS) e do mesmo estabelecimento;
 *  2. pede o imposto à porta do cálculo do transporte (`TransportTaxPort`, M2). Sem a M2: 409 FISCAL_ENGINE_NOT_READY
 *     "Cálculo do transporte ainda não disponível" — nunca imposto inventado, nada enviado;
 *  3. confere a credencial do modal no emissor (RNTRC configurado; TAF/registro do CT-e OS de passageiros);
 *  4. monta o documento (`buildCteDocument`) com o id do cálculo = id do snapshot que a D4 grava
 *     (`taxCalculationId`, C1) e o `dhEmi` no fuso do estabelecimento.
 *
 * `routeComposerByModel` junta o compositor do transporte com o das outras notas (C5): CT-e vai para cá; o resto, para lá.
 */
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { taxCalculationId, taxInputSha256 } from '../tax-engine/calculation.repository.js';
import { dhEmiFor } from '../dh-emi.js';
import { buildCteDocument } from './cte-document.builder.js';
import { rntrcGateFor, rntrcSatisfied } from './carrier-settings.js';
import { TRANSPORT_MODEL_BY_KIND, TransportServiceError, isTransportDocumentType } from './transport-service.types.js';

import type { FiscalDocumentComposer, FiscalDocumentComposition, FiscalOriginSnapshot, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEmitterChoice } from '../providers/router.js';
import type { CteOriginPayload, CteTaxCalculation } from './cte-document.builder.js';
import type { TransportDocumentType } from './transport-service.types.js';

export interface TransportTaxRequest {
  scope: FiscalScope;
  actorId: string;
  origin: FiscalOriginSnapshot;
  payload: CteOriginPayload;
  type: TransportDocumentType;
  establishmentId: string;
  /** Instante de conhecimento (relógio injetado da D4). */
  knownAt: Date;
}

/** O que a M2 devolve; `calculationId`/`dhEmi` o compositor preenche. */
export type TransportTaxResult = Omit<CteTaxCalculation, 'calculationId' | 'dhEmi'>;

/** Porta do cálculo do transporte (M2: ICMS da prestação e IBS/CBS do CT-e, só com fonte). */
export interface TransportTaxPort {
  calculate(tx: unknown, request: TransportTaxRequest): Promise<TransportTaxResult>;
}

export const TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE = 'Cálculo do transporte ainda não disponível: o ICMS da prestação e o IBS/CBS do CT-e chegam com a '
  + 'tarefa do cálculo do transporte (M2). Nada foi enviado.';

/** Padrão honesto enquanto a M2 não liga a porta. */
export const transportTaxNotAvailable: TransportTaxPort = {
  async calculate(_tx, request) {
    throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY', TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE, { type: request.type, missing: 'calculo_transporte_m2' });
  },
};

export interface CteComposerOptions {
  taxes?: TransportTaxPort;
  /**
   * FIX-O10 (5) + FIX-O11: o emissor do modelo no estabelecimento (a MESMA escolha do roteador). Decide o portão do RNTRC:
   * pelo open_notas_br, o cadastro do DZ23 (vai no pedido) ou o cofre que ele declarar; pela Focus, o cadastro do DZ23 ou o RNTRC da
   * conexão da Focus (o cofre do open_notas_br não conta). Sem ele, vale o emissor padrão (open_notas_br) — falha fechada.
   */
  emitter?: FiscalEmitterChoice;
}

export function createCteDocumentComposer(options: CteComposerOptions = {}): FiscalDocumentComposer {
  const taxes = options.taxes ?? transportTaxNotAvailable;
  return {
    // FIX-O15: o cofre do open_notas_br (HTTP) é lido antes da transação da emissão; só o CT-e e o Simplificado têm o portão.
    async preflight(scope, input) {
      const reader = options.emitter?.openNotasRntrcConfigured;
      if (!reader || (input.type !== 'cte' && input.type !== 'cte_simplificado')) return {};
      // FIX-O16: sim, não ou "indisponível" (a recusa diz "não foi possível confirmar agora").
      return { openNotasRntrcConfigured: await reader(scope, input.establishmentId, input.type) };
    },
    async compose(tx, input): Promise<FiscalDocumentComposition> {
      if (!isTransportDocumentType(input.type)) throw new TransportServiceError('FISCAL_TRANSPORT_MODEL_MISMATCH', undefined, { type: input.type });
      if (input.origin.kind !== 'prestacao_transporte') {
        throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', 'CT-e, CT-e OS e CT-e Simplificado saem de uma prestação de transporte. Registre a prestação e emita a partir dela.',
          { originKind: input.origin.kind });
      }
      const payload = input.origin.payload as unknown as CteOriginPayload;
      const expected = TRANSPORT_MODEL_BY_KIND[payload.service.kind];
      if (expected !== input.type) throw new TransportServiceError('FISCAL_TRANSPORT_MODEL_MISMATCH', undefined, { expected, requested: input.type });
      if (payload.service.establishmentId !== input.establishmentId.toLowerCase()) {
        throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND', 'A prestação é de outro estabelecimento. Emita pelo estabelecimento da prestação.');
      }

      const result = await taxes.calculate(tx, {
        scope: input.scope, actorId: input.actorId, origin: input.origin, payload, type: input.type, establishmentId: input.establishmentId, knownAt: input.knownAt,
      });
      if (result.calculation.knownAt.getTime() !== input.knownAt.getTime()) {
        throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY', 'O cálculo do transporte veio com outro instante de conhecimento. Nada foi enviado.');
      }

      if (input.type === 'cte' || input.type === 'cte_simplificado') {
        const gate = await rntrcGateFor(payload.carrier, options.emitter, input.scope, input.establishmentId, input.type, input.preflight);
        if (!rntrcSatisfied(gate.carrier, gate.provider)) {
          throw new TransportServiceError(gate.emitterUnavailable ? 'FISCAL_TRANSPORT_EMITTER_UNAVAILABLE' : 'FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
        }
      }
      if (input.type === 'cteos' && payload.service.osService !== 'transporte_valores' && !payload.carrier.osRegistrationConfigured) {
        throw new TransportServiceError('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED', 'O registro do transporte de passageiros (TAF ou registro estadual) ainda não foi '
          + 'configurado no emissor para este estabelecimento. Configure em Configurações fiscais; nada foi enviado.');
      }

      const calculationId = taxCalculationId(input.scope.companyId, taxInputSha256(result.calculation.input), input.knownAt);
      const document = buildCteDocument(input.origin, { ...result, calculationId, dhEmi: dhEmiFor(input.knownAt, payload.emitter.timeZone) });
      return {
        previewHash: result.previewHash,
        calculation: result.calculation,
        totals: { ...result.totals },
        document,
        cityIbge: payload.emitter.cityIbge,
      };
    },
  };
}

/** CT-e, CT-e OS e CT-e Simplificado → compositor do transporte; os outros modelos → `others` (C5). */
export function routeComposerByModel(transport: FiscalDocumentComposer, others: FiscalDocumentComposer): FiscalDocumentComposer {
  return {
    compose(tx, input) {
      return isTransportDocumentType(input.type) ? transport.compose(tx, input) : others.compose(tx, input);
    },
    async preflight(scope, input) {
      const target = isTransportDocumentType(input.type) ? transport : others;
      return target.preflight ? target.preflight(scope, input) : {};
    },
  };
}
