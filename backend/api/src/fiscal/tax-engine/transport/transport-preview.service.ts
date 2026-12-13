/**
 * F4-M2: prévia de impostos da prestação de transporte (a mesma ideia da prévia da venda, C5) e a porta do cálculo do
 * transporte que o compositor do CT-e da M1 chama na emissão (`createCteDocumentComposer({ taxes })`).
 *
 * - Uma montagem só: a prévia na tela e a emissão usam este serviço com as MESMAS dependências da C5
 *   (`FiscalPreviewDependencies`: estabelecimento A3, perfil e regra de operação C2, resolvedor C1, tabelas oficiais
 *   B1–B6, relógio injetado) → o mesmo `previewHash`; se a prestação, o perfil, a regra de operação ou uma regra mudar, o
 *   hash muda e a emissão recusa (409 FISCAL_PREVIEW_STALE, regra 6).
 * - Regra de operação: a regra padrão da empresa "Prestação de serviço de transporte" (`defaultKey = prestacao_transporte`,
 *   id determinístico da C2), que o contador completa (CST do ICMS, alíquota interna/redução, CST do PIS/COFINS, cClassTrib).
 *   [decisão DZ23: a prestação da M1 não guarda regra de operação; ver relatório da M2.]
 * - Devolve por imposto a regra que decidiu (`id@vN`) e a fonte (ato, artigo, link, SHA-256, quem validou); recusa
 *   422 TAX_CALCULATION_GAPS com `details.gaps` e `details.items[].missing` (a lacuna de regra pendente de fonte vem com o
 *   código TAX_RULE_PENDING_OFFICIAL_SOURCE e a regra que falta).
 *
 * Sem relógio próprio: o `knownAt` padrão vem do relógio injetado.
 */

import { createHash } from 'node:crypto';

import { defaultOperationRuleId } from '../../profile/operation-rule.service.js';
import { TaxRuleError } from '../../tax-rules/tax-rule.types.js';
import { canonicalJson } from '../calculation.repository.js';
import { TaxCalculationError } from '../calculation.types.js';
import { bindTaxRuleResolver } from '../engine-ports.js';
import { FiscalPreviewError, missingByItem } from '../preview.service.js';
import { calculateTransportTaxes, TRANSPORT_ITEM_ID, TransportTaxInputError } from './transport-tax.js';

import type { CteOriginPayload } from '../../transport/cte-document.builder.js';
import type { TransportTaxPort, TransportTaxResult } from '../../transport/cte-composer.js';
import type { TransportDocumentType } from '../../transport/transport-service.types.js';
import type { TaxRule } from '../../tax-rules/tax-rule.types.js';
import type { TaxCalculationSnapshotInput } from '../calculation.repository.js';
import type { BoundTaxRuleResolve, TaxGap } from '../calculation.types.js';
import type { FiscalPreviewDependencies, FiscalPreviewScope, RuleSourceView } from '../preview.service.js';
import type { TransportTaxInput, TransportTaxSuccess } from './transport-tax.js';

export const TRANSPORT_PREVIEW_HASH_INFO = 'dz23:fiscal-transport-preview:v1';
/** Chave da regra padrão da C2 para o transporte (`DEFAULT_OPERATION_RULES`). */
export const TRANSPORT_OPERATION_RULE_KEY = 'prestacao_transporte';

const MODEL_BY_KIND: Readonly<Record<CteOriginPayload['service']['kind'], TransportDocumentType>> = {
  carga: 'cte', carga_simplificado: 'cte_simplificado', pessoas_valores: 'cteos',
};

export interface TransportTaxPreview {
  previewHash: string;
  establishmentId: string;
  model: TransportDocumentType;
  factDate: string;
  /** Instante de conhecimento usado (ISO 8601 UTC). */
  knownAt: string;
  input: TransportTaxInput;
  result: TransportTaxSuccess;
  /** Regras usadas com a fonte de cada uma. */
  rules: Array<{ id: string; version: number; source: RuleSourceView }>;
  warnings: string[];
}

function refused(gaps: TaxGap[]): FiscalPreviewError {
  const error = new TaxCalculationError('TAX_CALCULATION_GAPS', gaps);
  return new FiscalPreviewError('TAX_CALCULATION_GAPS', error.message, { gaps, items: missingByItem(gaps) });
}

const labelOf = (act: string, article: string | null) => `${act}${article ? `, ${article}` : ''}`;

function sourceOfRule(rule: TaxRule): RuleSourceView {
  const company = rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento';
  return {
    kind: company ? 'empresa' : 'catalogo', status: rule.source.status, act: rule.source.act, article: rule.source.article,
    url: rule.source.url === '' ? null : rule.source.url, documentSha256: rule.source.documentSha256 === '' ? null : rule.source.documentSha256,
    validatedBy: rule.source.validatedBy, label: labelOf(rule.source.act, rule.source.article),
  };
}

/** Hash da prévia: insumo sem o `knownAt` + o que foi calculado (grupos do leiaute, linhas, totais e regras com versão). */
export function transportPreviewHash(parts: { establishmentId: string; model: TransportDocumentType; input: TransportTaxInput; result: TransportTaxSuccess }): string {
  const { knownAt: _knownAt, ...input } = parts.input;
  const { result } = parts;
  return createHash('sha256').update(canonicalJson({
    info: TRANSPORT_PREVIEW_HASH_INFO, establishmentId: parts.establishmentId.toLowerCase(), model: parts.model, input,
    result: { icms: result.icms.xml, ibsCbs: result.ibsCbs.parts.map((part) => ({ partId: part.partId, xml: part.xml })), totalsXml: result.ibsCbs.totalsXml,
      items: result.items, totals: result.totals, rules: result.rules, engineVersion: result.engineVersion, roundingRule: result.roundingRule },
  }), 'utf8').digest('hex');
}

export class TransportTaxPreviewService {
  constructor(private readonly deps: FiscalPreviewDependencies) {
    if (!deps?.context || !deps.resolver || typeof deps.codes !== 'function' || typeof deps.clock?.now !== 'function') {
      throw new TypeError('TransportTaxPreviewService: informe contexto, resolvedor, tabelas de códigos e relógio injetado.');
    }
  }

  /**
   * Prévia dos impostos da prestação (nada é gravado). `payload` = a prestação lida no servidor (`cteOriginReader`).
   * `knownAt` padrão: o relógio injetado; no futuro → 422 TAX_KNOWN_AT_IN_FUTURE.
   */
  async preview(scope: FiscalPreviewScope, payload: CteOriginPayload, options: { knownAt?: Date; type?: TransportDocumentType; operationRuleId?: string } = {}):
    Promise<TransportTaxPreview> {
    const now = this.deps.clock.now();
    const knownAt = options.knownAt ?? now;
    if (!(knownAt instanceof Date) || Number.isNaN(knownAt.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
    if (knownAt.getTime() > now.getTime()) throw new TaxRuleError('TAX_KNOWN_AT_IN_FUTURE');
    const service = payload?.service;
    if (!service || !payload.parties || !payload.emitter) {
      throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'A prestação de transporte não foi lida pelo servidor. Abra a prestação de novo.');
    }
    const model = options.type ?? MODEL_BY_KIND[service.kind];
    if (model !== MODEL_BY_KIND[service.kind]) {
      throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'O modelo pedido não é o desta prestação (carga → CT-e; simplificada → CT-e Simplificado; pessoas e valores → CT-e OS).');
    }
    const establishmentId = service.establishmentId.toLowerCase();
    const establishment = await this.deps.context.establishment(scope, establishmentId);
    if (!establishment) throw new FiscalPreviewError('FISCAL_ESTABLISHMENT_NOT_FOUND', 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.');
    const setup: TaxGap[] = [];
    if (!establishment.active) setup.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: 'O estabelecimento está inativo. Ative-o em Configurações fiscais ou emita por outro.' });
    if (!establishment.uf || !establishment.cityIbge) {
      setup.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: 'Complete a UF e o município (IBGE) do estabelecimento em Configurações fiscais.' });
    }
    if (setup.length > 0) throw refused(setup);

    const profile = await this.deps.context.profileAt(scope, establishmentId, service.factDate, knownAt);
    const operationRuleId = options.operationRuleId ?? defaultOperationRuleId(scope, TRANSPORT_OPERATION_RULE_KEY);
    const operation = await this.deps.context.operationRuleAt(scope, operationRuleId, service.factDate, knownAt);

    const takerLink = service.parties.find((party) => party.role === (service.taker === 'outro' ? 'tomador_outro' : service.taker));
    const taker = takerLink ? payload.parties[takerLink.partyId] ?? null : null;
    const input: TransportTaxInput = {
      documentType: model,
      factDate: service.factDate,
      knownAt,
      establishment: { id: establishmentId, uf: establishment.uf!, cityIbge: establishment.cityIbge!, profile },
      service: {
        kind: service.kind,
        osService: service.osService,
        cfop: service.cfop,
        startUf: service.startUf,
        startCityIbge: service.startCityIbge,
        endUf: service.endUf,
        endCityIbge: service.endCityIbge,
        serviceValueCents: service.serviceValueCents,
        taker: { uf: taker?.address?.uf ?? null, icmsContributor: taker?.taxpayer === 'contribuinte' },
        deliveries: model === 'cte_simplificado'
          ? service.deliveries.map((delivery, index) => ({ deliveryId: String(index + 1), valueCents: delivery.valueCents,
            endCityIbge: delivery.endCityIbge ?? service.endCityIbge }))
          : [],
      },
      operation,
    };

    const seen = new Map<string, TaxRule>();
    const bound = bindTaxRuleResolver(this.deps.resolver, { ...scope, establishmentId });
    const resolve: BoundTaxRuleResolve = async (query) => {
      const outcome = await bound(query);
      if (outcome.ok) seen.set(`${outcome.rule.id}@${outcome.rule.version}`, outcome.rule);
      return outcome;
    };

    let outcome;
    try {
      outcome = await calculateTransportTaxes(input, { resolve, codes: this.deps.codes(scope.tenantId) });
    } catch (error) {
      if (error instanceof TransportTaxInputError) throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', error.message);
      throw error;
    }
    if (!outcome.ok) throw refused(outcome.gaps);

    const sourceOf = (id: string, version: number): RuleSourceView => {
      const rule = seen.get(`${id}@${version}`);
      if (rule) return sourceOfRule(rule);
      if (id === `operacao:${operation.id}`) {
        const act = `Regra de operação "${operation.name}" v${operation.version} (configuração da empresa)`;
        return { kind: 'regra_operacao', status: 'configurada_empresa', act, article: null, url: null, documentSha256: null, validatedBy: operation.validatedBy, label: act };
      }
      return { kind: 'desconhecida', status: 'desconhecida', act: id, article: null, url: null, documentSha256: null, validatedBy: null, label: id };
    };
    const rules = outcome.rules.map((rule) => ({ id: rule.id, version: rule.version, source: sourceOf(rule.id, rule.version) }));
    const notValidated = rules.filter((rule) => rule.source.status === 'configurada_empresa' && rule.source.validatedBy === null && rule.source.kind === 'empresa');
    const warnings = [...outcome.warnings];
    if (notValidated.length > 0) warnings.push(`Regra(s) da empresa ainda não validada(s) pelo contador: ${notValidated.map((rule) => rule.source.label).join('; ')} (PEND-31).`);
    return {
      previewHash: transportPreviewHash({ establishmentId, model, input, result: outcome }),
      establishmentId,
      model,
      factDate: service.factDate,
      knownAt: knownAt.toISOString(),
      input,
      result: outcome,
      rules,
      warnings,
    };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Porta do compositor do CT-e (M1)
 * ---------------------------------------------------------------------------------------------- */

/** Snapshot do cálculo (C1): total de cada imposto = soma das linhas; total geral = soma de todas as linhas. */
export function transportCalculationSnapshot(preview: TransportTaxPreview, scope: { tenantId: string; companyId: string }, actorId: string): TaxCalculationSnapshotInput {
  const { result } = preview;
  const totals: Record<string, { baseCents: number; amountCents: number }> = {};
  let totalCents = 0;
  for (const item of result.items) {
    for (const tax of item.taxes) {
      const bucket = totals[tax.taxKind] ?? { baseCents: 0, amountCents: 0 };
      bucket.baseCents += tax.baseCents;
      bucket.amountCents += tax.amountCents;
      totals[tax.taxKind] = bucket;
      totalCents += tax.amountCents;
    }
  }
  return {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    establishmentId: preview.establishmentId,
    input: preview.input,
    factDate: preview.factDate,
    knownAt: preview.input.knownAt,
    engineVersion: result.engineVersion,
    roundingRule: result.roundingRule,
    rules: result.rules,
    result: {
      items: result.items,
      totals: { ...totals, documentCents: result.totals.vTotDFe_cents, withheldCents: result.totals.withheldCents, expectedNetCents: result.totals.expectedNetCents },
      warnings: preview.warnings,
      previewHash: preview.previewHash,
      model: preview.model,
      icms: result.icms.xml,
      ibsCbs: result.ibsCbs.parts.map((part) => ({ partId: part.partId, xml: part.xml })),
    },
    totalCents,
    createdBy: actorId,
  };
}

/** Resultado da prévia no formato que o builder do CT-e (M1) coloca no leiaute. */
export function transportTaxResultOf(preview: TransportTaxPreview, scope: { tenantId: string; companyId: string }, actorId: string): TransportTaxResult {
  const { result } = preview;
  const simplified = preview.model === 'cte_simplificado';
  const main = result.ibsCbs.parts.find((part) => part.partId === TRANSPORT_ITEM_ID) ?? null;
  const anyGroup = result.ibsCbs.parts.some((part) => part.xml !== null);
  return {
    calculation: transportCalculationSnapshot(preview, scope, actorId),
    previewHash: preview.previewHash,
    emitterCrt: preview.input.establishment.profile.crt,
    icms: result.icms.xml,
    ...(simplified
      ? { deliveriesIbsCbs: result.ibsCbs.parts.map((part) => part.xml), ibsCbsTotals: result.ibsCbs.totalsXml }
      : { ibsCbs: main?.xml ?? null }),
    totTribCents: result.totals.vTotTrib_cents,
    // NT CT-e 2025.001 §7, regra 01: vTotDFe obrigatório quando há o grupo IBSCBS.
    totDFeCents: anyGroup ? result.totals.vTotDFe_cents : null,
    totals: { documentCents: result.totals.vTotDFe_cents, withheldCents: result.totals.withheldCents, expectedNetCents: result.totals.expectedNetCents },
  };
}

/** A porta `TransportTaxPort` da M1 ligada à prévia do transporte: a emissão recalcula com o `knownAt` da D4. */
export function createTransportTaxPort(service: TransportTaxPreviewService): TransportTaxPort {
  return {
    async calculate(_tx, request) {
      const preview = await service.preview({ tenantId: request.scope.tenantId, companyId: request.scope.companyId }, request.payload,
        { knownAt: request.knownAt, type: request.type });
      return transportTaxResultOf(preview, request.scope, request.actorId);
    },
  };
}
