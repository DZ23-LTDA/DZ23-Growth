import { auditHook, auditSinkOf } from './audit-writer.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../database/index.js';
import type {
  WorkspaceRecordCreateInput,
  WorkspaceRecordData,
  WorkspaceRecordDeleteInput,
  WorkspaceRecordResource,
  WorkspaceRecordUpdateInput,
  WorkspaceRecordWriteTransaction,
} from '../workspace-records/workspace-records.types.js';
import type { AuditHook } from './audit-writer.js';
import type { AuditEvent } from './audit-trail.service.js';

/*
 * F1-D3: trilha dos cadastros. `changes` guarda só os campos alterados ([antes, depois], com a
 * máscara da D1 e, desde a FIX5, dado pessoal como "[dado pessoal]"); metadados do armazenamento
 * não são campos do cadastro. Exclusão guarda só id e nome/título. O evento é gravado pelo
 * gancho `afterWrite` do repositório, dentro da transação da escrita. Repositório que não chama o
 * gancho (só existe em testes) grava depois, por `ensure`.
 */
const AUDIT_STORAGE_FIELDS = new Set(['id', 'tenantId', 'companyId', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy', 'deletedAt']);

const RECORD_AUDIT_LABELS: Partial<Record<WorkspaceRecordResource, string>> = {
  contacts: 'um cliente',
  products: 'um produto',
  tasks: 'uma tarefa',
  projects: 'um projeto',
  deals: 'uma oportunidade',
  finance: 'um lançamento',
  'finance-categories': 'uma categoria do financeiro',
  'finance-cost-centers': 'um centro de custo',
  inventory: 'um registro de estoque',
  calendar: 'um compromisso',
  documents: 'um documento',
  'financial-documents': 'um documento financeiro',
  contracts: 'um contrato',
  purchases: 'uma compra',
  automations: 'uma automação',
  modules: 'uma configuração de módulo',
};

const RECORD_AUDIT_VERBS = { create: 'Criou', update: 'Editou', delete: 'Excluiu' } as const;

function auditFields(record: WorkspaceRecordData | undefined): Record<string, unknown> | undefined {
  if (!record) return undefined;
  return Object.fromEntries(Object.entries(record).filter(([key]) => !AUDIT_STORAGE_FIELDS.has(key)));
}

const RECORD_DISPLAY_NAME_KEYS = ['name', 'title', 'description', 'label'] as const;

function recordDisplayName(record: WorkspaceRecordData | undefined): string | undefined {
  return recordDisplayField(record)?.[1];
}

function recordDisplayField(record: WorkspaceRecordData | undefined): [string, string] | undefined {
  for (const key of RECORD_DISPLAY_NAME_KEYS) {
    const value = record?.[key];
    if (typeof value === 'string' && value.trim()) return [key, value.trim().slice(0, 80)];
  }
  return undefined;
}

/**
 * F1-FIX5: na exclusão a trilha guarda só o id e o nome (ou título) do registro, nunca o cadastro
 * inteiro: o `before` de um cliente excluído ficaria para sempre com e-mail, documento e endereço.
 */
function deletedRecordFields(record: WorkspaceRecordData | undefined): Record<string, unknown> | undefined {
  if (!record) return undefined;
  const display = recordDisplayField(record);
  return {
    ...(typeof record.id === 'string' ? { id: record.id } : {}),
    ...(display ? { [display[0]]: display[1] } : {}),
  };
}

export function recordAuditEvent(
  operation: 'create' | 'update' | 'delete',
  resource: WorkspaceRecordResource,
  after: WorkspaceRecordData | undefined,
  before?: WorkspaceRecordData,
): AuditEvent {
  const subject = after ?? before;
  const name = recordDisplayName(subject);
  const recordId = typeof subject?.id === 'string' ? subject.id : undefined;
  const previous = operation === 'create' ? undefined : operation === 'delete' ? deletedRecordFields(before) : auditFields(before);
  const next = operation === 'delete' ? undefined : auditFields(after);
  return {
    action: `record.${operation}`,
    resource,
    ...(recordId ? { recordId } : {}),
    summary: `${RECORD_AUDIT_VERBS[operation]} ${RECORD_AUDIT_LABELS[resource] ?? 'um registro'}${name ? `: ${name}` : ''}`,
    ...(previous ? { before: previous } : {}),
    ...(next ? { after: next } : {}),
  };
}


/** Escritas de registro que gravam a trilha na transação da mudança (F1-FIX5 item 2.7). */
export type AuditedRecordWrites = {
  create(input: Omit<WorkspaceRecordCreateInput, 'afterWrite'>): Promise<WorkspaceRecordData>;
  update(input: Omit<WorkspaceRecordUpdateInput, 'afterWrite'>): Promise<WorkspaceRecordData | undefined>;
  delete(input: Omit<WorkspaceRecordDeleteInput, 'afterWrite'>): Promise<boolean>;
};

type RecordWriter = {
  create(input: WorkspaceRecordCreateInput): Promise<WorkspaceRecordData>;
  update(input: WorkspaceRecordUpdateInput): Promise<WorkspaceRecordData | undefined>;
  delete(input: WorkspaceRecordDeleteInput): Promise<boolean>;
};

/**
 * F1-FIX5 item 2.7: o mesmo padrão da D3 (`afterWrite` na transação) para quem escreve em
 * `workspace_records` fora dos handlers de cadastro — API de desenvolvedor, PDV e Sofia. Cada
 * criação, edição e exclusão grava `record.*` na MESMA transação: se a trilha falhar, a escrita é
 * desfeita. `extra` completa o evento (ex.: `actorKind: 'agent'`, ator e escopo da Sofia, que não
 * age por uma requisição autenticada). Repositório que não chama o gancho (dublês de teste) grava
 * depois, sem transação.
 */
export function auditedRecordWrites(records: RecordWriter, hook: AuditHook, extra: Partial<AuditEvent> = {}): AuditedRecordWrites {
  const withExtra = (event: AuditEvent): AuditEvent => ({ ...event, ...extra });
  const tracker = () => {
    let written = false;
    return {
      async write(events: AuditEvent[], transaction?: WorkspaceRecordWriteTransaction): Promise<void> {
        written = true;
        await hook(events.map(withExtra), transaction as DatabaseTransaction | undefined);
      },
      async ensure(events: () => AuditEvent[]): Promise<void> {
        if (written) return;
        written = true;
        await hook(events().map(withExtra));
      },
    };
  };
  return {
    async create(input) {
      const audit = tracker();
      const record = await records.create({
        ...input,
        afterWrite: async (created, transaction) => audit.write([recordAuditEvent('create', input.resource, created)], transaction),
      });
      await audit.ensure(() => [recordAuditEvent('create', input.resource, record)]);
      return record;
    },
    async update(input) {
      const audit = tracker();
      const record = await records.update({
        ...input,
        afterWrite: async (updated, previous, transaction) => audit.write([recordAuditEvent('update', input.resource, updated, previous)], transaction),
      });
      // Dublê sem gancho: sem o "antes", registra só o que o pedido mudou.
      if (record) await audit.ensure(() => [recordAuditEvent('update', input.resource, { ...input.data, id: input.id }, { id: input.id })]);
      return record;
    },
    async delete(input) {
      const audit = tracker();
      const deleted = await records.delete({
        ...input,
        afterWrite: async (previous, transaction) => audit.write([recordAuditEvent('delete', input.resource, undefined, previous)], transaction),
      });
      if (deleted) await audit.ensure(() => [recordAuditEvent('delete', input.resource, undefined, { id: input.id })]);
      return deleted;
    },
  };
}

/** Escritas auditadas da requisição (ator, empresa e IP da sessão). */
export function auditedRecordWritesFor(request: FastifyRequest, app: FastifyInstance): AuditedRecordWrites {
  return auditedRecordWrites(app.workspaceRecords, auditHook(request, auditSinkOf(app)));
}
