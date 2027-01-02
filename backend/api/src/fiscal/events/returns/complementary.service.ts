/**
 * F4-E4 (REQ-F4-010): nota complementar (NF-e, finalidade 2) — só para o valor que FALTOU, referenciando a original; nunca
 * "corrige para baixo" (valor ≤ 0 → 422 FISCAL_COMPLEMENTARY_ONLY_INCREASES; para reduzir, devolução ou ajuste conforme o
 * ato). O complemento é do PREÇO de um item da original (quantidade 1, preço = o que faltou), com os impostos calculados
 * pela C5 sobre ele (IBS/CBS com as regras da data da original).
 *
 * Complementar só de imposto ou só de frete não tem item com valor para o motor ratear (o rateio exige peso, ADR-0004 §2.5):
 * 422 FISCAL_COMPLEMENTARY_KIND_NOT_SUPPORTED, nada enviado (pendência registrada no relatório da E4).
 * Só NF-e autorizada do DZ23 com finalidade normal (NFC-e não tem complementar).
 */

import { FiscalReturnCore, taxConsequence } from './return.service.js';
import { FiscalReturnError } from './return.types.js';

import type { FiscalActorContext } from '../../issuance/fiscal-document.types.js';
import type { ReturnIssueResult, ReturnPlan, ReturnRequestBaseView } from './return.service.js';
import type { ComplementaryInput } from './return.types.js';

const REASON_MIN = 5;
const REASON_MAX = 500;

const CONSEQUENCES = [
  'Sai uma NF-e complementar referenciando a chave da nota original; a original continua autorizada e com os valores dela.',
  'Os impostos do complemento são calculados pelo DZ23 na data da complementar (IBS/CBS com as regras da data da original).',
  'O valor a mais é cobrado no financeiro pela nota nova (título complementar), não altera o título da original.',
  'Não dá para desfazer pelo DZ23: uma complementar autorizada só sai do ar pelo cancelamento dela, no prazo legal.',
];

export interface ComplementaryPreviewView extends ReturnRequestBaseView {
  item: { itemId: string; description: string; amountCents: number };
}

export class FiscalComplementaryService extends FiscalReturnCore {
  private async plan(ctx: FiscalActorContext, documentId: string, input: ComplementaryInput & { operationRuleId?: string | null | undefined }) {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new FiscalReturnError('FISCAL_COMPLEMENTARY_ONLY_INCREASES', undefined, { amountCents: input.amountCents });
    if (input.kind !== 'valor') throw new FiscalReturnError('FISCAL_COMPLEMENTARY_KIND_NOT_SUPPORTED', undefined, { kind: input.kind });
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw new FiscalReturnError('FISCAL_RETURN_LINES_INVALID', `Explique o complemento em ${REASON_MIN} a ${REASON_MAX} caracteres (vai nas informações da nota).`);
    }
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const original = await this.loadOriginal(ctx, { source: 'emitida', documentId });
    if (original.model !== 'nfe') {
      throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', 'NFC-e não tem nota complementar: o valor que faltou sai numa NF-e normal ou fale com o contador.', { model: original.model });
    }
    if (!original.items.some((item) => item.itemId === input.itemId)) {
      throw new FiscalReturnError('FISCAL_RETURN_LINES_INVALID', 'O item do complemento não está na nota original.', { itemId: input.itemId });
    }
    const { factDate, issuedOn, establishment } = await this.factDateFor(scope, original);
    const rule = await this.ruleFor(scope, { purpose: 'complementar', original, factDate, establishmentUf: establishment.uf, requestedId: input.operationRuleId ?? null });
    const complement: ComplementaryInput = { kind: 'valor', itemId: input.itemId, amountCents: input.amountCents, reason };
    const plan: ReturnPlan = { kind: 'complementar', original, lines: [], complement, prior: [], factDate, issuedOn, rule: { id: rule.id, name: rule.name, version: rule.version } };
    return { plan, establishment };
  }

  async preview(ctx: FiscalActorContext, documentId: string, input: ComplementaryInput & { operationRuleId?: string | null | undefined }): Promise<ComplementaryPreviewView> {
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const { plan, establishment } = await this.plan(ctx, documentId, input);
    const preview = await this.calculate(scope, plan);
    const capability = await this.capability(scope, plan.original.establishmentId, establishment.cityIbge, 'complementar');
    const item = plan.original.items.find((entry) => entry.itemId === input.itemId)!;
    return { ...this.baseView(plan, preview, capability, CONSEQUENCES.map((text, index) => (index === 1 ? taxConsequence(preview, text, 'as regras da data da nota original') : text))), item: { itemId: item.itemId, description: item.description, amountCents: input.amountCents } };
  }

  async issue(ctx: FiscalActorContext, documentId: string, input: ComplementaryInput & { operationRuleId?: string | null | undefined; previewHash: string; idempotencyKey: string }):
    Promise<ReturnIssueResult> {
    const body = {
      original: { source: 'emitida', id: documentId.toLowerCase() }, kind: input.kind, itemId: input.itemId, amountCents: input.amountCents,
      reason: typeof input.reason === 'string' ? input.reason.trim() : null, operationRuleId: input.operationRuleId?.toLowerCase() ?? null,
    };
    const known = await this.replayByKey(ctx, 'complementar', { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, requestBody: body });
    if (known.replay) return known.replay;
    const { plan, establishment } = await this.plan(ctx, documentId, input);
    return this.issuePlan(ctx, plan, { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, keyHash: known.keyHash, requestHash: known.requestHash }, establishment);
  }
}
