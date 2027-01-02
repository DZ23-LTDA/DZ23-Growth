/**
 * F5-E1: repositório da OS em memória (testes e desenvolvimento sem banco). A transação é tudo-ou-nada: uma de cada vez
 * (fila), com cópia do estado antes e volta da cópia se o trabalho falhar. A chave de requisição repetida estoura como o
 * índice único do banco (código `23505`). Cliente, produto e unidade são cadastrados à mão (`addParty`…).
 */
import { businessDateOf } from '../../../../shared/src/business-date.js';
import { InMemoryBusinessTimeZones } from '../../companies/business-time-zone.js';
import { normalizeDecimal } from './order.repository.js';
import { SERVICE_ORDER_STATUSES } from '../service-order.types.js';

import type { ReachableParty } from '../../parties/party-reach.js';
import type {
  AcceptanceRow,
  AnswerRow,
  AttachmentRow,
  EventRow,
  ItemRow,
  OrderListResult,
  OrderRow,
  OrderVisibility,
  RequestRow,
  ServiceOrderBackend,
  ServiceOrderExecutionHooks,
  ServiceOrderRepository,
  TemplateRow,
} from './order.repository.js';
import type { ServiceOrderAttachmentKind, ServiceOrderListQuery, ServiceOrderScope, ServiceOrderStatus } from '../service-order.types.js';

/** Transação em memória: só um marcador (o estado é o do repositório); inMemory diz à trilha que não há transação de banco. */
export interface InMemoryServiceOrderTx {
  readonly scope: ServiceOrderScope;
  readonly inMemory: true;
}

type Scoped<T> = T & { tenantId: string; companyId: string };

interface State {
  sequences: Record<string, number>;
  settings: Record<string, boolean>;
  references: Record<string, true>;
  orders: Array<Scoped<OrderRow>>;
  items: Array<Scoped<ItemRow>>;
  events: Array<Scoped<EventRow>>;
  requests: Array<Scoped<RequestRow>>;
  templates: Array<Scoped<TemplateRow>>;
  answers: Array<Scoped<AnswerRow>>;
  attachments: Array<Scoped<AttachmentRow>>;
  acceptances: Array<Scoped<AcceptanceRow>>;
}

const emptyState = (): State => ({
  sequences: {}, settings: {}, references: {}, orders: [], items: [], events: [], requests: [], templates: [], answers: [], attachments: [], acceptances: [],
});

/** Só inquilino e empresa (o contexto de quem age leva funções, como a trilha, que não vão para o estado). */
const only = (scope: ServiceOrderScope): ServiceOrderScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });
const scopeKey = (scope: ServiceOrderScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const inScope = (scope: ServiceOrderScope) => (row: { tenantId: string; companyId: string }) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const clone = <T>(value: T): T => structuredClone(value);
const strip = <T extends { tenantId: string; companyId: string }>(row: T): Omit<T, 'tenantId' | 'companyId'> => {
  const { tenantId: _tenant, companyId: _company, ...rest } = row;
  return clone(rest);
};

/** O mesmo recorte do Postgres: "só os seus"; com unidades, a OS sem unidade OU de uma delas (`[]` = só a sem unidade). */
function visible(row: OrderRow, visibility: OrderVisibility): boolean {
  if (visibility.ownerId !== null && row.technicianMemberId !== visibility.ownerId && row.vendorMemberId !== visibility.ownerId) return false;
  if (visibility.unitIds !== null && row.businessUnitId !== null && !visibility.unitIds.includes(row.businessUnitId)) return false;
  return true;
}

function uniqueViolation(constraint: string): Error {
  return Object.assign(new Error(`valor repetido em ${constraint}`), { code: '23505', constraint });
}

export class InMemoryServiceOrderRepository implements ServiceOrderRepository<InMemoryServiceOrderTx> {
  state: State = emptyState();

  addParty(scope: ServiceOrderScope, id: string): void { this.state.references[`parte:${scopeKey(scope)}:${id}`] = true; }
  addProduct(scope: ServiceOrderScope, id: string): void { this.state.references[`produto:${scopeKey(scope)}:${id}`] = true; }
  addBusinessUnit(scope: ServiceOrderScope, id: string): void { this.state.references[`unidade:${scopeKey(scope)}:${id}`] = true; }
  /** FIX-F5-O1: membro ativo da empresa (técnico/vendedor). Sem cadastro, ninguém é membro (falha fechada). FIX-O7 (P-b): com o nome. */
  addMember(scope: ServiceOrderScope, id: string, name?: string): void {
    this.state.references[`membro:${scopeKey(scope)}:${id}`] = true;
    if (name !== undefined) this.names.set(`${scopeKey(scope)}:${id}`, name);
  }
  /** FIX-O7 (P-b): nome de cada membro (fora do estado transacional: cadastro de pessoas, não da OS). */
  private readonly names = new Map<string, string>();
  /** Fuso de negócio da empresa (ADR-0002); padrão America/Sao_Paulo. */
  readonly timeZones = new InMemoryBusinessTimeZones();

  async businessTimeZone(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope): Promise<string> {
    return this.timeZones.get(scope);
  }

  async missingMembers(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<string[]> {
    return [...new Set(memberIds)].filter((id) => this.state.references[`membro:${scopeKey(scope)}:${id}`] !== true);
  }

  async listMembers(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope): Promise<Array<{ id: string; name: string | null }>> {
    const prefix = `membro:${scopeKey(scope)}:`;
    return Object.keys(this.state.references).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
      .map((id) => ({ id, name: this.names.get(`${scopeKey(scope)}:${id}`) ?? null }));
  }

  async memberNames(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const id of new Set(memberIds)) {
      const name = this.names.get(`${scopeKey(scope)}:${id}`);
      if (name !== undefined) map.set(id, name);
    }
    return map;
  }

  async findRequest(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, keyHash: string): Promise<RequestRow | null> {
    const row = this.state.requests.find((request) => inScope(scope)(request) && request.keyHash === keyHash);
    return row ? strip(row) : null;
  }

  async insertRequest(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: RequestRow): Promise<void> {
    if (this.state.requests.some((request) => inScope(scope)(request) && request.keyHash === row.keyHash)) throw uniqueViolation('service_order_requests_key_key');
    this.state.requests.push({ ...clone(row), ...only(scope) });
  }

  async claimNumber(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope): Promise<number> {
    const key = scopeKey(scope);
    const issued = this.state.sequences[key] ?? 1;
    this.state.sequences[key] = issued + 1;
    return issued;
  }

  async findCustomer(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, partyId: string): Promise<ReachableParty | null> {
    return this.state.references[`parte:${scopeKey(scope)}:${partyId}`] === true ? { id: partyId } : null;
  }

  async businessUnitExists(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, unitId: string): Promise<boolean> {
    return this.state.references[`unidade:${scopeKey(scope)}:${unitId}`] === true;
  }

  async missingProducts(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, productIds: readonly string[]): Promise<string[]> {
    return [...new Set(productIds)].filter((id) => this.state.references[`produto:${scopeKey(scope)}:${id}`] !== true);
  }

  async getSettings(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope): Promise<{ acceptanceRequired: boolean }> {
    return { acceptanceRequired: this.state.settings[scopeKey(scope)] ?? true };
  }

  async saveSettings(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, settings: { acceptanceRequired: boolean }): Promise<void> {
    this.state.settings[scopeKey(scope)] = settings.acceptanceRequired;
  }

  async insertOrder(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: OrderRow): Promise<void> {
    this.state.orders.push({ ...clone(row), ...only(scope) });
  }

  async findOrder(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, id: string, visibility: OrderVisibility): Promise<OrderRow | null> {
    const row = this.state.orders.find((order) => inScope(scope)(order) && order.id === id);
    return row && visible(row, visibility) ? strip(row) : null;
  }

  async listOrders(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, query: ServiceOrderListQuery, visibility: OrderVisibility): Promise<OrderListResult> {
    const base = this.state.orders.filter((order) => inScope(scope)(order) && visible(order, visibility)
      && (!query.technicianMemberId || order.technicianMemberId === query.technicianMemberId)
      && (!query.customerPartyId || order.customerPartyId === query.customerPartyId)
      && (!query.from || businessDateOf(new Date(order.createdAt), this.timeZones.get(scope)) >= query.from)
      && (!query.to || businessDateOf(new Date(order.createdAt), this.timeZones.get(scope)) <= query.to));
    const filtered = base.filter((order) => !query.status || query.status.length === 0 || query.status.includes(order.status));
    const sorted = [...filtered].sort((left, right) => byText(right.createdAt, left.createdAt) || byText(right.id, left.id));
    const offset = query.offset ?? 0;
    const counts = Object.fromEntries(SERVICE_ORDER_STATUSES.map((status) => [status, 0])) as Record<ServiceOrderStatus, number>;
    for (const order of base) counts[order.status] += 1;
    return { rows: sorted.slice(offset, offset + (query.limit ?? 50)).map(strip), total: filtered.length, counts };
  }

  async updateOrder(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: OrderRow, expectedVersion: number): Promise<boolean> {
    const index = this.state.orders.findIndex((order) => inScope(scope)(order) && order.id === row.id && order.version === expectedVersion);
    if (index < 0) return false;
    this.state.orders[index] = { ...clone(row), ...only(scope) };
    return true;
  }

  async listItems(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<ItemRow[]> {
    return this.state.items.filter((item) => inScope(scope)(item) && orderIds.includes(item.orderId))
      .sort((left, right) => byText(left.orderId, right.orderId) || left.position - right.position || byText(left.id, right.id)).map(strip);
  }

  async insertItems(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, items: readonly ItemRow[]): Promise<void> {
    for (const item of items) this.state.items.push({ ...clone(item), ...only(scope) });
  }

  async updateItems(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, items: readonly ItemRow[]): Promise<void> {
    for (const item of items) {
      const index = this.state.items.findIndex((row) => inScope(scope)(row) && row.id === item.id && row.orderId === item.orderId);
      if (index >= 0) this.state.items[index] = { ...clone(item), ...only(scope) };
    }
  }

  async deleteItems(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string, ids: readonly string[]): Promise<void> {
    this.state.items = this.state.items.filter((item) => !(inScope(scope)(item) && item.orderId === orderId && ids.includes(item.id)));
  }

  async nextEventSeq(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string): Promise<number> {
    return this.state.events.filter((event) => inScope(scope)(event) && event.orderId === orderId).reduce((max, event) => Math.max(max, event.seq), 0) + 1;
  }

  async insertEvent(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: EventRow): Promise<void> {
    if (this.state.events.some((event) => inScope(scope)(event) && event.orderId === row.orderId && event.seq === row.seq)) throw uniqueViolation('service_order_events_seq_key');
    this.state.events.push({ ...clone(row), ...only(scope) });
  }

  async listEvents(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string): Promise<EventRow[]> {
    return this.state.events.filter((event) => inScope(scope)(event) && event.orderId === orderId).sort((left, right) => left.seq - right.seq).map(strip);
  }

  async insertTemplate(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: TemplateRow): Promise<void> {
    this.state.templates.push({ ...clone(row), ...only(scope) });
  }

  async listTemplates(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope): Promise<TemplateRow[]> {
    return this.state.templates.filter(inScope(scope)).sort((left, right) => byText(left.name, right.name) || byText(left.id, right.id)).map(strip);
  }

  // `options.lock` (FIX-O12D): a memória não tem trava de linha; o parâmetro só mantém a mesma assinatura do repositório real.
  async findTemplate(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, id: string, _options?: { lock?: boolean }): Promise<TemplateRow | null> {
    const row = this.state.templates.find((template) => inScope(scope)(template) && template.id === id);
    return row ? strip(row) : null;
  }

  async updateTemplate(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: TemplateRow): Promise<void> {
    const index = this.state.templates.findIndex((template) => inScope(scope)(template) && template.id === row.id);
    if (index >= 0) this.state.templates[index] = { ...clone(row), ...only(scope) };
  }

  async upsertAnswers(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, rows: readonly AnswerRow[]): Promise<void> {
    for (const row of rows) {
      const stored = { ...clone(row), value: row.type === 'numero' ? normalizeDecimal(String(row.value)) : row.value, ...only(scope) };
      const index = this.state.answers.findIndex((answer) => inScope(scope)(answer) && answer.orderId === row.orderId && answer.templateId === row.templateId && answer.itemKey === row.itemKey);
      if (index >= 0) this.state.answers[index] = stored;
      else this.state.answers.push(stored);
    }
  }

  async listAnswers(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string): Promise<AnswerRow[]> {
    return this.state.answers.filter((answer) => inScope(scope)(answer) && answer.orderId === orderId)
      .sort((left, right) => byText(left.templateId, right.templateId) || byText(left.itemKey, right.itemKey)).map(strip);
  }

  async insertAttachment(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: AttachmentRow): Promise<void> {
    this.state.attachments.push({ ...clone(row), ...only(scope) });
  }

  async findAttachment(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string, id: string): Promise<AttachmentRow | null> {
    const row = this.state.attachments.find((attachment) => inScope(scope)(attachment) && attachment.orderId === orderId && attachment.id === id);
    return row ? strip(row) : null;
  }

  async findLiveAttachmentBySha(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind, sha256: string): Promise<AttachmentRow | null> {
    const row = this.state.attachments.find((attachment) => inScope(scope)(attachment) && attachment.orderId === orderId && attachment.kind === kind
      && attachment.sha256 === sha256 && attachment.removedAt === null);
    return row ? strip(row) : null;
  }

  async listLiveAttachments(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind): Promise<AttachmentRow[]> {
    return this.state.attachments.filter((attachment) => inScope(scope)(attachment) && attachment.orderId === orderId && attachment.kind === kind && attachment.removedAt === null)
      .sort((left, right) => byText(left.createdAt, right.createdAt) || byText(left.id, right.id)).map(strip);
  }

  async markAttachmentRemoved(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, id: string, actorId: string, at: string): Promise<boolean> {
    const row = this.state.attachments.find((attachment) => inScope(scope)(attachment) && attachment.id === id && attachment.removedAt === null);
    if (!row) return false;
    row.removedAt = at;
    row.removedBy = actorId;
    return true;
  }

  async insertAcceptance(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, row: AcceptanceRow): Promise<void> {
    if (this.state.acceptances.some((acceptance) => inScope(scope)(acceptance) && acceptance.orderId === row.orderId)) throw uniqueViolation('service_order_acceptances_order_key');
    this.state.acceptances.push({ ...clone(row), ...only(scope) });
  }

  async listAcceptances(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<AcceptanceRow[]> {
    return this.state.acceptances.filter((acceptance) => inScope(scope)(acceptance) && orderIds.includes(acceptance.orderId))
      .sort((left, right) => byText(left.orderId, right.orderId) || byText(left.id, right.id)).map(strip);
  }

  async lockOrdersWithLiveAcceptance(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, partyId: string): Promise<string[]> {
    const orders = this.state.orders.filter((order) => inScope(scope)(order) && order.customerPartyId === partyId).map((order) => order.id);
    return this.state.acceptances.filter((acceptance) => inScope(scope)(acceptance) && orders.includes(acceptance.orderId) && acceptance.anonymizedAt === null)
      .map((acceptance) => acceptance.orderId).sort(byText);
  }

  async anonymizeAcceptances(_tx: InMemoryServiceOrderTx, scope: ServiceOrderScope, orderIds: readonly string[], signerName: string, at: string): Promise<number> {
    let count = 0;
    for (const acceptance of this.state.acceptances) {
      if (inScope(scope)(acceptance) && orderIds.includes(acceptance.orderId) && acceptance.anonymizedAt === null) {
        acceptance.signerName = signerName;
        acceptance.signerDocument = null;
        acceptance.anonymizedAt = at;
        count += 1;
      }
    }
    return count;
  }
}

export interface InMemoryServiceOrderBackend extends ServiceOrderBackend<InMemoryServiceOrderTx> {
  readonly repository: InMemoryServiceOrderRepository;
}

/**
 * F5-E3: `execution` liga peças/mão de obra/agenda (memória); `around` embrulha cada transação (o estoque em memória
 * desfaz junto com a OS quando o trabalho falha).
 */
export interface InMemoryServiceOrderBackendOptions {
  execution?: ServiceOrderExecutionHooks<InMemoryServiceOrderTx>;
  around?: <T>(work: () => Promise<T>) => Promise<T>;
}

export function inMemoryServiceOrderBackend(options: InMemoryServiceOrderBackendOptions = {}): InMemoryServiceOrderBackend {
  const repository = new InMemoryServiceOrderRepository();
  let queue: Promise<unknown> = Promise.resolve();
  return {
    repository,
    ...(options.execution ? { execution: options.execution } : {}),
    transaction<T>(scope: ServiceOrderScope, work: (tx: InMemoryServiceOrderTx) => Promise<T>): Promise<T> {
      const run = async () => {
        const snapshot = clone(repository.state);
        try {
          const body = () => work({ scope: only(scope), inMemory: true });
          return await (options.around ? options.around(body) : body());
        } catch (error) {
          repository.state = snapshot;
          throw error;
        }
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
