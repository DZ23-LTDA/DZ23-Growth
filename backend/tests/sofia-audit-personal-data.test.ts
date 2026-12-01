import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { SofiaEnterpriseActionsService } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import {
  AUDIT_PERSONAL_DATA,
  AuditTrailService,
  InMemoryAuditTrailStore,
  auditCsvLine,
  computeAuditChanges,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/index.js';

import type { SofiaChannelRoute } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.types.js';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX6 itens 7, 8 e 9 (auditoria Codex da onda 7):
 *  7 (ALTO) o telefone do cliente chegava à trilha pelas escritas da Sofia — no título da tarefa
 *    ("Atendimento Sofia - 5581…"), no resumo, em `changes.title` e em `customer` da conversa;
 *  8 (MÉDIO) cada mensagem nova gravava a conversa inteira (`messages`) na trilha;
 *  9 (BAIXO) falha ao gravar a tarefa era engolida sem log.
 */

class FailableStore extends InMemoryAuditTrailStore {
  failures = 0;
  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('AUDIT_STORE_DOWN');
    }
    await super.insert(row);
  }
}

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

/** Como o repositório em memória do app: chama o gancho ANTES de aplicar a mudança (tudo ou nada). */
class HookedMemoryRecords {
  readonly rows: Row[] = [];

  async list(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource }) {
    const items = this.rows.filter((row) => row.tenantId === input.tenantId && row.companyId === input.companyId && row.resource === input.resource);
    return { items: items.map((row) => ({ ...row })), total: items.length, page: 1, pageSize: 100 };
  }

  async create(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    const record: Row = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }

  async update(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData, previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.id === input.id);
    if (!row) return undefined;
    const next = { ...row, ...input.data };
    await input.afterWrite?.({ ...next }, { ...row });
    Object.assign(row, next);
    return { ...row };
  }
}

const route = { id: 'route-1', provider: 'meta', channelKey: 'canal-1', tenantId: 'tenant-sofia', companyId: 'company-sofia' } as unknown as SofiaChannelRoute;
const phone = '5581999990000';

function setup(failures = 0) {
  const records = new HookedMemoryRecords();
  const store = new FailableStore();
  store.failures = failures;
  const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const sofia = new SofiaEnterpriseActionsService(records as never, logger, undefined, () => audit);
  return { records, store, sofia, logger };
}

/** Tudo o que a trilha guardou, como texto (linhas do banco + CSV de exportação). */
function everythingWritten(store: FailableStore): string {
  const csv = store.rows.map((row) => auditCsvLine({
    occurredAt: '2026-12-01T00:00:00.000Z',
    actorId: row.actorId,
    actorKind: row.actorKind,
    action: row.action,
    resource: row.resource,
    recordId: row.recordId,
    summary: row.summary,
    ipHash: row.ipHash,
    requestId: row.requestId,
  })).join('\n');
  return `${JSON.stringify(store.rows)}\n${csv}`;
}

function digitsOf(text: string): string {
  return text.replace(/\D/gu, '');
}

describe('F1-FIX6 item 7: telefone mascarado em qualquer texto da trilha', () => {
  it.each([
    ['5581999990000'],
    ['+55 81 99999-0000'],
    ['+55 (81) 99999-0000'],
    ['(81) 99999-0000'],
    ['81 3333-4444'],
    ['558133334444'],
    ['8133334444'],
  ])('"%s" vira [dado pessoal] no resumo e nos valores', (value) => {
    expect(maskPersonalDocuments(`Atendimento - ${value}`)).toBe(`Atendimento - ${AUDIT_PERSONAL_DATA}`);
    expect(redactAuditValue(`Atendimento Sofia - ${value}`)).toBe(`Atendimento Sofia - ${AUDIT_PERSONAL_DATA}`);
  });

  it('CPF pontuado continua com a máscara própria; 11 dígitos colados viram dado pessoal inteiro (F1-FIX7)', () => {
    expect(maskPersonalDocuments('CPF 12345678901')).toBe(`CPF ${AUDIT_PERSONAL_DATA}`);
    expect(maskPersonalDocuments('CPF 123.456.789-01')).toBe('CPF ***.456.789-**');
  });

  it('identificadores, datas e valores não viram telefone', () => {
    const untouched = ['550e8400-e29b-41d4-a716-446655440000', '12345678-1234-1234-1234-123456789012', '2026-12-01T03:14:46.000Z', 'R$ 1.500,00', 'NF 123456', '11222333000181'];
    for (const value of untouched) expect(redactAuditValue(value)).toBe(value);
  });

  it('customer, contactName, contactWaId e waId são dado pessoal', () => {
    for (const key of ['customer', 'contactName', 'contactWaId', 'waId']) expect(isPersonalDataAuditKey(key)).toBe(true);
  });

  it('tarefa e conversa da Sofia sem nome do contato: o número não aparece em campo nenhum, nem no CSV', async () => {
    const { sofia, store, records } = setup();
    const handoff = await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: phone, intent: 'support', reason: 'pediu humano', messageText: `me liga no ${phone}` } as never);
    const followUp = await sofia.createSalesFollowUpTask({ route, messageId: 'msg-2', contactWaId: phone, messageText: 'quero comprar', replyText: 'claro' } as never);
    await sofia.syncInboxThread({ route, messageId: 'm-1', contactWaId: phone, direction: 'in', body: 'oi' } as never);
    await sofia.syncInboxThread({ route, messageId: 'm-2', contactWaId: phone, direction: 'in', body: `meu número é ${phone}` } as never);

    expect(handoff?.title).toBe('Atendimento Sofia - cliente sem nome');
    expect(followUp?.title).toBe('Follow-up comercial Sofia - cliente sem nome');
    expect(store.rows.map((row) => row.action)).toEqual(['record.create', 'record.create', 'record.create', 'record.update']);
    const written = everythingWritten(store);
    expect(written).not.toContain(phone);
    expect(digitsOf(written)).not.toContain('999990000');
    expect(records.rows).toHaveLength(3);
  });

  it('com nome do contato: o título usa o nome, e o nome vai como dado pessoal em `changes`', async () => {
    const { sofia, store } = setup();
    await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: phone, contactName: 'Carlos', intent: 'support', reason: 'pediu humano' } as never);
    expect(store.rows[0]!.summary).toBe('Criou uma tarefa: Atendimento Sofia - Carlos');
    expect(store.rows[0]!.changes).toMatchObject({ contactName: [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA] });
  });
});

describe('F1-FIX6 item 8: lista de mensagens vira só a contagem na trilha', () => {
  it('`messages` em `changes` vira ["N mensagens", "M mensagens"]', () => {
    const one = { id: 'm-1', body: 'segredo do cliente' };
    const changes = computeAuditChanges({ messages: [one, one, one] }, { messages: [one, one, one, one] });
    expect(changes).toEqual({ messages: ['3 mensagens', '4 mensagens'] });
  });

  it('uma mensagem no singular, sem lista no antes, e listas aninhadas (chatMessages) também', () => {
    expect(computeAuditChanges(undefined, { messages: [{ body: 'oi' }] })).toEqual({ messages: [null, '1 mensagem'] });
    expect(redactAuditValue({ thread: { chatMessages: [{ body: 'oi' }, { body: 'tchau' }] } })).toEqual({ thread: { chatMessages: '2 mensagens' } });
  });

  it('conversa da Sofia: o corpo das mensagens nunca é gravado', async () => {
    const { sofia, store } = setup();
    await sofia.syncInboxThread({ route, messageId: 'm-1', contactWaId: phone, contactName: 'Carlos', direction: 'in', body: 'corpo-confidencial-1' } as never);
    await sofia.syncInboxThread({ route, messageId: 'm-2', contactWaId: phone, contactName: 'Carlos', direction: 'in', body: 'corpo-confidencial-2' } as never);
    expect(store.rows[1]!.changes).toMatchObject({ messages: ['1 mensagem', '2 mensagens'] });
    expect(JSON.stringify(store.rows)).not.toContain('corpo-confidencial');
  });
});

describe('F1-FIX6 item 9: falha ao gravar a tarefa da Sofia não some sem aviso', () => {
  it('falha passageira da trilha na tarefa de atendimento humano: tenta de novo uma vez e grava', async () => {
    const { sofia, store, records, logger } = setup(1);
    const task = await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: phone, intent: 'support', reason: 'pediu humano' } as never);
    expect(task?.id).toBeTruthy();
    expect(records.rows).toHaveLength(1);
    expect(store.rows).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'sofia_task_write_failed', errorCode: 'AUDIT_WRITE_FAILED', retrying: true }), expect.any(String));
  });

  it('falha que persiste: registra sofia_task_write_failed com código e tipo, sem conteúdo nem número', async () => {
    const { sofia, records, logger } = setup(5);
    const task = await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: phone, intent: 'support', reason: 'pediu humano', messageText: 'texto do cliente' } as never);
    expect(task).toBeUndefined();
    expect(records.rows).toHaveLength(0);
    const calls = logger.warn.mock.calls.filter(([payload]) => payload.event === 'sofia_task_write_failed');
    expect(calls.at(-1)?.[0]).toMatchObject({ event: 'sofia_task_write_failed', taskType: 'sofia_human_handoff', errorCode: 'AUDIT_WRITE_FAILED', errorType: 'AuditWriteError', retrying: false });
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).not.toContain(phone);
    expect(logged).not.toContain('texto do cliente');
  });

  it('follow-up comercial: falha registra sofia_task_write_failed (sem nova tentativa)', async () => {
    const { sofia, logger } = setup(5);
    const task = await sofia.createSalesFollowUpTask({ route, messageId: 'msg-2', contactWaId: phone, messageText: 'quero comprar', replyText: 'claro' } as never);
    expect(task).toBeUndefined();
    const calls = logger.warn.mock.calls.filter(([payload]) => payload.event === 'sofia_task_write_failed');
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ taskType: 'sofia_sales_follow_up', errorCode: 'AUDIT_WRITE_FAILED', errorType: 'AuditWriteError', retrying: false });
  });
});
