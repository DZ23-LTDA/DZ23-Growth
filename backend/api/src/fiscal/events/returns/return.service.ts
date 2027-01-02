/**
 * F4-E4 (REQ-F4-009, REQ-F4-050): devolução total ou parcial, por item e quantidade, de uma NF-e/NFC-e autorizada do DZ23
 * ou de uma NF-e recebida (F1) com chave.
 *
 *   prévia  → lê a original (itens faturados), confere linhas e saldo, data do fato = hoje no fuso do estabelecimento (fato
 *             gerador da devolução), escolhe a regra de operação "Devolução" do sentido certo (venda → entrada; compra →
 *             saída), calcula pela C5 (impostos na data da devolução; IBS/CBS com as regras da data da original) e diz se o
 *             emissor oferece a devolução no modelo (com o motivo quando não);
 *   emitir  → mesma conta (prévia velha → 409 FISCAL_PREVIEW_STALE, nada gravado), emissor sem a finalidade → 409, grava o
 *             pedido (chave de idempotência; mesma chave + mesmo pedido = o mesmo) e chama a emissão da D4 com a origem
 *             `devolucao` = pedido. A D4 faz o resto (reserva, cota, provedor, prova, trilha, "só os seus").
 *
 *   guardar → (R27) a trava da Reforma recusou a nota de uma devolução de VENDA: o pedido fica gravado, o dinheiro entra no financeiro, a mercadoria vai para
 *             a fila do estoque e só a nota fica pendente (`held-return.ts`). Depois se emite ou se desfaz. Tudo sob a trava da nota original.
 *
 * Depois de autorizada, a devolução de venda avisa a F3 pela `FinanceReturnPort` (H4) — `returnFinanceEffects`, ligado no
 * serviço de emissão. Efeito em estoque é da F5 (só o evento contábil, H3).
 */

import { fiscalFactDate } from '../../../../../shared/src/fiscal-dates.js';
import { deterministicUuid } from '../../../../../shared/src/deterministic-id.js';
import { FiscalIssuanceError } from '../../issuance/fiscal-document.types.js';
import { idempotencyKeyHash, sha256Hex } from '../../issuance/reference.js';
import { isLiveFiscalStatus } from '../../issuance/state-machine.js';
import { collectedTaxesOf, payableOf } from '../../price-composition/index.js';
import { generatesFinancialEffect } from '../../issuance/financial-effects.js';
import { isProviderError } from '../../providers/index.js';
import { FiscalReleaseBlockedError, gateFactDateOf, gateTaxpayerOf, productionReleaseGates } from '../../release-gates/index.js';
import { RETURN_ROUNDING_CENTS } from '../../tax-engine/calculate.js';
import { canonicalJson } from '../../tax-engine/calculation.repository.js';
import { ORIGINAL_NOTE_RULE_PREFIX } from '../../tax-engine/calculation.types.js';
import { heldMoneyEntered, heldMoneyReference, heldReturnNotice, heldReturnTask, heldReturnView, sameReturnKey } from './held-return.js';
import { draftOfRequest } from './return-origin.js';
import { assertOriginalDocument, loadReceivedOriginal } from './return-originals.js';
import { assertReturnLines, assertWithinInvoiced, quantityUnits, resolveFinalityRule, returnBalance, formatUnits } from './return-rules.js';
import { FiscalReturnError } from './return.types.js';

import type { FiscalIssuanceBackend } from '../../issuance/fiscal-document.repository.js';
import type { FiscalActorContext, FiscalDocumentV2, FiscalProviderResolver, FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { FiscalIssuanceService } from '../../issuance/issuance.service.js';
import type { OriginDraftDependencies } from '../../origins/origin-composer.js';
import type { FiscalEnvironment, ProviderFinality } from '../../providers/index.js';
import type { GateAnswer, GateScreening } from '../../release-gates/index.js';
import type { FiscalPreview, FiscalPreviewService } from '../../tax-engine/preview.service.js';
import type { EmittedReturnOriginals, ReceivedReturnSource } from './return-originals.js';
import type { ReturnBalanceLine } from './return-rules.js';
import type {
  ComplementaryInput,
  FiscalReturnBackend,
  HeldReturnEffectsPort,
  HeldReturnView,
  RelatedReturnView,
  ReturnHold,
  ReturnLine,
  ReturnOriginal,
  ReturnOriginalRef,
  ReturnRequestKind,
  ReturnRequestRow,
  ReturnedLine,
} from './return.types.js';

export const FISCAL_RETURN_REQUEST_ID_INFO = 'dz23:fiscal-return-request:v1';

export interface FiscalReturnServiceDeps {
  backend: FiscalReturnBackend<unknown>;
  documents: FiscalIssuanceBackend<unknown>;
  originals: EmittedReturnOriginals;
  /** Notas recebidas (F1) com o XML guardado (G1). Sem ela, a devolução de nota recebida responde 404. */
  received?: ReceivedReturnSource;
  /** Estabelecimento (fuso e UF) e regras de operação vigentes (C2): as mesmas peças da H1. */
  drafts: OriginDraftDependencies;
  preview: Pick<FiscalPreviewService, 'preview'>;
  issuance: Pick<FiscalIssuanceService, 'issue'>;
  providers: FiscalProviderResolver;
  /** Financeiro e estoque da devolução guardada. Sem ele nada é guardado (503): dinheiro que não entrou não é dito como entrado. */
  effects?: HeldReturnEffectsPort<unknown>;
  clock: { now(): Date };
}

export interface FiscalCapabilityView {
  available: boolean;
  reason: string | null;
}

export interface ReturnRequestBaseView {
  previewHash: string;
  factDate: string;
  original: { source: ReturnOriginal['source']; documentId: string | null; receivedId: string | null; accessKey: string; model: ReturnOriginal['model'] };
  establishmentId: string;
  operationRule: { id: string; name: string; version: number };
  preview: FiscalPreview;
  capability: FiscalCapabilityView;
  consequences: string[];
  /** A trava da Reforma vai recusar (o motivo é o primeiro aviso); ausente = não trava. A tela não oferece a confirmação. */
  blocked?: true;
}

export interface ReturnPreviewView extends ReturnRequestBaseView {
  items: Array<{ itemId: string; description: string; invoicedQuantity: string; alreadyReturned: string; available: string; quantity: string; unitCents: number; grossCents: number }>;
  /**
   * R-R27-B6-05: com esta devolução a nota volta inteira, e a soma das notas de devolução não é o que o cliente pagou. `rounding`: só
   * centavos de arredondamento; senão, o imposto mudou entre a venda e a devolução. Ausente: soma igual, ou ainda sobra o que devolver.
   */
  /** Desconto lançado à mão na conta da venda que nenhuma devolução declarou: a pessoa diz quanto é desta. Ausente: nenhum. */
  handDiscountCents?: number;
  /** Devolução guardada que esta prévia vai emitir. */
  held?: HeldReturnView;
  closing?: { paidCents: number; returnedCents: number; rounding: boolean };
}

export type ReturnIssueResult = { request: { id: string; kind: ReturnRequestKind }; document: FiscalDocumentV2; replayed: boolean };

/** Plano do pedido: tudo o que define a nota (o mesmo para a prévia e para a emissão). */
export interface ReturnPlan {
  kind: ReturnRequestKind;
  original: ReturnOriginal;
  lines: ReturnLine[];
  complement: ComplementaryInput | null;
  prior: ReturnedLine[];
  factDate: string;
  /** Hoje no fuso do estabelecimento: o dia em que a nota sairia (R-27-25). */
  issuedOn: string;
  rule: { id: string; name: string; version: number };
  /** O que a pessoa informou que já acertou por fora; ausente = não disse nada. */
  settledByHandCents?: number | undefined;
}

const scopeOf = (ctx: FiscalScope): FiscalScope => ({ tenantId: ctx.tenantId, companyId: ctx.companyId });

/** Peças comuns da devolução e da complementar (prévia, capacidade do emissor, gravação do pedido e emissão). */
export class FiscalReturnCore {
  constructor(protected readonly deps: FiscalReturnServiceDeps) {}

  async loadOriginal(ctx: FiscalActorContext, ref: ReturnOriginalRef): Promise<ReturnOriginal> {
    const scope = scopeOf(ctx);
    if (ref.source === 'recebida') return loadReceivedOriginal(this.deps.received, scope, ref.receivedId, ctx.actorId);
    const loaded = await this.deps.documents.transaction(scope, (tx) => this.deps.originals.load(tx, scope, ref.documentId, ctx.ownOnly ? ctx.actorId : undefined));
    return loaded.original;
  }

  async priorReturned(scope: FiscalScope, original: ReturnOriginal): Promise<ReturnedLine[]> {
    return this.deps.backend.transaction(scope, (tx) => this.deps.backend.requests.liveReturnedLines(tx, scope, { documentId: original.documentId, receivedId: original.receivedId }, null));
  }

  /** Data do fato = hoje no fuso do estabelecimento (nunca antes da data da original). */
  async factDateFor(scope: FiscalScope, original: ReturnOriginal): Promise<{ factDate: string; issuedOn: string; establishment: { uf: string | null; cityIbge: string | null } }> {
    const establishment = await this.deps.drafts.establishment(scope, original.establishmentId);
    if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
    const today = fiscalFactDate({ kind: 'nfe', issuedAt: this.deps.clock.now(), timeZone: establishment.timeZone });
    return { factDate: today < original.factDate ? original.factDate : today, issuedOn: today, establishment: { uf: establishment.uf, cityIbge: establishment.cityIbge } };
  }

  async ruleFor(scope: FiscalScope, input: { purpose: 'devolucao' | 'complementar'; original: ReturnOriginal; factDate: string; establishmentUf: string | null;
    requestedId?: string | null }) {
    const rules = await this.deps.drafts.operationRules(scope, input.factDate);
    const direction = input.purpose === 'devolucao' && input.original.source === 'emitida' ? 'entrada' : 'saida';
    return resolveFinalityRule(rules, { purpose: input.purpose, direction, recipientUf: input.original.recipient.uf, establishmentUf: input.establishmentUf,
      requestedId: input.requestedId ?? null });
  }

  async calculate(scope: FiscalScope, plan: ReturnPlan): Promise<FiscalPreview> {
    const draft = draftOfRequest({ kind: plan.kind, original: plan.original, lines: plan.lines, complement: plan.complement, operationRuleId: plan.rule.id,
      factDate: plan.factDate }, plan.prior);
    return this.deps.preview.preview(scope, { establishmentId: plan.original.establishmentId, model: 'nfe', purpose: plan.kind, factDate: plan.factDate, draft });
  }

  /** O emissor que atende NF-e neste estabelecimento emite esta finalidade? (nunca lança: sem conexão = indisponível com o motivo) */
  async capability(scope: FiscalScope, establishmentId: string, cityIbge: string | null, finality: ProviderFinality): Promise<{ view: FiscalCapabilityView; environment: FiscalEnvironment | null }> {
    const what = finality === 'devolucao' ? 'NF-e de devolução' : 'NF-e complementar';
    let environment: FiscalEnvironment | null = null;
    const answer = (view: FiscalCapabilityView) => ({ view, environment });
    try {
      const resolved = await this.deps.providers.forIssue(scope, { type: 'nfe', establishmentId, cityIbge });
      environment = resolved.environment;
      const model = resolved.client.capabilities().byModel.nfe;
      if (model?.finalities?.includes(finality)) return answer({ available: true, reason: null });
      return answer({ available: false, reason: model?.unavailableFinalities?.[finality] ?? `O emissor fiscal desta empresa não informa que emite ${what}. Nada é enviado.` });
    } catch (error) {
      if (isProviderError(error) || error instanceof Error) return answer({ available: false, reason: error.message });
      return answer({ available: false, reason: `O emissor fiscal não respondeu sobre ${what}.` });
    }
  }

  /** O que a trava da Reforma pergunta sobre este pedido (os mesmos dados que a emissão lê depois na origem). */
  private releaseOf(plan: ReturnPlan, preview: FiscalPreview, environment: FiscalEnvironment | null) {
    const { profile } = preview.input.emitter;
    const question = {
      factDate: gateFactDateOf({ kind: plan.kind, factDate: plan.factDate, payload: { fiscal: { originalFactDate: plan.original.factDate } } }),
      issuedOn: plan.issuedOn, model: 'nfe' as const, purpose: plan.kind, taxpayer: gateTaxpayerOf(profile), environment: environment ?? profile.emissionEnvironment,
    };
    return { question, answer: productionReleaseGates.screen(question) };
  }

  baseView(plan: ReturnPlan, calculated: FiscalPreview, capability: Awaited<ReturnType<FiscalReturnCore['capability']>>, consequences: string[]): ReturnRequestBaseView {
    // R-27-25: a nota que a trava vai recusar avisa já na prévia.
    const release = this.releaseOf(plan, calculated, capability.environment).answer;
    const preview = release.open ? calculated : { ...calculated, warnings: [`${release.message} ${release.nextStep}`, ...calculated.warnings] };
    return {
      previewHash: preview.previewHash, factDate: plan.factDate,
      original: { source: plan.original.source, documentId: plan.original.documentId, receivedId: plan.original.receivedId, accessKey: plan.original.accessKey,
        model: plan.original.model },
      establishmentId: plan.original.establishmentId, operationRule: plan.rule, preview, capability: capability.view, consequences, ...(release.open ? {} : { blocked: true as const }),
    };
  }

  /**
   * Mesma chave já usada: o mesmo pedido (mesmo hash) volta pela emissão da D4 (que devolve a mesma nota, sem reenviar);
   * outro pedido → 409. Chave nova → null (quem chama planeja e emite).
   */
  async replayByKey(ctx: FiscalActorContext, kind: ReturnRequestKind, input: { previewHash: string; idempotencyKey: string; requestBody: Record<string, unknown> }):
    Promise<{ keyHash: string; requestHash: string; replay: ReturnIssueResult | null }> {
    const scope = scopeOf(ctx);
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 16 || input.idempotencyKey.length > 128) {
      throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT', 'Chave de envio inválida: use de 16 a 128 caracteres.');
    }
    const keyHash = idempotencyKeyHash(input.idempotencyKey);
    const requestHash = sha256Hex(canonicalJson({ operation: `fiscal-${kind}`, ...input.requestBody, previewHash: input.previewHash }));
    const existing = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.requests.findByKey(tx, scope, keyHash));
    if (!existing) return { keyHash, requestHash, replay: null };
    if (existing.requestHash !== requestHash || existing.kind !== kind) throw new FiscalReturnError('FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
    if (ctx.ownOnly && existing.ownerUserId !== ctx.actorId) throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
    return { keyHash, requestHash, replay: await this.issueRequest(ctx, existing, input) };
  }

  /** Confere prévia e emissor, grava o pedido (idempotente) e emite pela D4 com a origem = pedido. */
  async issuePlan(ctx: FiscalActorContext, plan: ReturnPlan, input: { previewHash: string; idempotencyKey: string; keyHash: string; requestHash: string },
    establishment: { cityIbge: string | null }): Promise<ReturnIssueResult> {
    const scope = scopeOf(ctx);
    const { keyHash, requestHash } = input;
    const preview = await this.calculate(scope, plan);
    if (preview.previewHash !== input.previewHash) throw new FiscalIssuanceError('FISCAL_PREVIEW_STALE');
    // FIX-R27-W1: a emissão recusaria do mesmo jeito, mas depois de gravar o pedido; recusado aqui, não sobra pedido sem nota na lista.
    const { view: capability, environment } = await this.capability(scope, plan.original.establishmentId, establishment.cityIbge, plan.kind);
    const release = this.releaseOf(plan, preview, environment);
    const amountCents = payableOf(preview.result.totals);
    const sale = plan.kind === 'devolucao' && plan.original.documentId !== null;
    if (plan.settledByHandCents !== undefined && (!sale || plan.settledByHandCents < 0 || plan.settledByHandCents > amountCents)) throw new FiscalReturnError('FISCAL_RETURN_HAND_SETTLEMENT_INVALID');
    if (!release.answer.open && !sale) throw await this.holdRefused(ctx, plan, preview, release.answer, release.question);
    if (release.answer.open && !capability.available) throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', capability.reason ?? undefined);
    const row: ReturnRequestRow = {
      id: deterministicUuid(FISCAL_RETURN_REQUEST_ID_INFO, [scope.companyId, keyHash]), tenantId: scope.tenantId, companyId: scope.companyId,
      kind: plan.kind, source: plan.original.source, originalDocumentId: plan.original.documentId, originalReceivedId: plan.original.receivedId,
      originalAccessKey: plan.original.accessKey, establishmentId: plan.original.establishmentId, factDate: plan.factDate, operationRuleId: plan.rule.id,
      ownerUserId: plan.original.ownerUserId, original: plan.original, lines: plan.lines, complement: plan.complement, settledByHandCents: plan.settledByHandCents ?? 0, keyHash, requestHash,
      createdBy: ctx.actorId, createdAt: this.deps.clock.now().toISOString(),
    };
    if (!release.answer.open) throw await this.holdReturn(ctx, plan, preview, row, release.answer, release.question);
    const request = await this.deps.backend.transaction(scope, async (tx) => {
      if (sale && generatesFinancialEffect(environment)) await this.assertHandDiscount(tx, scope, plan);
      if (await this.deps.backend.requests.insert(tx, row)) {
        await ctx.audit({
          action: `fiscal.${plan.kind}.request`, resource: 'fiscal_document', recordId: plan.original.documentId ?? row.id,
          summary: plan.kind === 'devolucao' ? `Devolução pedida (${row.lines.length} item(ns)).` : 'Nota complementar pedida.',
          after: { requestId: row.id, source: row.source, originalAccessKey: row.originalAccessKey, lines: row.lines, complement: row.complement,
            operationRuleId: row.operationRuleId, factDate: row.factDate, settledByHandCents: row.settledByHandCents },
        }, tx);
        return row;
      }
      const concurrent = await this.deps.backend.requests.findByKey(tx, scope, keyHash);
      if (!concurrent || concurrent.requestHash !== requestHash) throw new FiscalReturnError('FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
      return concurrent;
    });
    return this.issueByOrigin(ctx, request, input);
  }

  private async issueByOrigin(ctx: FiscalActorContext, row: ReturnRequestRow, input: { previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
    const issued = await this.deps.issuance.issue(ctx, {
      origin: { kind: row.kind, id: row.id }, type: 'nfe', establishmentId: row.establishmentId, previewHash: input.previewHash, idempotencyKey: input.idempotencyKey,
    });
    return { request: { id: row.id, kind: row.kind }, document: issued.document, replayed: issued.replayed };
  }

  /** O pedido gravado de uma devolução guardada, com a conta de AGORA (a data do fato é a do dia em que ela foi guardada). */
  protected async heldPlan(scope: FiscalScope, row: ReturnRequestRow) {
    const establishment = await this.deps.drafts.establishment(scope, row.establishmentId);
    if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
    const rule = (await this.deps.drafts.operationRules(scope, row.factDate)).find((item) => item.id === row.operationRuleId);
    if (!rule) throw new FiscalReturnError('FISCAL_RETURN_OPERATION_RULE_MISSING');
    const prior = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.requests.liveReturnedLines(tx, scope,
      { documentId: row.originalDocumentId, receivedId: row.originalReceivedId }, row.id));
    const plan: ReturnPlan = { kind: row.kind, original: row.original, lines: row.lines, complement: row.complement, prior, factDate: row.factDate,
      issuedOn: fiscalFactDate({ kind: 'nfe', issuedAt: this.deps.clock.now(), timeZone: establishment.timeZone }), rule: { id: rule.id, name: rule.name, version: rule.version } };
    return { plan, cityIbge: establishment.cityIbge };
  }

  /**
   * Emite a nota de um pedido já gravado. O que está guardado passa pela trava de novo: fechada, responde o mesmo que já foi feito, sem lançar nada.
   */
  protected async issueRequest(ctx: FiscalActorContext, row: ReturnRequestRow, input: { previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
    const scope = scopeOf(ctx);
    const hold = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.requests.findHold(tx, scope, row.id));
    if (hold?.undone) throw new FiscalReturnError('FISCAL_RETURN_HOLD_UNDONE');
    if (hold?.waiting) {
      const { plan, cityIbge } = await this.heldPlan(scope, row);
      const { environment } = await this.capability(scope, row.establishmentId, cityIbge, row.kind);
      const release = this.releaseOf(plan, await this.calculate(scope, plan), environment);
      if (!release.answer.open) {
        throw new FiscalReleaseBlockedError(release.answer, release.question, { taskId: hold.taskId, notice: heldReturnNotice(row.kind, { entered: heldMoneyEntered(hold), repeated: true }),
          held: heldReturnView(row, hold) });
      }
      if (heldMoneyEntered(hold) && environment !== null && !generatesFinancialEffect(environment)) throw new FiscalReturnError('FISCAL_RETURN_HOLD_ENVIRONMENT');
    }
    return this.issueByOrigin(ctx, row, input);
  }

  private effects(): HeldReturnEffectsPort<unknown> {
    if (!this.deps.effects) throw new FiscalReturnError('FISCAL_RETURN_EFFECTS_UNAVAILABLE');
    return this.deps.effects;
  }

  /** Desconto dado à mão na conta da venda que nenhuma devolução da nota declarou ainda. */
  protected async undeclaredHandDiscount(tx: unknown, scope: FiscalScope, originalDocumentId: string): Promise<number> {
    if (!this.deps.effects) return 0;
    const found = await this.deps.effects.handDiscountCents(tx, scope, originalDocumentId);
    if (found <= 0) return 0;
    let declared = 0;
    for (const request of await this.deps.backend.requests.listForOriginal(tx, scope, { documentId: originalDocumentId, receivedId: null })) {
      if (request.settledByHandCents === 0) continue;
      const note = request.latestDocumentId ? await this.deps.documents.repository.findById(tx, scope, request.latestDocumentId) : null;
      if (request.hold?.waiting || (note && isLiveFiscalStatus(note.status))) declared += request.settledByHandCents;
    }
    return Math.max(0, found - declared);
  }

  private async assertHandDiscount(tx: unknown, scope: FiscalScope, plan: ReturnPlan): Promise<void> {
    if (plan.settledByHandCents !== undefined) return;
    const handDiscountCents = await this.undeclaredHandDiscount(tx, scope, plan.original.documentId!);
    if (handDiscountCents > 0) throw new FiscalReturnError('FISCAL_RETURN_HAND_SETTLEMENT_UNCONFIRMED', undefined, { handDiscountCents });
  }

  /**
   * Guarda a devolução de venda que a trava recusou: numa transação, e sob a trava da nota original e da venda, confere de novo situação e saldo, grava o
   * pedido, lança o dinheiro, abre a tarefa e registra na trilha. O mesmo pedido já guardado (outra pessoa, outra aba, repetição) volta como está.
   */
  private async holdReturn(ctx: FiscalActorContext, plan: ReturnPlan, preview: FiscalPreview, row: ReturnRequestRow, answer: Extract<GateAnswer, { open: false }>, question: GateScreening): Promise<FiscalReleaseBlockedError> {
    const scope = scopeOf(ctx);
    const { requests } = this.deps.backend;
    const effects = this.effects();
    const original = { documentId: plan.original.documentId!, receivedId: null };
    const amountCents = payableOf(preview.result.totals);
    const environment = question.environment!;
    const entered = generatesFinancialEffect(environment);
    const kept = await this.deps.backend.transaction(scope, async (tx) => {
      await requests.lockOriginal(tx, scope, original);
      const sameKey = sameReturnKey(original, plan.lines);
      const same = (await requests.listForOriginal(tx, scope, original)).filter((item) => item.hold?.sameKey === sameKey);
      const waiting = same.find((item) => item.hold!.waiting);
      if (waiting) return { row: waiting as ReturnRequestRow, hold: waiting.hold!, repeated: true };
      const status = await requests.originalStatus(tx, scope, original);
      if (status !== 'autorizada') throw new FiscalReturnError('FISCAL_RETURN_NOT_AUTHORIZED', undefined, { status });
      assertWithinInvoiced(plan.original, plan.lines, await requests.liveReturnedLines(tx, scope, original, null));
      if (!await requests.lockSales(tx, scope, { documentId: original.documentId, itemIds: plan.lines.map((line) => line.itemId) })) throw new FiscalReturnError('FISCAL_RETURN_SALE_CANCELLED');
      if (entered) await this.assertHandDiscount(tx, scope, plan);
      if (!await requests.insert(tx, row)) throw new FiscalReturnError('FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
      const task = heldReturnTask(scope, ctx.actorId, plan, amountCents, answer.message, { requestId: row.id, settledByHandCents: row.settledByHandCents, moneyEntered: entered });
      const hold: ReturnHold = { requestId: row.id, sameKey, sequence: same.length, amountCents, environment, taskId: task.id, createdBy: ctx.actorId, createdAt: row.createdAt };
      if (!await requests.insertHold(tx, scope, hold)) throw new FiscalReturnError('FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
      if (entered) {
        const taxes = collectedTaxesOf(preview.result.items);
        await effects.recordReturn(tx, scope, { fiscalDocumentId: heldMoneyReference(scope.companyId, row.id), originalDocumentId: original.documentId, amountCents, factDate: row.factDate,
          ...(taxes.cbsIbsCents + taxes.otherOnTopCents > 0 ? { taxes } : {}), ...(row.settledByHandCents > 0 ? { settledCents: row.settledByHandCents } : {}) });
      }
      await requests.openTask(tx, scope, ctx.actorId, task);
      await ctx.audit({ action: 'fiscal.devolucao.hold', resource: 'fiscal_document', recordId: original.documentId, summary: task.data.title,
        after: { requestId: row.id, taskId: task.id, accessKey: row.originalAccessKey, lines: row.lines, amountCents, settledByHandCents: row.settledByHandCents, environment: hold.environment } }, tx);
      return { row, hold: { ...hold, undone: null, waiting: true }, repeated: false };
    });
    return new FiscalReleaseBlockedError(answer, question, { taskId: kept.hold.taskId,
      notice: heldReturnNotice('devolucao', { entered: heldMoneyEntered(kept.hold), repeated: kept.repeated }), held: heldReturnView(kept.row, kept.hold) });
  }

  /** O pedido de uma devolução guardada, para quem pode ver a nota original ("só os seus": de outra pessoa → 404). */
  protected async heldRequest(tx: unknown, ctx: FiscalActorContext, requestId: string) {
    const scope = scopeOf(ctx);
    const row = await this.deps.backend.requests.findById(tx, scope, requestId);
    const hold = row ? await this.deps.backend.requests.findHold(tx, scope, requestId) : null;
    if (!row || !hold || (ctx.ownOnly && row.ownerUserId !== ctx.actorId)) throw new FiscalReturnError('FISCAL_RETURN_HOLD_NOT_FOUND');
    return { row, hold };
  }

  /** Desiste da devolução guardada: estorna o dinheiro e a mercadoria que já tinham entrado, conclui a tarefa e devolve o saldo da nota. Repetir não repete nada. */
  async undoHeld(ctx: FiscalActorContext, requestId: string, reason: string): Promise<HeldReturnView> {
    const scope = scopeOf(ctx);
    const { requests } = this.deps.backend;
    const effects = this.effects();
    return this.deps.backend.transaction(scope, async (tx) => {
      const { row } = await this.heldRequest(tx, ctx, requestId);
      await requests.lockOriginal(tx, scope, { documentId: row.originalDocumentId, receivedId: null });
      // Lido de novo: quem esperou a trava decide com o que o outro gravou.
      const { hold } = await this.heldRequest(tx, ctx, requestId);
      if (hold.undone) return heldReturnView(row, hold);
      if (!hold.waiting) throw new FiscalReturnError('FISCAL_RETURN_HOLD_HAS_NOTE');
      const undone = { reason, by: ctx.actorId, at: this.deps.clock.now().toISOString() };
      if (!await requests.insertHoldUndo(tx, scope, requestId, undone)) throw new FiscalReturnError('FISCAL_RETURN_HOLD_UNDONE');
      await effects.undoHeld(tx, scope, { requestId, reference: heldMoneyEntered(hold) ? heldMoneyReference(scope.companyId, requestId) : null,
        originalDocumentId: row.originalDocumentId!, cancelledBy: ctx.actorId });
      await requests.closeTask(tx, scope, ctx.actorId, hold.taskId);
      await ctx.audit({ action: 'fiscal.devolucao.hold_undo', resource: 'fiscal_document', recordId: row.originalDocumentId!, summary: 'Devolução guardada desfeita.',
        after: { requestId, reason, amountCents: hold.amountCents, settledByHandCents: row.settledByHandCents } }, tx);
      return heldReturnView(row, { ...hold, undone, waiting: false });
    });
  }

  /** Complementar e devolução de compra: o pedido recusado pela trava não se perde: vira tarefa, com trilha, e o erro diz onde ela está. */
  private async holdRefused(ctx: FiscalActorContext, plan: ReturnPlan, preview: FiscalPreview, answer: Extract<GateAnswer, { open: false }>, question: GateScreening): Promise<FiscalReleaseBlockedError> {
    const scope = scopeOf(ctx);
    const task = heldReturnTask(scope, ctx.actorId, plan, payableOf(preview.result.totals), answer.message);
    await this.deps.backend.transaction(scope, async (tx) => {
      if (!await this.deps.backend.requests.openTask(tx, scope, ctx.actorId, task)) return;
      await ctx.audit({ action: `fiscal.${plan.kind}.hold`, resource: 'fiscal_document', recordId: plan.original.documentId ?? task.id, summary: task.data.title,
        after: { taskId: task.id, accessKey: plan.original.accessKey, lines: plan.lines, complement: plan.complement, amountCents: task.data.amountCents } }, tx);
    });
    return new FiscalReleaseBlockedError(answer, question, { taskId: task.id, notice: heldReturnNotice(plan.kind) });
  }

  /** Devoluções e complementares da nota emitida, com a nota de cada pedido e o saldo por item. */
  async related(ctx: FiscalActorContext, documentId: string): Promise<{ items: RelatedReturnView[]; balance: ReturnBalanceLine[] | null; balanceUnavailable: string | null }> {
    const scope = scopeOf(ctx);
    const listed = await this.deps.documents.transaction(scope, async (tx) => {
      const row = await this.deps.documents.repository.findById(tx, scope, documentId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
      const requests = await this.deps.backend.requests.listForOriginal(tx, scope, { documentId: row.id, receivedId: null });
      const items: RelatedReturnView[] = [];
      for (const request of requests) {
        const doc = request.latestDocumentId ? await this.deps.documents.repository.findById(tx, scope, request.latestDocumentId) : null;
        items.push({
          requestId: request.id, kind: request.kind, factDate: request.factDate, createdAt: request.createdAt, createdBy: request.createdBy,
          lines: request.lines, complement: request.complement, ...(request.hold ? { held: heldReturnView(request, request.hold) } : {}),
          document: doc ? { id: doc.id, status: doc.status, number: doc.number, series: doc.series, accessKey: doc.accessKey, totals: doc.totals, authorizedAt: doc.authorizedAt } : null,
        });
      }
      return { row, requests, items };
    });
    const frozen = listed.requests.find((request) => request.kind === 'devolucao')?.original ?? listed.requests[0]?.original ?? null;
    let original: ReturnOriginal | null = frozen;
    let balanceUnavailable: string | null = null;
    if (!original) {
      try {
        assertOriginalDocument(listed.row);
        original = await this.loadOriginal(ctx, { source: 'emitida', documentId });
      } catch (error) {
        balanceUnavailable = error instanceof Error ? error.message : 'Saldo indisponível.';
      }
    }
    const balance = original ? returnBalance(original, await this.priorReturned(scope, original)) : null;
    return { items: listed.items, balance, balanceUnavailable };
  }
}

const COPIED_LABELS: ReadonlyArray<[label: string, kinds: readonly string[]]> = [['a CBS e o IBS', ['cbs', 'ibs_uf', 'ibs_mun']], ['o ICMS', ['icms', 'icms_difal', 'fcp']],
  ['o PIS e a COFINS', ['pis', 'cofins']]];

/** Quando a nota copia impostos da original, a frase dos impostos diz quais. */
export function taxConsequence(preview: FiscalPreview, recalculated: string, others = 'as regras de hoje'): string {
  const copied = new Set(preview.result.items.flatMap((item) => item.taxes.filter((line) => line.ruleId.startsWith(ORIGINAL_NOTE_RULE_PREFIX)).map((line) => line.taxKind as string)));
  const labels = COPIED_LABELS.filter(([, kinds]) => kinds.some((kind) => copied.has(kind))).map(([label]) => label);
  if (labels.length === 0) return recalculated;
  const list = new Intl.ListFormat('pt-BR').format(labels);
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${labels.length === 1 && labels[0] === 'o ICMS' ? 'copia' : 'copiam'} a base e a alíquota da nota original; os demais impostos seguem ${others}.`;
}

const RETURN_CONSEQUENCES = [
  'Sai uma NF-e de devolução referenciando a chave da nota original; a original continua autorizada.',
  'Os impostos são recalculados pelo DZ23 na data da devolução (IBS/CBS com as regras da data da nota original).',
  'Autorizada a devolução de venda, o financeiro abate o título aberto da venda ou registra o crédito do cliente.',
  'Não dá para desfazer pelo DZ23: uma devolução autorizada só sai do ar pelo cancelamento dela, no prazo legal.',
];

/** A nota está travada: confirmar guarda a devolução. */
const HELD_CONSEQUENCES = [
  'A nota não sai agora. Ao confirmar, a devolução fica guardada, com uma tarefa para decidir com o contador.',
  'O dinheiro entra na hora: o financeiro abate o título aberto da venda ou registra o crédito do cliente.',
  'A mercadoria aparece em Estoque › Devoluções de clientes, para você dizer o que volta à prateleira.',
  'Quando a emissão for liberada, a nota sai daqui, sem lançar o dinheiro de novo. Até lá, dá para desfazer.',
];

export class FiscalReturnService extends FiscalReturnCore {
  private async plan(ctx: FiscalActorContext, ref: ReturnOriginalRef, input: { lines: ReturnLine[]; operationRuleId?: string | null | undefined; settledByHandCents?: number | undefined }) {
    const scope = scopeOf(ctx);
    const original = await this.loadOriginal(ctx, ref);
    assertReturnLines(original, input.lines);
    const lines = input.lines.map((line) => ({ itemId: line.itemId, quantity: formatUnits(quantityUnits(line.quantity)!) }));
    const prior = await this.priorReturned(scope, original);
    try {
      assertWithinInvoiced(original, lines, prior);
    } catch (error) {
      await this.explainHeld(scope, original, lines);
      throw error;
    }
    const { factDate, issuedOn, establishment } = await this.factDateFor(scope, original);
    const rule = await this.ruleFor(scope, { purpose: 'devolucao', original, factDate, establishmentUf: establishment.uf, requestedId: input.operationRuleId ?? null });
    const plan: ReturnPlan = { kind: 'devolucao', original, lines, complement: null, prior, factDate, issuedOn, rule: { id: rule.id, name: rule.name, version: rule.version },
      settledByHandCents: input.settledByHandCents };
    return { plan, establishment };
  }

  /** O pedido não cabe no saldo porque ele mesmo já está guardado: a recusa diz isso, e onde seguir. */
  private async explainHeld(scope: FiscalScope, original: ReturnOriginal, lines: ReturnLine[]): Promise<void> {
    const sameKey = sameReturnKey(original, lines);
    const requests = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.requests.listForOriginal(tx, scope, { documentId: original.documentId, receivedId: original.receivedId }));
    if (requests.some((item) => item.hold?.waiting && item.hold.sameKey === sameKey)) {
      throw new FiscalReturnError('FISCAL_RETURN_EXCEEDS_ORIGINAL', 'Esta devolução já está guardada, com os mesmos itens e quantidades: nada foi lançado de novo. Abra a nota e emita a devolução guardada, ou desfaça.');
    }
  }

  /** Esta devolução fecha a nota de venda? Então a soma das notas vivas com esta tem de dar o que o cliente pagou. */
  private async closingOf(scope: FiscalScope, plan: ReturnPlan, balance: ReturnBalanceLine[], thisCents: number): Promise<ReturnPreviewView['closing']> {
    const { documentId } = plan.original;
    const left = (entry: ReturnBalanceLine) => quantityUnits(entry.available) ?? 0;
    const taken = new Map(plan.lines.map((line) => [line.itemId, quantityUnits(line.quantity)!]));
    if (documentId === null || balance.some((entry) => left(entry) !== (taken.get(entry.itemId) ?? 0))) return undefined;
    const { paidCents, priorCents } = await this.deps.documents.transaction(scope, async (tx) => {
      const { repository } = this.deps.documents;
      const requests = await this.deps.backend.requests.listForOriginal(tx, scope, { documentId, receivedId: null });
      let sum = 0;
      for (const request of requests) {
        if (request.kind !== 'devolucao' || request.latestDocumentId === null) continue;
        const note = await repository.findById(tx, scope, request.latestDocumentId);
        if (note && isLiveFiscalStatus(note.status)) sum += payableOf(note.totals);
      }
      const sold = await repository.findById(tx, scope, documentId);
      return { paidCents: sold ? payableOf(sold.totals) : null, priorCents: sum };
    });
    const returnedCents = priorCents + thisCents;
    if (paidCents === null || paidCents === returnedCents) return undefined;
    return { paidCents, returnedCents, rounding: Math.abs(paidCents - returnedCents) <= RETURN_ROUNDING_CENTS };
  }

  async preview(ctx: FiscalActorContext, ref: ReturnOriginalRef, input: { lines: ReturnLine[]; operationRuleId?: string | null | undefined }): Promise<ReturnPreviewView> {
    const scope = scopeOf(ctx);
    const { plan, establishment } = await this.plan(ctx, ref, input);
    return this.viewOf(scope, plan, establishment.cityIbge);
  }

  private async viewOf(scope: FiscalScope, plan: ReturnPlan, cityIbge: string | null): Promise<ReturnPreviewView> {
    const preview = await this.calculate(scope, plan);
    const capability = await this.capability(scope, plan.original.establishmentId, cityIbge, 'devolucao');
    const balance = returnBalance(plan.original, plan.prior);
    const closing = await this.closingOf(scope, plan, balance, payableOf(preview.result.totals));
    const taxes = taxConsequence(preview, RETURN_CONSEQUENCES[1]!);
    const consequences = plan.original.source === 'recebida'
      ? [RETURN_CONSEQUENCES[0]!, taxes, 'Devolução de compra: o efeito no contas a pagar do fornecedor é conferido no financeiro.', RETURN_CONSEQUENCES[3]!]
      : RETURN_CONSEQUENCES.map((text, index) => (index === 1 ? taxes : text));
    const { documentId } = plan.original;
    // Homologação não mexe no financeiro: nada a perguntar nem a prometer.
    const entersMoney = documentId !== null && generatesFinancialEffect(capability.environment ?? preview.input.emitter.profile.emissionEnvironment);
    const handDiscountCents = !entersMoney ? 0 : await this.deps.backend.transaction(scope, (tx) => this.undeclaredHandDiscount(tx, scope, documentId));
    const view = this.baseView(plan, preview, capability, consequences);
    return {
      ...view, consequences: view.blocked && documentId !== null ? HELD_CONSEQUENCES.map((text, index) => (index === 1 && !entersMoney ? 'Empresa em homologação: nada entra no financeiro.' : text)) : consequences,
      ...(handDiscountCents > 0 ? { handDiscountCents } : {}),
      ...(closing ? { closing } : {}),
      items: plan.lines.map((line) => {
        const item = plan.original.items.find((entry) => entry.itemId === line.itemId)!;
        const saldo = balance.find((entry) => entry.itemId === line.itemId)!;
        const gross = preview.result.items.find((entry) => entry.itemId === line.itemId)?.grossCents ?? 0;
        return { itemId: item.itemId, description: item.description, invoicedQuantity: saldo.invoiced, alreadyReturned: saldo.returned, available: saldo.available,
          quantity: line.quantity, unitCents: item.unitCents, grossCents: gross };
      }),
    };
  }

  /** Prévia da nota de uma devolução guardada: o pedido é o gravado, a conta é a de agora. */
  async previewHeld(ctx: FiscalActorContext, requestId: string): Promise<ReturnPreviewView> {
    const scope = scopeOf(ctx);
    const { row, hold } = await this.deps.backend.transaction(scope, (tx) => this.heldRequest(tx, ctx, requestId));
    if (hold.undone) throw new FiscalReturnError('FISCAL_RETURN_HOLD_UNDONE');
    const { plan, cityIbge } = await this.heldPlan(scope, row);
    const { handDiscountCents: _declared, ...view } = await this.viewOf(scope, plan, cityIbge);
    return { ...view, ...(view.blocked ? {} : { consequences: view.consequences.map((text) => (text === RETURN_CONSEQUENCES[2] ? 'O dinheiro desta devolução já entrou no financeiro: nada é lançado de novo.' : text)) }),
      held: heldReturnView(row, hold) };
  }

  /** Emite a nota de uma devolução guardada. */
  async issueHeld(ctx: FiscalActorContext, requestId: string, input: { previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
    const { row } = await this.deps.backend.transaction(scopeOf(ctx), (tx) => this.heldRequest(tx, ctx, requestId));
    return this.issueRequest(ctx, row, input);
  }

  async issue(ctx: FiscalActorContext, ref: ReturnOriginalRef, input: { lines: ReturnLine[]; operationRuleId?: string | null | undefined; settledByHandCents?: number | undefined; previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
    const body = {
      original: ref.source === 'emitida' ? { source: 'emitida', id: ref.documentId.toLowerCase() } : { source: 'recebida', id: ref.receivedId.toLowerCase() },
      lines: (Array.isArray(input.lines) ? input.lines : []).map((line) => {
        const units = quantityUnits(line?.quantity);
        return { itemId: String(line?.itemId), quantity: units === null ? String(line?.quantity) : formatUnits(units) };
      }).sort((a, b) => a.itemId.localeCompare(b.itemId)),
      operationRuleId: input.operationRuleId?.toLowerCase() ?? null,
      ...(input.settledByHandCents === undefined ? {} : { settledByHandCents: input.settledByHandCents }),
    };
    const known = await this.replayByKey(ctx, 'devolucao', { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, requestBody: body });
    if (known.replay) return known.replay;
    const { plan, establishment } = await this.plan(ctx, ref, input);
    return this.issuePlan(ctx, plan, { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, keyHash: known.keyHash, requestHash: known.requestHash }, establishment);
  }
}
