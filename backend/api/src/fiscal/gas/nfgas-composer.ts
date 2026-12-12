/**
 * F4-M6 (REQ-F4-113): compositor da NFGas (porta `FiscalDocumentComposer` da D4) e a prévia da tela — o MESMO cálculo,
 * o mesmo `previewHash` (regra 6).
 *
 *  1. origem = ciclo do contrato (`contrato_ciclo`, H1) com o enriquecimento da NFGas (unidade consumidora, leitura da
 *     competência, cobrança); sem unidade → 422 NFGAS_UNIT_MISSING; sem leitura no mês → 422 NFGAS_READING_MISSING;
 *  2. a venda do ciclo tem UM item, o gás da unidade (NFGAS_ITEM_WITHOUT_UNIT), com a quantidade = consumo medido
 *     corrigido pelo fator (NFGAS_QUANTITY_MISMATCH);
 *  3. estabelecimento, perfil e a regra "Fornecimento de gás" (o mesmo contexto da NFCom, `utilityContext`);
 *  4. impostos pelo motor da M6 (`calculateGasTaxes`) e o corpo do `open_notas_br` (`buildNfgasDocument`).
 */
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { buildTaxCalculationSnapshot } from '../tax-engine/calculation.repository.js';
import { calculateGasTaxes } from '../tax-engine/gas/gas-tax.js';
import { FiscalPreviewError } from '../tax-engine/preview.service.js';
import { UtilityTaxInputError } from '../tax-engine/utility/utility-tax.js';
import { boundEngine, refusedUtility, utilityCalculationSnapshot, utilityPreviewHash, utilityRuleSources } from '../tax-engine/utility/utility-snapshot.js';
import { itemValueCents, utilityContext } from '../telecom/nfcom-composer.js';
import { ufOfCity } from '../telecom/nfcom.types.js';
import { buildNfgasDocument } from './nfgas-document.builder.js';
import { NFGAS_ENRICHMENT } from './nfgas-origin.enricher.js';
import { GasError, correctedVolumeDec, normalizeDec } from './nfgas.types.js';

import type { FiscalDocumentComposer, FiscalDocumentComposition } from '../issuance/fiscal-document.types.js';
import type { UtilityComposeRequest, UtilityComposerDependencies, UtilityComposition } from '../telecom/nfcom-composer.js';
import type { NfgasEnrichment } from './nfgas.types.js';

/** Prévia e composição da NFGas (o compositor da D4 e a rota de prévia chamam esta função). */
export async function composeNfgas(deps: UtilityComposerDependencies, tx: unknown, request: UtilityComposeRequest): Promise<UtilityComposition> {
  const data = (request.origin.payload as { enrichments?: Record<string, unknown> }).enrichments?.[NFGAS_ENRICHMENT] as NfgasEnrichment | undefined;
  if (request.origin.kind === 'contrato_ciclo' && !data) throw new GasError('NFGAS_UNIT_MISSING');
  const { knownAt, payload, establishment, operation, profile, identification } = await utilityContext(deps, tx, request, 'nfgas');
  const enrichment = data!;
  if (!enrichment.reading) throw new GasError('NFGAS_READING_MISSING', undefined, { competence: enrichment.billing.competence });
  if (payload.items.length !== 1 || payload.items[0]!.catalogItemId.toLowerCase() !== enrichment.unit.productId.toLowerCase()) {
    throw new GasError('NFGAS_ITEM_WITHOUT_UNIT', undefined, { items: payload.items.map((item) => item.itemId) });
  }
  const item = payload.items[0]!;
  const measured = correctedVolumeDec(enrichment.reading.consumptionDec, enrichment.reading.correctionFactorDec);
  if (normalizeDec(item.quantity, 'quantidade faturada') !== measured) {
    throw new GasError('NFGAS_QUANTITY_MISMATCH', undefined, { billed: normalizeDec(item.quantity), measured });
  }
  if (!enrichment.billing.barcode) throw new GasError('NFGAS_BILLING_CODE_MISSING');
  const consumerUf = ufOfCity(enrichment.unit.serviceAddressCityIbge);
  if (!consumerUf) throw new GasError('GAS_INVALID', 'O município da unidade consumidora não é um código IBGE válido. Corrija a unidade; nada foi enviado.');

  const valueCents = itemValueCents(item);
  const input = {
    factDate: request.origin.factDate, knownAt,
    establishment: { id: establishment.id, uf: establishment.uf, cityIbge: establishment.cityIbge, profile },
    consumer: { uf: consumerUf, cityIbge: enrichment.unit.serviceAddressCityIbge },
    operation,
    items: [{ itemId: item.itemId, valueCents }],
  };
  const { deps: engineDeps, seen } = boundEngine(deps.engine, request.scope, establishment.id);
  let outcome;
  try {
    outcome = await calculateGasTaxes(input, engineDeps);
  } catch (error) {
    if (error instanceof UtilityTaxInputError) throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', error.message);
    throw error;
  }
  if (!outcome.ok) throw refusedUtility(outcome.gaps);

  const hashInput = { ...input, unit: enrichment.unit, reading: enrichment.reading, contract: enrichment.contract, billing: enrichment.billing,
    itemView: { itemId: item.itemId, quantity: item.quantity, unitCents: item.unitCents, discountCents: item.discountCents, origin: item.origin } };
  const previewHash = utilityPreviewHash({ model: 'nfgas', establishmentId: establishment.id, input: hashInput, result: outcome });
  const calculation = utilityCalculationSnapshot({ scope: request.scope, establishmentId: establishment.id, actorId: request.actorId, factDate: request.origin.factDate,
    knownAt, model: 'nfgas', input: hashInput, result: outcome, previewHash });
  const recipient = identification.destinatario;
  const identity = identification.itens.find((entry) => entry.itemId === item.itemId);
  const document = buildNfgasDocument({
    calculationId: buildTaxCalculationSnapshot(calculation).id,
    dhEmi: identification.dhEmi,
    emitter: { cnpj: identification.emitente.cnpj, ie: identification.emitente.inscricaoEstadual, name: identification.emitente.nome, address: identification.emitente.endereco },
    recipient: { document: recipient?.documento ?? null, name: recipient?.nome ?? '', ie: recipient?.inscricaoEstadual ?? null, address: recipient?.endereco ?? null },
    cMunFG: enrichment.unit.serviceAddressCityIbge,
    contractNumber: enrichment.contract.number,
    unit: enrichment.unit,
    meter: enrichment.unit.meter,
    reading: enrichment.reading,
    billing: enrichment.billing,
    item: { itemId: item.itemId, code: identity?.codigo ?? item.catalogItemId, description: item.description, origin: item.origin, quantityDec: item.quantity,
      unitCents: item.unitCents, discountCents: item.discountCents },
    taxes: outcome,
  });
  return {
    model: 'nfgas', factDate: request.origin.factDate, knownAt: knownAt.toISOString(), taxes: outcome,
    rules: utilityRuleSources(outcome, seen, operation),
    warnings: [...outcome.warnings, `O cClass ${enrichment.unit.cClass} da unidade não é conferido pelo DZ23: a tabela de classificação do item da NFGas não tem `
      + 'arquivo oficial para download (PEND-59); o emissor confere na autorização (regra G57).'],
    previewHash, calculation, totals: { documentCents: valueCents, withheldCents: 0, expectedNetCents: valueCents }, document, cityIbge: establishment.cityIbge,
  };
}

/** Porta da D4: NFGas → este compositor. */
export function createNfgasComposer(deps: UtilityComposerDependencies): FiscalDocumentComposer {
  return {
    async compose(tx, input): Promise<FiscalDocumentComposition> {
      if (input.type !== 'nfgas') throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'O compositor da NFGas só compõe NFGas (modelo 76).');
      if (input.purpose !== 'normal') {
        throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'A NFGas de substituição ainda não é emitida pelo DZ23: só a NFGas normal do ciclo.');
      }
      const composed = await composeNfgas(deps, tx, { scope: input.scope, actorId: input.actorId, origin: input.origin, establishmentId: input.establishmentId,
        knownAt: input.knownAt });
      return { previewHash: composed.previewHash, calculation: composed.calculation, totals: composed.totals, document: composed.document, cityIbge: composed.cityIbge };
    },
  };
}

/** NFCom e NFGas → os compositores da M5/M6; os outros modelos → `base`. */
export function withUtilityComposers(base: FiscalDocumentComposer, parts: { nfcom?: FiscalDocumentComposer | undefined; nfgas?: FiscalDocumentComposer | undefined }): FiscalDocumentComposer {
  return {
    compose(tx, input) {
      if (input.type === 'nfcom' && parts.nfcom) return parts.nfcom.compose(tx, input);
      if (input.type === 'nfgas' && parts.nfgas) return parts.nfgas.compose(tx, input);
      return base.compose(tx, input);
    },
  };
}
