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
 * Depois de autorizada, a devolução de venda avisa a F3 pela `FinanceReturnPort` (H4) — `returnFinanceEffects`, ligado no
 * serviço de emissão. Efeito em estoque é da F5 (só o evento contábil, H3).
 */

import { fiscalFactDate } from '../../../../../shared/src/fiscal-dates.js';
import { deterministicUuid } from '../../../../../shared/src/deterministic-id.js';
import { FiscalIssuanceError } from '../../issuance/fiscal-document.types.js';
import { idempotencyKeyHash, sha256Hex } from '../../issuance/reference.js';
import { isLiveFiscalStatus } from '../../issuance/state-machine.js';
import { payableOf } from '../../price-composition/index.js';
import { isProviderError } from '../../providers/index.js';
import { FiscalReleaseBlockedError, gateFactDateOf, gateTaxpayerOf, productionReleaseGates } from '../../release-gates/index.js';
import { RETURN_ROUNDING_CENTS } from '../../tax-engine/calculate.js';
import { canonicalJson } from '../../tax-engine/calculation.repository.js';
import { ORIGINAL_NOTE_RULE_PREFIX } from '../../tax-engine/calculation.types.js';
import { heldReturnNotice, heldReturnTask } from './held-return.js';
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
  RelatedReturnView,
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
    const issued = await this.deps.issuance.issue(ctx, {
      origin: { kind, id: existing.id }, type: 'nfe', establishmentId: existing.establishmentId, previewHash: input.previewHash, idempotencyKey: input.idempotencyKey,
    });
    return { keyHash, requestHash, replay: { request: { id: existing.id, kind }, document: issued.document, replayed: issued.replayed } };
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
    if (!release.answer.open) throw await this.holdRefused(ctx, plan, preview, release.answer, release.question);
    if (!capability.available) throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', capability.reason ?? undefined);
    const row: ReturnRequestRow = {
      id: deterministicUuid(FISCAL_RETURN_REQUEST_ID_INFO, [scope.companyId, keyHash]), tenantId: scope.tenantId, companyId: scope.companyId,
      kind: plan.kind, source: plan.original.source, originalDocumentId: plan.original.documentId, originalReceivedId: plan.original.receivedId,
      originalAccessKey: plan.original.accessKey, establishmentId: plan.original.establishmentId, factDate: plan.factDate, operationRuleId: plan.rule.id,
      ownerUserId: plan.original.ownerUserId, original: plan.original, lines: plan.lines, complement: plan.complement, keyHash, requestHash,
      createdBy: ctx.actorId, createdAt: this.deps.clock.now().toISOString(),
    };
    const request = await this.deps.backend.transaction(scope, async (tx) => {
      if (await this.deps.backend.requests.insert(tx, row)) {
        await ctx.audit({
          action: `fiscal.${plan.kind}.request`, resource: 'fiscal_document', recordId: plan.original.documentId ?? row.id,
          summary: plan.kind === 'devolucao' ? `Devolução pedida (${row.lines.length} item(ns)).` : 'Nota complementar pedida.',
          after: { requestId: row.id, source: row.source, originalAccessKey: row.originalAccessKey, lines: row.lines, complement: row.complement,
            operationRuleId: row.operationRuleId, factDate: row.factDate },
        }, tx);
        return row;
      }
      const concurrent = await this.deps.backend.requests.findByKey(tx, scope, keyHash);
      if (!concurrent || concurrent.requestHash !== requestHash) throw new FiscalReturnError('FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
      return concurrent;
    });
    const issued = await this.deps.issuance.issue(ctx, {
      origin: { kind: plan.kind, id: request.id }, type: 'nfe', establishmentId: plan.original.establishmentId, previewHash: input.previewHash,
      idempotencyKey: input.idempotencyKey,
    });
    return { request: { id: request.id, kind: request.kind }, document: issued.document, replayed: issued.replayed };
  }

  /** O pedido recusado pela trava não se perde: vira tarefa, com trilha, e o erro diz onde ela está. */
  private async holdRefused(ctx: FiscalActorContext, plan: ReturnPlan, preview: FiscalPreview, answer: Extract<GateAnswer, { open: false }>, question: GateScreening): Promise<FiscalReleaseBlockedError> {
    const scope = scopeOf(ctx);
    const task = heldReturnTask(scope, ctx.actorId, plan, payableOf(preview.result.totals), answer.message);
    await this.deps.backend.transaction(scope, async (tx) => {
      if (!await this.deps.backend.requests.hold(tx, scope, ctx.actorId, task)) return;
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
          lines: request.lines, complement: request.complement,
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

export class FiscalReturnService extends FiscalReturnCore {
  private async plan(ctx: FiscalActorContext, ref: ReturnOriginalRef, input: { lines: ReturnLine[]; operationRuleId?: string | null | undefined }) {
    const scope = scopeOf(ctx);
    const original = await this.loadOriginal(ctx, ref);
    assertReturnLines(original, input.lines);
    const lines = input.lines.map((line) => ({ itemId: line.itemId, quantity: formatUnits(quantityUnits(line.quantity)!) }));
    const prior = await this.priorReturned(scope, original);
    assertWithinInvoiced(original, lines, prior);
    const { factDate, issuedOn, establishment } = await this.factDateFor(scope, original);
    const rule = await this.ruleFor(scope, { purpose: 'devolucao', original, factDate, establishmentUf: establishment.uf, requestedId: input.operationRuleId ?? null });
    const plan: ReturnPlan = { kind: 'devolucao', original, lines, complement: null, prior, factDate, issuedOn, rule: { id: rule.id, name: rule.name, version: rule.version } };
    return { plan, establishment };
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
    const preview = await this.calculate(scope, plan);
    const capability = await this.capability(scope, plan.original.establishmentId, establishment.cityIbge, 'devolucao');
    const balance = returnBalance(plan.original, plan.prior);
    const closing = await this.closingOf(scope, plan, balance, payableOf(preview.result.totals));
    const taxes = taxConsequence(preview, RETURN_CONSEQUENCES[1]!);
    const consequences = plan.original.source === 'recebida'
      ? [RETURN_CONSEQUENCES[0]!, taxes, 'Devolução de compra: o efeito no contas a pagar do fornecedor é conferido no financeiro.', RETURN_CONSEQUENCES[3]!]
      : RETURN_CONSEQUENCES.map((text, index) => (index === 1 ? taxes : text));
    return {
      ...this.baseView(plan, preview, capability, consequences),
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

  async issue(ctx: FiscalActorContext, ref: ReturnOriginalRef, input: { lines: ReturnLine[]; operationRuleId?: string | null | undefined; previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
    const body = {
      original: ref.source === 'emitida' ? { source: 'emitida', id: ref.documentId.toLowerCase() } : { source: 'recebida', id: ref.receivedId.toLowerCase() },
      lines: (Array.isArray(input.lines) ? input.lines : []).map((line) => {
        const units = quantityUnits(line?.quantity);
        return { itemId: String(line?.itemId), quantity: units === null ? String(line?.quantity) : formatUnits(units) };
      }).sort((a, b) => a.itemId.localeCompare(b.itemId)),
      operationRuleId: input.operationRuleId?.toLowerCase() ?? null,
    };
    const known = await this.replayByKey(ctx, 'devolucao', { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, requestBody: body });
    if (known.replay) return known.replay;
    const { plan, establishment } = await this.plan(ctx, ref, input);
    return this.issuePlan(ctx, plan, { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, keyHash: known.keyHash, requestHash: known.requestHash }, establishment);
  }
}
