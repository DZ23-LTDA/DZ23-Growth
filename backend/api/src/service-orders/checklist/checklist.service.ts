/**
 * F5-E1: checklist da OS — modelos por empresa (itens `sim_nao | texto | numero`, chave única) e respostas por OS com
 * quem e quando. O modelo é cadastro da empresa: "só os seus" não cria (403 ACCESS_OWN_ONLY). Responder muda o conteúdo
 * da OS (versão + 1) e só vale até a execução; a resposta guarda o rótulo e o tipo do momento (o modelo pode mudar depois).
 */
import { randomUUID } from 'node:crypto';

import { CHECKLIST_ITEM_TYPES } from '../service-order.types.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { isEditableStatus } from '../orders/order-state.js';

import type { AnswerRow, TemplateRow } from '../orders/order.repository.js';
import type { ServiceOrderCore } from '../orders/order.service.js';
import type {
  ChecklistAnswerInput,
  ChecklistItemType,
  ChecklistTemplate,
  ChecklistTemplateInput,
  ChecklistTemplateItem,
  ChecklistTemplateUpdate,
  ServiceOrderContext,
  ServiceOrderDetail,
} from '../service-order.types.js';

const KEY_PATTERN = /^[a-z0-9_]{1,40}$/u;
const NUMBER_PATTERN = /^-?\d{1,14}(?:\.\d{1,4})?$/u;

function templateView(row: TemplateRow): ChecklistTemplate {
  return { id: row.id, name: row.name, active: row.active, items: row.items.map((item) => ({ ...item })), createdAt: row.createdAt };
}

/** T-O11-06 (a): o que a trilha guarda do modelo — nome, ativo e cada item (chave, tipo, obrigatório), sem o rótulo longo. */
function templateTrail(row: TemplateRow) {
  return { name: row.name, active: row.active, itemCount: row.items.length, items: row.items.map((item) => ({ key: item.key, type: item.type, required: item.required })) };
}

const invalidTemplate = () => new ServiceOrderError('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');

function prepareName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 1 || name.length > 120) throw invalidTemplate();
  return name;
}

function prepareItems(value: ChecklistTemplateInput['items'] | undefined): ChecklistTemplateItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw invalidTemplate();
  const keys = new Set<string>();
  return value.map((item) => {
    const label = typeof item?.label === 'string' ? item.label.trim() : '';
    if (typeof item?.key !== 'string' || !KEY_PATTERN.test(item.key) || keys.has(item.key) || label.length < 1 || label.length > 200
      || !(CHECKLIST_ITEM_TYPES as readonly string[]).includes(item.type) || (item.required !== undefined && typeof item.required !== 'boolean')) {
      throw invalidTemplate();
    }
    keys.add(item.key);
    return { key: item.key, label, type: item.type as ChecklistItemType, required: item.required === true };
  });
}

function prepareTemplate(input: ChecklistTemplateInput): { name: string; items: ChecklistTemplateItem[] } {
  return { name: prepareName(input?.name), items: prepareItems(input?.items) };
}

function answerValue(type: ChecklistItemType, value: unknown): boolean | string {
  const invalid = () => new ServiceOrderError('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
  if (type === 'sim_nao') {
    if (typeof value !== 'boolean') throw invalid();
    return value;
  }
  if (typeof value !== 'string') throw invalid();
  if (type === 'texto') {
    const text = value.trim();
    if (text.length < 1 || text.length > 1000) throw invalid();
    return text;
  }
  if (!NUMBER_PATTERN.test(value)) throw invalid();
  return value;
}

export class ServiceOrderChecklistService<Tx> {
  constructor(private readonly core: ServiceOrderCore<Tx>) {}

  async createTemplate(ctx: ServiceOrderContext, input: ChecklistTemplateInput): Promise<ChecklistTemplate> {
    if (ctx.ownOnly) throw new ServiceOrderError('ACCESS_OWN_ONLY');
    const prepared = prepareTemplate(input);
    return this.core.transaction(ctx, async (tx) => {
      const row: TemplateRow = { id: randomUUID(), name: prepared.name, active: true, items: prepared.items, createdBy: ctx.actorId, createdAt: this.core.now() };
      await this.core.repository.insertTemplate(tx, ctx, row);
      await ctx.audit({
        action: 'service_orders.checklist_template_created', resource: 'service_orders', recordId: row.id,
        summary: 'Modelo de checklist de ordem de serviço criado.', after: { templateId: row.id, itemCount: row.items.length },
      }, tx);
      return templateView(row);
    });
  }

  /**
   * FIX-O11C: edita o modelo (nome e/ou itens e/ou ativo). Cadastro da empresa: "só os seus" → 403. Itens trocados não mexem nas
   * respostas já dadas (guardam o rótulo e o tipo do momento); modelo desativado não recebe resposta nova, mas continua na lista.
   */
  async updateTemplate(ctx: ServiceOrderContext, templateId: string, input: ChecklistTemplateUpdate): Promise<ChecklistTemplate> {
    if (ctx.ownOnly) throw new ServiceOrderError('ACCESS_OWN_ONLY');
    if (!input || (input.name === undefined && input.items === undefined && input.active === undefined)) throw invalidTemplate();
    if (input.active !== undefined && typeof input.active !== 'boolean') throw invalidTemplate();
    const name = input.name === undefined ? undefined : prepareName(input.name);
    const items = input.items === undefined ? undefined : prepareItems(input.items);
    return this.core.transaction(ctx, async (tx) => {
      // FIX-O12D (T-O11-05): lê com trava (`FOR UPDATE`) — duas edições simultâneas (uma muda o nome, outra desativa) não perdem uma à outra.
      const current = await this.core.repository.findTemplate(tx, ctx, templateId, { lock: true });
      // T-O11-07: o id do CAMINHO inexistente (ou de outra empresa) é 404; o 422 é só do modelo no corpo do checklist da OS.
      if (!current) throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN');
      const next: TemplateRow = { ...current, name: name ?? current.name, items: items ?? current.items, active: input.active ?? current.active };
      await this.core.repository.updateTemplate(tx, ctx, next, ctx.actorId, this.core.now());
      await ctx.audit({
        action: 'service_orders.checklist_template_updated', resource: 'service_orders', recordId: next.id,
        summary: 'Modelo de checklist de ordem de serviço alterado.',
        before: templateTrail(current), after: templateTrail(next),
      }, tx);
      return templateView(next);
    });
  }

  async listTemplates(ctx: ServiceOrderContext): Promise<ChecklistTemplate[]> {
    return this.core.transaction(ctx, async (tx) => (await this.core.repository.listTemplates(tx, ctx)).map(templateView));
  }

  /** Responde (substitui) itens de um modelo na OS (service_orders: editar). */
  async answer(ctx: ServiceOrderContext, orderId: string, input: ChecklistAnswerInput): Promise<ServiceOrderDetail> {
    if (!input || typeof input.templateId !== 'string' || !Array.isArray(input.answers) || input.answers.length < 1 || input.answers.length > 100) {
      throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    }
    const keys = input.answers.map((answer) => answer?.itemKey);
    if (new Set(keys).size !== keys.length) throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
        throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE', { currentVersion: row.version });
      }
      if (!isEditableStatus(row.status)) throw new ServiceOrderError('SERVICE_ORDER_NOT_EDITABLE', { status: row.status });
      const template = await this.core.repository.findTemplate(tx, ctx, input.templateId);
      if (!template || !template.active) throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND');
      // Item obrigatório: o que já foi respondido neste modelo somado ao que chega agora precisa cobrir todos.
      // FIX-O12D (T-O11-04): a resposta já dada só vale se o TIPO guardado for o do item no modelo de hoje (o modelo pode ter trocado o tipo).
      const typeOf = new Map(template.items.map((item) => [item.key, item.type]));
      const answered = new Set((await this.core.repository.listAnswers(tx, ctx, row.id))
        .filter((existing) => existing.templateId === template.id && typeOf.get(existing.itemKey) === existing.type).map((existing) => existing.itemKey));
      for (const answer of input.answers) answered.add(answer.itemKey);
      // T-O11-06 (b): devolve TODOS os obrigatórios que faltam (a mensagem lista até 5), não só o primeiro.
      const missing = template.items.filter((item) => item.required && !answered.has(item.key));
      if (missing.length > 0) {
        const labels = missing.slice(0, 5).map((item) => `"${item.label}"`).join(', ');
        throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID', {
          itemKey: missing[0]!.key, required: true, missingKeys: missing.slice(0, 20).map((item) => item.key), missingCount: missing.length,
        }, `Responda ${missing.length === 1 ? 'o item obrigatório' : 'os itens obrigatórios'} ${labels}${missing.length > 5 ? ' e outros' : ''} para salvar o checklist.`);
      }
      const at = this.core.now();
      const rows = input.answers.map((answer): AnswerRow => {
        const item = template.items.find((candidate) => candidate.key === answer.itemKey);
        if (!item) throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID', { itemKey: String(answer.itemKey).slice(0, 40) });
        return {
          orderId: row.id, templateId: template.id, itemKey: item.key, label: item.label, type: item.type, value: answerValue(item.type, answer.value),
          answeredBy: ctx.actorId, answeredAt: at,
        };
      });
      await this.core.repository.upsertAnswers(tx, ctx, rows);
      const updated = await this.core.bumpVersion(tx, ctx, row);
      await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'checklist_respondido', at });
      await this.core.audit(tx, ctx, 'service_orders.checklist_answered', row.id, `Checklist da ordem de serviço ${row.number} respondido.`, {
        templateId: template.id, itemKeys: rows.map((answer) => answer.itemKey).sort(), version: updated.version,
      });
      return this.core.toDetail(tx, ctx, updated);
    });
  }
}
