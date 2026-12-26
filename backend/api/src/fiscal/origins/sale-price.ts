/**
 * R27-B6 (C2): o preço da venda pela conta única. Monta a venda ainda não gravada com o mesmo leitor e o mesmo rascunho da nota
 * (`payloadFromSale` + `buildOriginDraft`), compõe em `price-composition` e, na transação da venda, grava a composição.
 *
 * - Produtos → NF-e; serviços → NFS-e (ou a Nacional, se só ela tem regra). A venda mista leva as duas numa composição só.
 * - Venda do caixa → NFC-e, no nome da venda do caixa. O preço da prateleira é o que o cliente paga: o tributo sempre sai de dentro, e a conta só
 *   existe da Reforma em diante.
 * - Fato antes da Reforma sem cadastro fiscal completo: a venda segue como sempre, sem imposto por fora. A nota, se um dia for pedida,
 *   confere o pagamento e recusa se faltar IPI ou ICMS-ST.
 * - Da Reforma em diante, o que falta (ou a trava) volta em `block`: quem confirma fica sabendo antes.
 */
import { createHash } from 'node:crypto';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { buyerRefusalFor } from '../issuance/issue-buyer.js';
import { issueDayOf } from '../issuance/issue-day.js';
import { posFactDateOf, readPosMirrorMarker } from '../../commissions/pos-commission.bridge.js';
import { posConsumerPartyId } from '../../pos/pos-sales.bridge.js';
import { PriceCompositionService } from '../price-composition/composition.service.js';
import { PostgresPriceCompositionRepository } from '../price-composition/composition.repository.js';
import { gateTaxpayerOf, productionReleaseGates } from '../release-gates/index.js';
import { contractCycleOriginId } from './contract-origin.reader.js';
import { buildOriginDraft } from './origin-composer.js';
import { postgresOriginDraftDependencies } from './origin-drafts.js';
import { postgresFiscalOriginSources } from './origin-sources.js';
import { payloadFromSale } from './sale-origin.reader.js';

import type { PriceTaxMode } from '../../../../shared/src/price-tax.js';
import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { SaleContractCycle, SaleFiscalBlock, SaleFiscalBlockReason, SalePrice, SalePricePort, SaleReadinessPort } from '../../sales/sale-price.port.js';
import type { FiscalOriginSnapshot, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { CompositionOrigin, PriceCompositionRepository } from '../price-composition/composition.repository.js';
import type { CompositionDocument, PreparedComposition } from '../price-composition/composition.service.js';
import type { GateTaxpayer, ReleaseGates } from '../release-gates/index.js';
import type { FiscalPreviewContext, FiscalPreviewService } from '../tax-engine/preview.service.js';
import type { TaxClock } from '../tax-rules/tax-rule.types.js';
import type { OriginFiscalServiceDependencies } from './origin-fiscal.service.js';
import type { FiscalOriginSources } from './origin-sources.js';
import type { OriginDocumentType, OriginFiscalPayload } from './origin.types.js';

export interface SalePriceDependencies<Tx> {
  sources: FiscalOriginSources<Tx>;
  drafts: OriginFiscalServiceDependencies['drafts'];
  preview: Pick<FiscalPreviewService, 'composePrice'>;
  /** Perfil fiscal na data: a trava responde por tipo de contribuinte. */
  profiles: Pick<FiscalPreviewContext, 'profileAt'>;
  compositions: PriceCompositionRepository<Tx>;
  /** Transação de leitura no escopo da empresa. */
  read<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  clock: TaxClock;
  gates?: ReleaseGates;
}

/** O que `price` entrega a `record`: a conta e as notas em que ela sai. */
interface Priced { composition: PreparedComposition; mode: PriceTaxMode; establishmentId: string; models: OriginDocumentType[]; cycle?: SaleContractCycle }

/** Onde o dia vira primeiro no mundo (UTC+14). */
const FIRST_TIME_ZONE = 'Pacific/Kiritimati';
const MODELS: Record<OriginFiscalPayload['items'][number]['group'], readonly OriginDocumentType[]> = { produto: ['nfe'], servico: ['nfse', 'nfse_nacional'] };
const POS_MODELS: typeof MODELS = { ...MODELS, produto: ['nfce'] };
const COMPLETE = 'Complete o que falta no cadastro ou em Configurações fiscais e abra a venda de novo. Na dúvida, fale com o seu contador.';
const NOT_CONFIGURED = { code: 'FISCAL_NOT_CONFIGURED', model: null, message: 'A empresa ainda não configurou a emissão de notas.',
  nextStep: 'Configure o estabelecimento e o regime tributário em Configurações fiscais.' } satisfies SaleFiscalBlockReason;

const POS_TOTAL = { code: 'POS_TOTAL_MISMATCH', model: 'nfce', message: 'A nota desta venda daria um total diferente do que o caixa recebeu (há IPI, ICMS-ST ou serviço na venda).',
  nextStep: 'Emita esta venda pela tela de Vendas, com o cliente identificado, ou fale com o seu contador.' } satisfies SaleFiscalBlockReason;

type Refusal = Error & { statusCode: number; code?: string; details?: { nextStep?: unknown } };
/** Recusa de negócio (4xx). Falha de banco ou de rede não é motivo fiscal: sobe como ela é. */
const isRefusal = (error: unknown): error is Refusal => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return error instanceof Error && typeof status === 'number' && status >= 400 && status < 500;
};

function reasonOf(error: Refusal, model: string | null): SaleFiscalBlockReason {
  if (error.code === 'FISCAL_PROFILE_MISSING') return NOT_CONFIGURED;
  return { code: error.code ?? 'FISCAL_NOT_READY', model, message: error.message, nextStep: COMPLETE };
}

function blockOf(reasons: readonly SaleFiscalBlockReason[]): SaleFiscalBlock | null {
  if (reasons.length === 0) return null;
  return { readinessHash: createHash('sha256').update(canonicalJson({ info: 'dz23:sale-readiness:v1', reasons }), 'utf8').digest('hex'), reasons: [...reasons] };
}

/** Venda que nasceu numa ordem de serviço, na competência de um contrato ou no caixa: a composição é gravada no nome dessa origem. */
export function compositionOriginOf(sale: Pick<SalesDocument, 'id' | 'serviceOrderId'> & Partial<Pick<SalesDocument, 'origin' | 'internalNotes'>>, cycle?: SaleContractCycle): CompositionOrigin {
  const pos = posSaleIdOf(sale);
  if (pos) return { kind: 'pdv', id: pos };
  if (cycle) return { kind: 'contrato_ciclo', id: contractCycleOriginId(cycle.contractId, cycle.billingId), salesDocumentId: sale.id };
  return sale.serviceOrderId ? { kind: 'ordem_servico', id: sale.serviceOrderId, salesDocumentId: sale.id } : { kind: 'venda', id: sale.id };
}

const posSaleIdOf = (sale: Partial<Pick<SalesDocument, 'origin' | 'internalNotes'>>) => (sale.origin === 'pdv' ? readPosMirrorMarker(sale.internalNotes)?.toLowerCase() ?? null : null);

export function createSalePricePort<Tx>(deps: SalePriceDependencies<Tx>): SalePricePort<Tx> & SaleReadinessPort {
  const gates = deps.gates ?? productionReleaseGates;
  const service = new PriceCompositionService<Tx>({ preview: deps.preview, repository: deps.compositions });

  /** Igual ao que o leitor da nota monta: a venda na data dela, a competência do contrato no 1º dia do mês (`contract-origin.reader`). */
  const factDateOf = (sale: SalesDocument, cycle: SaleContractCycle | undefined) => (cycle ? `${cycle.competence}-01` : sale.origin === 'pdv' ? posFactDateOf(sale) : sale.issueDate);
  const snapshotOf = async (tx: Tx, scope: FiscalScope, sale: SalesDocument, cycle: SaleContractCycle | undefined): Promise<FiscalOriginSnapshot> => {
    const factDate = factDateOf(sale, cycle);
    const pos = posSaleIdOf(sale);
    if (pos) {
      const payload = await payloadFromSale(deps.sources, tx, scope, sale, { label: 'Venda do PDV', posSaleId: pos, consumer: sale.partyId === posConsumerPartyId(scope), factDate,
        priceOrigin: compositionOriginOf(sale) });
      return { kind: 'pdv', id: pos, ownerUserId: sale.ownerId, factDate, recipientPartyId: null, referencedDocumentId: null, payload: { origin: payload } };
    }
    const origin = await payloadFromSale(deps.sources, tx, scope, sale, { factDate, priceOrigin: compositionOriginOf(sale, cycle),
      ...(cycle ? { label: `Contrato, competência ${cycle.competence}`, contractId: cycle.contractId, contractBillingId: cycle.billingId, serviceCompetenceDate: factDate }
        : { label: `Venda nº ${sale.number}` }) });
    return { kind: cycle ? 'contrato_ciclo' : 'venda', id: cycle ? contractCycleOriginId(cycle.contractId, cycle.billingId) : sale.id, ownerUserId: sale.ownerId, factDate,
      recipientPartyId: sale.partyId, referencedDocumentId: null, payload: { origin } };
  };
  const documentOf = async (scope: FiscalScope, snapshot: FiscalOriginSnapshot, model: OriginDocumentType, establishmentId: string, tx?: Tx): Promise<CompositionDocument> => ({
    model, purpose: 'normal', factDate: snapshot.factDate, establishmentId, draft: await buildOriginDraft(deps.drafts, scope, snapshot, model, establishmentId, tx),
  });

  /** O documento do grupo no primeiro modelo que serve; se nenhum serve, o motivo do modelo usual. */
  const firstThatFits = async (scope: FiscalScope, snapshot: FiscalOriginSnapshot, models: readonly OriginDocumentType[], establishmentId: string) => {
    let refusal: SaleFiscalBlockReason | null = null;
    for (const model of models) {
      try {
        return { document: await documentOf(scope, snapshot, model, establishmentId) };
      } catch (error) {
        if (!isRefusal(error)) throw error;
        refusal ??= reasonOf(error, model);
      }
    }
    return { refusal: refusal! };
  };

  /** Hoje na matriz e o contribuinte dela, só da Reforma em diante. `null` = antes disso, ou empresa que não configurou a emissão. */
  const reformedToday = async (scope: FiscalScope): Promise<{ today: string; taxpayer: GateTaxpayer | null } | null> => {
    const now = deps.clock.now();
    // Antes da virada em qualquer fuso: nem lê.
    if (businessDateOf(now, FIRST_TIME_ZONE) < gates.startsOn) return null;
    const head = await deps.drafts.headOffice(scope);
    if (!head) return null;
    const establishmentId = head.id.toLowerCase();
    const today = issueDayOf(now, (await deps.drafts.establishment(scope, establishmentId))?.timeZone);
    if (today < gates.startsOn) return null;
    try {
      return { today, taxpayer: gateTaxpayerOf(await deps.profiles.profileAt(scope, establishmentId, today, now)) };
    } catch (error) {
      if (isRefusal(error) && error.code === 'FISCAL_PROFILE_MISSING') return null;
      throw error;
    }
  };

  return {
    async price(scope, sale, mode, cycle): Promise<SalePrice> {
      const factDate = factDateOf(sale, cycle);
      const reformed = factDate >= gates.startsOn;
      const pos = posSaleIdOf(sale) !== null;
      if (pos && !reformed) return { taxesOnTopCents: 0, block: null };
      const head = await deps.drafts.headOffice(scope);
      if (!head) return { taxesOnTopCents: reformed ? null : 0, block: reformed ? blockOf([NOT_CONFIGURED]) : null };
      const establishmentId = head.id.toLowerCase();
      const snapshot = await deps.read(scope, (tx) => snapshotOf(tx, scope, sale, cycle));
      const { items } = (snapshot.payload as { origin: OriginFiscalPayload }).origin;
      const reasons: SaleFiscalBlockReason[] = [];
      const documents: CompositionDocument[] = [];
      let complete = true;
      const issuedOn = issueDayOf(deps.clock.now(), (await deps.drafts.establishment(scope, establishmentId))?.timeZone);
      let taxpayer: GateTaxpayer | null = null;
      if (reformed) {
        try {
          taxpayer = gateTaxpayerOf(await deps.profiles.profileAt(scope, establishmentId, factDate, deps.clock.now()));
        } catch (error) {
          if (!isRefusal(error)) throw error;
          return { taxesOnTopCents: null, block: blockOf([reasonOf(error, null)]) };
        }
      }
      if (reformed && !pos) {
        const refusal = buyerRefusalFor(await deps.read(scope, (tx) => deps.sources.party(tx, scope, sale.partyId, factDate)), taxpayer);
        if (refusal) return { taxesOnTopCents: null, block: null, refusal };
      }
      for (const group of ['produto', 'servico'] as const) {
        if (!items.some((item) => item.group === group)) continue;
        const found = await firstThatFits(scope, snapshot, (pos ? POS_MODELS : MODELS)[group], establishmentId);
        const model = 'document' in found ? found.document!.model : (pos ? POS_MODELS : MODELS)[group][0]!;
        const release = gates.screen({ factDate, issuedOn, model, purpose: 'normal', taxpayer });
        if (!release.open) reasons.push({ code: 'FISCAL_RELEASE_BLOCKED', model, message: release.message, nextStep: release.nextStep });
        if ('document' in found) documents.push(found.document!);
        else {
          complete = false;
          if (reformed) reasons.push(found.refusal);
        }
      }
      if (!complete) return { taxesOnTopCents: reformed ? null : 0, block: blockOf(reasons) };
      try {
        const prepared = await service.prepare(scope, { mode, documents });
        if (prepared.kind === 'sem_efeito') return { taxesOnTopCents: 0, block: blockOf(reasons) };
        const { value } = prepared;
        const taxesOnTopCents = value.payableCents - value.lines.reduce((sum, line) => sum + line.agreedCents, 0);
        // O caixa já recebeu: a conta que dá outro total não vale para ele, e a nota recusa pelo pagamento.
        if (pos && taxesOnTopCents !== 0) return { taxesOnTopCents: 0, block: blockOf([...reasons, POS_TOTAL]) };
        return {
          taxesOnTopCents,
          taxes: { cbsCents: value.cbsCents, ibsCents: value.ibsCents, otherOnTopCents: value.otherOnTopCents },
          block: blockOf(reasons),
          prepared: { composition: value, mode, establishmentId, models: documents.map((document) => document.model as OriginDocumentType),
            ...(cycle ? { cycle } : {}) } satisfies Priced,
        };
      } catch (error) {
        if (!isRefusal(error)) throw error;
        return { taxesOnTopCents: reformed ? null : 0, block: blockOf(reformed ? [...reasons, reasonOf(error, null)] : reasons) };
      }
    },

    async readiness(scope, model): Promise<SaleFiscalBlock | null> {
      const now = await reformedToday(scope);
      if (!now) return null;
      const release = gates.screen({ factDate: now.today, issuedOn: now.today, model, purpose: 'normal', taxpayer: now.taxpayer });
      return release.open ? null : blockOf([{ code: 'FISCAL_RELEASE_BLOCKED', model, message: release.message, nextStep: release.nextStep }]);
    },

    async buyerRefusal(scope, partyId) {
      const now = await reformedToday(scope);
      return now && buyerRefusalFor(await deps.read(scope, (tx) => deps.sources.party(tx, scope, partyId, now.today)), now.taxpayer);
    },

    async record(tx, scope, sale, price, actorId): Promise<void> {
      if (price.prepared === undefined) return;
      const { composition, mode, establishmentId, models, cycle } = price.prepared as Priced;
      const snapshot = await snapshotOf(tx, scope, sale, cycle);
      const documents: CompositionDocument[] = [];
      for (const model of models) documents.push(await documentOf(scope, snapshot, model, establishmentId, tx));
      await service.commit(tx, scope, composition, compositionOriginOf(sale, cycle), { mode, documents }, actorId);
    },
  };
}

export function postgresSalePricePort(database: DatabaseService, preview: Pick<FiscalPreviewService, 'composePrice'>,
  profiles: Pick<FiscalPreviewContext, 'profileAt'>, clock: TaxClock): SalePricePort<DatabaseTransaction> & SaleReadinessPort {
  return createSalePricePort<DatabaseTransaction>({
    sources: postgresFiscalOriginSources(database), drafts: postgresOriginDraftDependencies(database, clock), preview, profiles,
    compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock,
  });
}
