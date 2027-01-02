/**
 * F4-H1: "um clique, com prévia" a partir da venda, do ciclo do contrato e da venda do PDV.
 *
 *   preview → lê a origem no servidor (mesmo leitor da emissão), monta o rascunho do modelo (`buildOriginDraft`) e calcula
 *             pela prévia da C5: devolve os impostos por item com a fonte, avisos e o `previewHash`. Nada é gravado.
 *   issue   → a emissão da D4 (`FiscalIssuanceService.issue`, com o mesmo leitor e o compositor `withOriginDrafts`):
 *             confere o `previewHash` (senão 409 FISCAL_PREVIEW_STALE), "uma nota viva por origem e modelo", idempotência.
 *             Depois grava o vínculo nota ↔ origem ↔ parcelas (`fiscal_document_origins`), idempotente.
 *   list    → as notas da origem (todas as tentativas) e a viva, para a venda mostrar a nota e o estado.
 *
 * "Só os seus" (R-F4-01): quem tem `fiscal` só dos seus emite e vê só a nota de operação cujo DONO é ele (o dono da venda,
 * do contrato ou do espelho do PDV) — conferido aqui na prévia e de novo pela D4 na emissão. Estabelecimento: o informado
 * ou a matriz. Nenhuma emissão automática aqui (H2).
 */

import { approximateTaxNotice } from '../approximate-taxes/index.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { originPriceOf } from '../issuance/tax-composer.js';
import { toFiscalDocumentView } from '../issuance/issuance.service.js';
import { buyerRefusalFor, issueBuyers, readIssueBuyer } from '../issuance/issue-buyer.js';
import { issueDayOf } from '../issuance/issue-day.js';
import { assertSaleNotMarked, saleMarks } from '../issuance/sale-mark.js';
import { isLiveFiscalStatus } from '../issuance/state-machine.js';
import { paymentIntegrationNotice } from '../payment-integration/index.js';
import { gateTaxpayerOf, productionReleaseGates, screenRelease, screeningOf } from '../release-gates/index.js';
import { allowedOriginTypes, buildOriginDraft, originPayloadOf } from './origin-composer.js';
import { linkFromPayload } from './origin-links.repository.js';
import { FiscalOriginError, ORIGIN_DOCUMENT_TYPES, groupOfType } from './origin.types.js';
import { hiddenRecord } from '../../access-control/record-access.js';

import type { FiscalIssuanceBackend, FiscalOriginKey } from '../issuance/fiscal-document.repository.js';
import type {
  FiscalActorContext, FiscalDocumentType, FiscalDocumentV2, FiscalOriginReader, FiscalOriginSnapshot, FiscalScope,
} from '../issuance/fiscal-document.types.js';
import type { FiscalIssueInput, FiscalIssueResult } from '../issuance/issuance.service.js';
import type { IssueBuyerReader } from '../issuance/issue-buyer.js';
import type { SaleMarkReader } from '../issuance/sale-mark.js';
import type { FiscalPreview, FiscalPreviewService } from '../tax-engine/preview.service.js';
import type { OriginDraftDependencies } from './origin-composer.js';
import type { FiscalOriginLinkRepository } from './origin-links.repository.js';
import type { FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { OriginDocumentType, OriginFiscalPayload, OriginItemGroup } from './origin.types.js';

export type SalesOriginRef = { kind: 'venda' | 'contrato_ciclo' | 'pdv'; id: string };

/**
 * F4-SRV-TELAS (D): quem vai atender a nota — o emissor que o roteador da D5 escolheria para o modelo no estabelecimento
 * (perfil vigente, ponte da Focus por modelo) e o ambiente. Só descreve: não decifra credencial nem fala com o emissor.
 */
export interface OriginIssuerView {
  id: FiscalProviderId;
  label: string;
  environment: FiscalEnvironment;
  simulated: boolean;
  /** O emissor escolhido está ligado e oferece o modelo; a conexão da empresa é conferida na emissão. */
  available: boolean;
  message: string | null;
}

export type OriginIssuerDescriber = (scope: FiscalScope, input: { type: OriginDocumentType; establishmentId: string }) => Promise<OriginIssuerView | null>;

export interface OriginFiscalServiceDependencies<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  /** O MESMO leitor ligado na emissão (despachante da junção). */
  origins: FiscalOriginReader;
  drafts: OriginDraftDependencies & {
    /** Matriz da empresa (estabelecimento padrão); `null` = sem matriz cadastrada. */
    headOffice(scope: FiscalScope): Promise<{ id: string } | null>;
  };
  preview: Pick<FiscalPreviewService, 'preview'>;
  issuance: {
    issue(ctx: FiscalActorContext, input: FiscalIssueInput): Promise<FiscalIssueResult>;
    /** O dia de emissão da nota que a confirmação reenviaria com a mesma referência; ausente ou `null` = a nota sairia hoje. */
    resentIssueDay?(scope: FiscalScope, key: FiscalOriginKey, previewHash: string): Promise<string | null>;
  };
  links: FiscalOriginLinkRepository<Tx>;
  /** R-27-25: o dia em que a nota sairia, para o aviso da trava na prévia. */
  clock: { now: () => Date };
  /** R27: quem compra, para o aviso da venda a órgão público. Padrão: Postgres → o cadastro. */
  buyers?: IssueBuyerReader<Tx>;
  /** PEND-226: a marcação de venda sem nota pelo DZ23. Padrão: Postgres → a tabela. */
  saleMarks?: SaleMarkReader<Tx>;
  logger?: { error(context: Record<string, unknown>, message: string): void };
  /** F4-SRV-TELAS (D): emissor e ambiente da prévia. Ausente: a prévia diz `null` (nunca inventa). */
  issuer?: OriginIssuerDescriber;
}

export interface OriginPreviewResult {
  origin: { kind: SalesOriginRef['kind']; id: string; label: string };
  type: FiscalDocumentType;
  establishmentId: string;
  /** F4-SRV-TELAS (D): o estabelecimento que emite (nome e CNPJ para a confirmação). */
  establishment: { id: string; name: string; cnpj: string } | null;
  /** F4-SRV-TELAS (D): ambiente em que a nota vai sair (`null` = não dá para saber sem o emissor). */
  environment: FiscalEnvironment | null;
  /** F4-SRV-TELAS (D): emissor que vai atender, já pela escolha do estabelecimento e do modelo. */
  issuer: OriginIssuerView | null;
  factDate: string;
  previewHash: string;
  /** A trava da Reforma vai recusar (o motivo é o primeiro aviso); ausente = não trava. A tela não oferece a confirmação. */
  blocked?: true;
  recipient: { partyId: string | null; name: string | null; identified: boolean };
  installments: OriginFiscalPayload['installments'];
  serviceCompetenceDate: string | null;
  preview: Pick<FiscalPreview, 'model' | 'purpose' | 'rules' | 'warnings'> & {
    totals: FiscalPreview['result']['totals'];
    /** Itens da prévia com a descrição da linha da operação (F4-SRV-TELAS, D). */
    items: Array<FiscalPreview['items'][number] & { description: string | null }>;
  };
}

/**
 * F4-SRV-TELAS (E): o que a operação tem para emitir, por GRUPO de itens (produto → NF-e/NFC-e; serviço → NFS-e). Cada
 * grupo tem no máximo UMA nota viva (qualquer modelo do grupo): a tela oferece a emissão só do grupo sem nota.
 */
export interface OriginItemGroupView {
  group: OriginItemGroup;
  /** Modelos que servem a este grupo nesta origem (o primeiro é o usual). */
  types: OriginDocumentType[];
  itemCount: number;
  items: Array<{ itemId: string; description: string }>;
  live: FiscalDocumentV2 | null;
}

export interface OriginDocuments {
  documents: FiscalDocumentV2[];
  /** As notas vivas da origem (no máximo uma por grupo de itens; vazia = nenhuma). */
  live: FiscalDocumentV2[];
  /** Grupos de itens da operação e a nota viva de cada um; vazio quando a operação não pode ser lida agora (ex.: não confirmada). */
  groups: OriginItemGroupView[];
}

export class OriginFiscalService<Tx = unknown> {
  constructor(private readonly deps: OriginFiscalServiceDependencies<Tx>) {}

  private async establishmentFor(scope: FiscalScope, establishmentId: string | undefined): Promise<string> {
    if (establishmentId) return establishmentId.toLowerCase();
    const head = await this.deps.drafts.headOffice(scope);
    if (!head) throw new FiscalOriginError('FISCAL_ORIGIN_ESTABLISHMENT_REQUIRED');
    return head.id.toLowerCase();
  }

  private assertType(type: string): asserts type is FiscalDocumentType {
    if (!(ORIGIN_DOCUMENT_TYPES as readonly string[]).includes(type)) {
      throw new FiscalOriginError('FISCAL_ORIGIN_MODEL_MISMATCH', 'Venda, contrato e PDV emitem NF-e, NFC-e, NFS-e ou NFS-e Nacional.', { type });
    }
  }

  private assertOwner(ctx: FiscalActorContext, origin: FiscalOriginSnapshot): void {
    if (ctx.ownOnly && origin.ownerUserId !== ctx.actorId) {
      throw hiddenRecord(new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND'), { code: 'ACCESS_OWN_ONLY', resource: 'fiscal', action: 'create' });
    }
  }

  async preview(ctx: FiscalActorContext, origin: SalesOriginRef, input: { type: string; establishmentId?: string }): Promise<OriginPreviewResult> {
    this.assertType(input.type);
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const establishmentId = await this.establishmentFor(scope, input.establishmentId);
    const { snapshot, buyer } = await this.deps.backend.transaction(scope, async (tx) => {
      const read = await this.deps.origins.read(tx, scope, origin, { actorId: ctx.actorId, ownOnly: ctx.ownOnly, reachesParty: ctx.reachesParty });
      this.assertOwner(ctx, read);
      await assertSaleNotMarked(this.deps.saleMarks ?? saleMarks, tx, scope, read, ctx);
      return { snapshot: read, buyer: await readIssueBuyer(this.deps.buyers ?? issueBuyers, productionReleaseGates.startsOn, tx, scope, read, input.type) };
    });
    const establishment = await this.deps.drafts.establishment(scope, establishmentId);
    const issuedOn = issueDayOf(this.deps.clock.now(), establishment?.timeZone);
    const asked = { origin: snapshot, timeZone: establishment?.timeZone };
    const draft = await buildOriginDraft(this.deps.drafts, scope, snapshot, input.type, establishmentId);
    const issuer = await this.describeIssuer(scope, input.type as OriginDocumentType, establishmentId);
    const preview = await this.deps.preview.preview(scope, {
      establishmentId, model: input.type as OriginDocumentType, purpose: 'normal', factDate: snapshot.factDate, draft, ...originPriceOf(snapshot),
    }).catch((error: unknown) => {
      // JUNCAO-R27-W1: sem isto a pessoa seria mandada cadastrar regra para uma nota que a trava recusa de qualquer jeito. FIX-R27-W1: só no
      // lugar de uma recusa de negócio (4xx); falha passageira (banco, rede) sobe como ela é, para a pessoa tentar de novo e o log mostrar.
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) {
        screenRelease(productionReleaseGates, { ...asked, issuedOn, model: input.type as OriginDocumentType, purpose: 'normal',
          ...(issuer ? { environment: issuer.environment } : {}) });
      }
      throw error;
    });
    // R27-A1: nota que a trava vai recusar avisa já na prévia, antes do botão de confirmar.
    const taxpayer = gateTaxpayerOf(preview.input.emitter.profile);
    const environment = issuer?.environment ?? preview.input.emitter.profile.emissionEnvironment;
    const screen = (day: string) => productionReleaseGates.screen(screeningOf({ ...asked, issuedOn: day, model: input.type as OriginDocumentType, purpose: 'normal', taxpayer, environment }));
    let release = screen(issuedOn);
    if (!release.open) {
      const resent = await this.deps.issuance.resentIssueDay?.(scope, { originKind: origin.kind, originId: snapshot.id, type: input.type as OriginDocumentType, purpose: 'normal' }, preview.previewHash);
      if (resent) release = screen(resent);
    }
    const notices = [release.open ? null : release, buyerRefusalFor(buyer, taxpayer)].flatMap((notice) => (notice ? [`${notice.message} ${notice.nextStep}`] : []));
    const payload = originPayloadOf(snapshot);
    const integration = paymentIntegrationNotice({ uf: establishment?.uf ?? null, model: input.type, crt: preview.input.emitter.profile.crt, issuedOn,
      payments: payload.installments.map(({ dueDate }, index) => ({ method: payload.paymentMethods?.[index], integrated: Boolean(payload.paymentIntegrations?.[index]),
        approvedWithoutAcquirer: payload.approvedWithoutAcquirer?.[index] ?? false, later: dueDate > issuedOn })) });
    const taxes = approximateTaxNotice(this.deps.drafts.approximateTaxes ?? new Map(), { uf: establishment?.uf ?? null, issuedOn, model: input.type, purpose: 'normal',
      crt: preview.input.emitter.profile.crt, finalConsumer: draft.recipient.finalConsumer,
      items: draft.items.map((item) => ({ ncm: item.ncm ?? null, nbs: item.nbs ?? null, origin: item.origin ?? null })) });
    const descriptions = new Map(payload.items.map((item) => [item.itemId, item.description]));
    return {
      origin: { kind: origin.kind, id: snapshot.id, label: payload.label },
      type: input.type,
      establishmentId,
      establishment: establishment ? { id: establishment.id, name: establishment.name, cnpj: establishment.cnpj } : null,
      environment: issuer?.environment ?? null,
      issuer,
      factDate: snapshot.factDate,
      previewHash: preview.previewHash,
      ...(notices.length > 0 ? { blocked: true as const } : {}),
      recipient: { partyId: payload.recipient?.partyId ?? null, name: payload.recipient?.name ?? null, identified: payload.recipient !== null },
      installments: payload.installments,
      serviceCompetenceDate: payload.serviceCompetenceDate,
      preview: {
        model: preview.model, purpose: preview.purpose, rules: preview.rules,
        warnings: [...notices, ...[integration, taxes].filter((notice) => notice !== null), ...preview.warnings], totals: preview.result.totals,
        items: preview.items.map((item) => ({ ...item, description: descriptions.get(item.itemId) ?? null })),
      },
    };
  }

  /**
   * F4-SRV-TELAS (D): emissor e ambiente da prévia. É informação para a confirmação (a emissão escolhe e confere de novo):
   * se a leitura do perfil falhar, a prévia sai com `null` (nunca inventado) e o erro vai para o log.
   */
  private async describeIssuer(scope: FiscalScope, type: OriginDocumentType, establishmentId: string): Promise<OriginIssuerView | null> {
    if (!this.deps.issuer) return null;
    try {
      return await this.deps.issuer(scope, { type, establishmentId });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.origin_issuer_unavailable', code: (error as { code?: string }).code ?? null },
        'emissor da prévia não descrito agora; a prévia segue sem ele e a emissão confere de novo');
      return null;
    }
  }

  /**
   * F4-SRV-TELAS (E): a nota viva do MESMO grupo de itens (outro modelo) desta origem — NFS-e municipal × NFS-e Nacional,
   * NFC-e × NF-e. O índice do banco (20261210001250) garante o mesmo numa corrida.
   */
  private async assertGroupFree(ctx: FiscalActorContext, scope: FiscalScope, origin: SalesOriginRef, type: OriginDocumentType): Promise<void> {
    const group = groupOfType(type);
    const live = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.deps.backend.repository.list(tx, scope, { search: origin.id, limit: 100 }, ctx.ownOnly ? ctx.actorId : undefined);
      return found.rows.find((row) => row.origin.kind === origin.kind && row.origin.id === origin.id && row.purpose === 'normal'
        && isLiveFiscalStatus(row.status) && (ORIGIN_DOCUMENT_TYPES as readonly string[]).includes(row.type) && groupOfType(row.type as OriginDocumentType) === group);
    });
    if (live && live.type !== type) {
      throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', `Os ${group === 'produto' ? 'produtos' : 'serviços'} desta operação já têm uma nota `
        + 'em andamento ou autorizada em outro modelo. Abra a nota existente; para emitir em outro modelo, cancele a atual primeiro.', { documentId: live.id });
    }
  }

  async issue(ctx: FiscalActorContext, origin: SalesOriginRef, input: { type: string; previewHash: string; idempotencyKey: string; establishmentId?: string }):
    Promise<FiscalIssueResult> {
    this.assertType(input.type);
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const establishmentId = await this.establishmentFor(scope, input.establishmentId);
    await this.assertGroupFree(ctx, scope, origin, input.type as OriginDocumentType);
    const result = await this.deps.issuance.issue(ctx, {
      origin: { kind: origin.kind, id: origin.id }, type: input.type, establishmentId, previewHash: input.previewHash, idempotencyKey: input.idempotencyKey,
    });
    await this.link(ctx, origin, result.document);
    return result;
  }

  /**
   * Vínculo nota ↔ origem ↔ parcelas; falha aqui não desfaz a nota (a listagem da origem refaz o que faltar). A TRAVA da
   * venda não depende dele (F4-FIX-DS-C, C-01): a reserva da nota é gravada pela D4 noutra transação, então o guarda do
   * banco e a porta `SaleFiscalView` acham a nota também pela origem (ciclo do contrato pela cobrança; PDV pela marca do
   * espelho) — sem janela entre a nota e o vínculo.
   */
  private async link(ctx: FiscalActorContext, origin: SalesOriginRef, document: FiscalDocumentV2): Promise<void> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    try {
      await this.deps.backend.transaction(scope, async (tx) => {
        if (await this.deps.links.findByDocument(tx, scope, document.id)) return;
        const snapshot = await this.deps.origins.read(tx, scope, { kind: document.origin.kind, id: document.origin.id }, { actorId: ctx.actorId });
        await this.deps.links.ensure(tx, scope, linkFromPayload(document.id, origin, originPayloadOf(snapshot), ctx.actorId));
      });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.origin_link_failed', documentId: document.id, code: (error as { code?: string }).code ?? null },
        'vínculo nota ↔ origem não gravado agora; a listagem da origem tenta de novo');
    }
  }

  /** Notas da origem (todas as tentativas, mais nova primeiro) e as vivas. "Só os seus" filtra pelo dono da operação. */
  async list(ctx: FiscalActorContext, origin: SalesOriginRef): Promise<OriginDocuments> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const rows = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.deps.backend.repository.list(tx, scope, { search: origin.id, limit: 100 }, ctx.ownOnly ? ctx.actorId : undefined);
      return found.rows.filter((row) => row.origin.kind === origin.kind && row.origin.id === origin.id);
    });
    const documents = rows.map(toFiscalDocumentView).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.attempt - a.attempt));
    for (const document of documents) await this.link(ctx, origin, document);
    const live = documents.filter((document) => isLiveFiscalStatus(document.status));
    return { documents, live, groups: await this.groupsOf(ctx, origin, live) };
  }

  /** F4-SRV-TELAS (E): grupos de itens da operação e a nota viva de cada um; operação que não se lê agora → []. */
  private async groupsOf(ctx: FiscalActorContext, origin: SalesOriginRef, live: readonly FiscalDocumentV2[]): Promise<OriginItemGroupView[]> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    let payload: OriginFiscalPayload;
    try {
      payload = originPayloadOf(await this.deps.backend.transaction(scope, (tx) => this.deps.origins.read(tx, scope, origin, { actorId: ctx.actorId, ownOnly: ctx.ownOnly, reachesParty: ctx.reachesParty })));
    } catch (error) {
      if (error instanceof FiscalOriginError || error instanceof FiscalIssuanceError) return [];
      throw error;
    }
    const allowed = allowedOriginTypes(origin.kind, payload);
    return (['produto', 'servico'] as const).flatMap((group): OriginItemGroupView[] => {
      const items = payload.items.filter((item) => item.group === group);
      if (items.length === 0) return [];
      const types = allowed.filter((type) => groupOfType(type) === group);
      return [{
        group, types, itemCount: items.length, items: items.map((item) => ({ itemId: item.itemId, description: item.description })),
        live: live.find((document) => document.purpose === 'normal' && (types as readonly string[]).includes(document.type)) ?? null,
      }];
    });
  }
}
