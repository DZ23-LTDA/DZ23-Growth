/**
 * R27-B6 (C2): o preço da venda pela conta única. Monta a venda ainda não gravada com o mesmo leitor e o mesmo rascunho da nota
 * (`payloadFromSale` + `buildOriginDraft`), compõe em `price-composition` e, na transação da venda, grava a composição.
 *
 * - Produtos → NF-e; serviços → NFS-e (ou a Nacional, se só ela tem regra). A venda mista leva as duas numa composição só.
 * - Fato antes da Reforma sem cadastro fiscal completo: a venda segue como sempre, sem imposto por fora. A nota, se um dia for pedida,
 *   confere o pagamento e recusa se faltar IPI ou ICMS-ST.
 * - Da Reforma em diante, o que falta (ou a trava) volta em `block`: quem confirma fica sabendo antes.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { issueDayOf } from '../issuance/issue-day.js';
import { PriceCompositionService } from '../price-composition/composition.service.js';
import { PostgresPriceCompositionRepository } from '../price-composition/composition.repository.js';
import { gateTaxpayerOf, productionReleaseGates } from '../release-gates/index.js';
import { buildOriginDraft } from './origin-composer.js';
import { postgresOriginDraftDependencies } from './origin-drafts.js';
import { postgresFiscalOriginSources } from './origin-sources.js';
import { payloadFromSale } from './sale-origin.reader.js';

import type { PriceTaxMode } from '../../../../shared/src/price-tax.js';
import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { SaleFiscalBlock, SaleFiscalBlockReason, SalePrice, SalePricePort } from '../../sales/sale-price.port.js';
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
interface Priced { composition: PreparedComposition; mode: PriceTaxMode; establishmentId: string; models: OriginDocumentType[] }

const MODELS: Record<OriginFiscalPayload['items'][number]['group'], readonly OriginDocumentType[]> = { produto: ['nfe'], servico: ['nfse', 'nfse_nacional'] };
const COMPLETE = 'Complete o que falta no cadastro ou em Configurações fiscais e abra a venda de novo. Na dúvida, fale com o seu contador.';
const NOT_CONFIGURED = { code: 'FISCAL_NOT_CONFIGURED', model: null, message: 'A empresa ainda não configurou a emissão de notas.',
  nextStep: 'Configure o estabelecimento e o regime tributário em Configurações fiscais.' } satisfies SaleFiscalBlockReason;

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

/** A venda que faturou uma ordem de serviço tem a composição gravada pela ordem. */
export function compositionOriginOf(sale: Pick<SalesDocument, 'id' | 'serviceOrderId'>): CompositionOrigin {
  return sale.serviceOrderId ? { kind: 'ordem_servico', id: sale.serviceOrderId, salesDocumentId: sale.id } : { kind: 'venda', id: sale.id };
}

export function createSalePricePort<Tx>(deps: SalePriceDependencies<Tx>): SalePricePort<Tx> {
  const gates = deps.gates ?? productionReleaseGates;
  const service = new PriceCompositionService<Tx>({ preview: deps.preview, repository: deps.compositions });

  const snapshotOf = async (tx: Tx, scope: FiscalScope, sale: SalesDocument): Promise<FiscalOriginSnapshot> => ({
    kind: 'venda', id: sale.id, ownerUserId: sale.ownerId, factDate: sale.issueDate, recipientPartyId: sale.partyId, referencedDocumentId: null,
    payload: { origin: await payloadFromSale(deps.sources, tx, scope, sale, { label: `Venda nº ${sale.number}`, factDate: sale.issueDate, priceOrigin: compositionOriginOf(sale) }) },
  });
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

  return {
    async price(scope, sale, mode): Promise<SalePrice> {
      const reformed = sale.issueDate >= gates.startsOn;
      const head = await deps.drafts.headOffice(scope);
      if (!head) return { taxesOnTopCents: reformed ? null : 0, block: reformed ? blockOf([NOT_CONFIGURED]) : null };
      const establishmentId = head.id.toLowerCase();
      const snapshot = await deps.read(scope, (tx) => snapshotOf(tx, scope, sale));
      const { items } = (snapshot.payload as { origin: OriginFiscalPayload }).origin;
      const reasons: SaleFiscalBlockReason[] = [];
      const documents: CompositionDocument[] = [];
      let complete = true;
      const issuedOn = issueDayOf(deps.clock.now(), (await deps.drafts.establishment(scope, establishmentId))?.timeZone);
      let taxpayer: GateTaxpayer | null = null;
      if (reformed) {
        try {
          taxpayer = gateTaxpayerOf(await deps.profiles.profileAt(scope, establishmentId, sale.issueDate, deps.clock.now()));
        } catch (error) {
          if (!isRefusal(error)) throw error;
          return { taxesOnTopCents: null, block: blockOf([reasonOf(error, null)]) };
        }
      }
      for (const group of ['produto', 'servico'] as const) {
        if (!items.some((item) => item.group === group)) continue;
        const found = await firstThatFits(scope, snapshot, MODELS[group], establishmentId);
        const model = 'document' in found ? found.document!.model : MODELS[group][0]!;
        const release = gates.screen({ factDate: sale.issueDate, issuedOn, model, purpose: 'normal', taxpayer });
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
        return {
          taxesOnTopCents: value.payableCents - value.lines.reduce((sum, line) => sum + line.agreedCents, 0),
          taxes: { cbsCents: value.cbsCents, ibsCents: value.ibsCents, otherOnTopCents: value.otherOnTopCents },
          block: blockOf(reasons),
          prepared: { composition: value, mode, establishmentId, models: documents.map((document) => document.model as OriginDocumentType) } satisfies Priced,
        };
      } catch (error) {
        if (!isRefusal(error)) throw error;
        return { taxesOnTopCents: reformed ? null : 0, block: blockOf(reformed ? [...reasons, reasonOf(error, null)] : reasons) };
      }
    },

    async record(tx, scope, sale, price, actorId): Promise<void> {
      if (price.prepared === undefined) return;
      const { composition, mode, establishmentId, models } = price.prepared as Priced;
      const snapshot = await snapshotOf(tx, scope, sale);
      const documents: CompositionDocument[] = [];
      for (const model of models) documents.push(await documentOf(scope, snapshot, model, establishmentId, tx));
      await service.commit(tx, scope, composition, compositionOriginOf(sale), { mode, documents }, actorId);
    },
  };
}

export function postgresSalePricePort(database: DatabaseService, preview: Pick<FiscalPreviewService, 'composePrice'>,
  profiles: Pick<FiscalPreviewContext, 'profileAt'>, clock: TaxClock): SalePricePort<DatabaseTransaction> {
  return createSalePricePort<DatabaseTransaction>({
    sources: postgresFiscalOriginSources(database), drafts: postgresOriginDraftDependencies(database, clock), preview, profiles,
    compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock,
  });
}
