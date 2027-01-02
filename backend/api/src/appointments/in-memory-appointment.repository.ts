/**
 * F5-E2: repositório da agenda em memória (testes e app sem banco). Imita o que o banco garante:
 * - a restrição de exclusão `appointments_professional_no_overlap` (23P01 com o nome dela) para `agendado`/`confirmado`,
 *   intervalo `[início, fim)`, por empresa e profissional — inclusive quando o serviço pula a conferência prévia
 *   (`skipNextOverlapPrechecks`, para provar que a recusa do "banco" vira o mesmo 409);
 * - a chave única de repetição (23505 em `appointment_requests_key_key`);
 * - transação tudo-ou-nada (o estado volta se o trabalho falhar).
 */
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../shared/src/business-date.js';
import { APPOINTMENT_OVERLAP_CONSTRAINT, APPOINTMENT_REQUEST_KEY_CONSTRAINT, isBlockingStatus } from './appointment.types.js';

import type { ReachableParty } from '../parties/party-reach.js';
import type {
  AppointmentBackend,
  AppointmentListFilter,
  AppointmentRepository,
  AppointmentRequestRow,
  AppointmentRow,
  AppointmentUpdate,
  AppointmentVisibility,
  BusyRow,
  TimeOffRow,
  WorkingHoursRow,
} from './appointment.repository.js';
import type { AppointmentScope } from './appointment.types.js';

export interface InMemoryAppointmentTx {
  readonly inMemory: true;
}

interface ServiceOrderRef {
  id: string;
  technicianMemberId: string | null;
  vendorMemberId: string | null;
  /** FIX-O10C: estado da OS (padrão `aberta`). */
  status?: string;
}

interface CompanyState {
  appointments: AppointmentRow[];
  requests: AppointmentRequestRow[];
  workingHours: Map<string, WorkingHoursRow>;
  timeOff: TimeOffRow[];
}

const keyOf = (scope: AppointmentScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const ms = (iso: string) => Date.parse(iso);

function databaseError(code: string, constraint: string, message: string): Error {
  return Object.assign(new Error(message), { code, constraint });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryAppointmentRepository implements AppointmentRepository<InMemoryAppointmentTx> {
  /** Pula as próximas N conferências prévias (simula a corrida: só a "restrição do banco" decide; a releitura vê). */
  skipNextOverlapPrechecks = 0;
  private companies = new Map<string, CompanyState>();
  private readonly parties = new Set<string>();
  private readonly members = new Set<string>();
  private readonly units = new Set<string>();
  private readonly serviceOrders = new Map<string, ServiceOrderRef>();
  private readonly timeZones = new Map<string, string>();
  /** Correção O8 (P-E6-a): nome (cadastro de usuários) e unidades com vínculo ativo de cada pessoa. */
  private readonly memberProfiles = new Map<string, { name: string | null; businessUnitIds: readonly string[] }>();
  /** Correção O8 (P-E6-b): oportunidades do funil (não apagadas) por empresa. */
  private readonly opportunities = new Set<string>();

  /**
   * Pessoa ativa da empresa (o vínculo que o Postgres lê em company_memberships/tenant_memberships). Correção O8: `name` e
   * `businessUnitIds` (vínculos ativos de unidade); chamar de novo atualiza o que foi informado.
   */
  addMember(scope: AppointmentScope, id: string, profile: { name?: string | null; businessUnitIds?: readonly string[] } = {}): void {
    const key = `${keyOf(scope)}\u0000${id}`;
    this.members.add(key);
    const current = this.memberProfiles.get(key) ?? { name: null, businessUnitIds: [] };
    this.memberProfiles.set(key, {
      name: profile.name !== undefined ? profile.name : current.name,
      businessUnitIds: profile.businessUnitIds !== undefined ? [...profile.businessUnitIds] : current.businessUnitIds,
    });
  }

  addOpportunity(scope: AppointmentScope, id: string): void {
    this.opportunities.add(`${keyOf(scope)}\u0000${id}`);
  }

  addParty(scope: AppointmentScope, id: string): void {
    this.parties.add(`${keyOf(scope)}\u0000${id}`);
  }

  addBusinessUnit(scope: AppointmentScope, id: string): void {
    this.units.add(`${keyOf(scope)}\u0000${id}`);
  }

  addServiceOrder(scope: AppointmentScope, order: ServiceOrderRef): void {
    this.serviceOrders.set(`${keyOf(scope)}\u0000${order.id}`, { ...order });
  }

  setCompanyTimeZone(scope: AppointmentScope, timeZone: string): void {
    this.timeZones.set(keyOf(scope), timeZone);
  }

  /** Foto do estado para a transação tudo-ou-nada. */
  snapshot(): Map<string, CompanyState> {
    return clone(this.companies);
  }

  restore(state: Map<string, CompanyState>): void {
    this.companies = state;
  }

  private state(scope: AppointmentScope): CompanyState {
    const key = keyOf(scope);
    let state = this.companies.get(key);
    if (!state) {
      state = { appointments: [], requests: [], workingHours: new Map(), timeOff: [] };
      this.companies.set(key, state);
    }
    return state;
  }

  private visible(row: AppointmentRow, visibility: AppointmentVisibility): boolean {
    if (visibility.ownerId !== null && row.professionalMemberId !== visibility.ownerId) return false;
    if (visibility.unitIds !== null && row.businessUnitId !== null && !visibility.unitIds.includes(row.businessUnitId)) return false;
    return true;
  }

  private assertNoOverlap(scope: AppointmentScope, row: AppointmentRow): void {
    if (!isBlockingStatus(row.status)) return;
    const clash = this.state(scope).appointments.some((other) => other.id !== row.id && other.professionalMemberId === row.professionalMemberId
      && isBlockingStatus(other.status) && ms(other.startsAt) < ms(row.endsAt) && ms(row.startsAt) < ms(other.endsAt));
    if (clash) throw databaseError('23P01', APPOINTMENT_OVERLAP_CONSTRAINT, 'conflicting key value violates exclusion constraint');
  }

  /** FIX-O19D: em memória não há concorrência real (uma transação por vez); a fila do banco não tem o que imitar. */
  async lockRequestKey(_tx: InMemoryAppointmentTx, _scope: AppointmentScope, _keyHash: string): Promise<void> {
    return undefined;
  }

  async findRequest(_tx: InMemoryAppointmentTx, scope: AppointmentScope, keyHash: string): Promise<AppointmentRequestRow | null> {
    const found = this.state(scope).requests.find((row) => row.keyHash === keyHash);
    return found ? { ...found } : null;
  }

  async insertRequest(_tx: InMemoryAppointmentTx, scope: AppointmentScope, row: AppointmentRequestRow): Promise<void> {
    const state = this.state(scope);
    if (state.requests.some((existing) => existing.keyHash === row.keyHash)) {
      throw databaseError('23505', APPOINTMENT_REQUEST_KEY_CONSTRAINT, 'duplicate key value violates unique constraint');
    }
    state.requests.push({ ...row });
  }

  async professionalIsMember(_tx: InMemoryAppointmentTx, scope: AppointmentScope, memberId: string): Promise<boolean> {
    return this.members.has(`${keyOf(scope)}\u0000${memberId}`);
  }

  async findCustomer(_tx: InMemoryAppointmentTx, scope: AppointmentScope, partyId: string): Promise<ReachableParty | null> {
    return this.parties.has(`${keyOf(scope)}\u0000${partyId}`) ? { id: partyId } : null;
  }

  async businessUnitExists(_tx: InMemoryAppointmentTx, scope: AppointmentScope, unitId: string): Promise<boolean> {
    return this.units.has(`${keyOf(scope)}\u0000${unitId}`);
  }

  async serviceOrderVisible(_tx: InMemoryAppointmentTx, scope: AppointmentScope, orderId: string, ownerId: string | null): Promise<boolean> {
    const order = this.serviceOrders.get(`${keyOf(scope)}\u0000${orderId}`);
    if (!order) return false;
    return ownerId === null || order.technicianMemberId === ownerId || order.vendorMemberId === ownerId;
  }

  async serviceOrderStatus(_tx: InMemoryAppointmentTx, scope: AppointmentScope, orderId: string): Promise<string | null> {
    const order = this.serviceOrders.get(`${keyOf(scope)}\u0000${orderId}`);
    return order ? order.status ?? 'aberta' : null;
  }

  async companyTimeZone(_tx: InMemoryAppointmentTx, scope: AppointmentScope): Promise<string> {
    return this.timeZones.get(keyOf(scope)) ?? DEFAULT_BUSINESS_TIME_ZONE;
  }

  async insertAppointment(_tx: InMemoryAppointmentTx, scope: AppointmentScope, row: AppointmentRow): Promise<void> {
    this.assertNoOverlap(scope, row);
    this.state(scope).appointments.push({ ...row });
  }

  async findAppointment(_tx: InMemoryAppointmentTx, scope: AppointmentScope, id: string, visibility: AppointmentVisibility): Promise<AppointmentRow | null> {
    const found = this.state(scope).appointments.find((row) => row.id === id);
    return found && this.visible(found, visibility) ? { ...found } : null;
  }

  async updateAppointment(_tx: InMemoryAppointmentTx, scope: AppointmentScope, row: AppointmentUpdate, expectedVersion: number): Promise<boolean> {
    const state = this.state(scope);
    const index = state.appointments.findIndex((existing) => existing.id === row.id && existing.version === expectedVersion);
    if (index < 0) return false;
    // Só os campos que o UPDATE do Postgres grava (FIX-F5-O2: tipo restrito).
    const next: AppointmentRow = { ...state.appointments[index]!, startsAt: row.startsAt, endsAt: row.endsAt, status: row.status,
      outsideWorkingHours: row.outsideWorkingHours, version: row.version, updatedAt: row.updatedAt, updatedBy: row.updatedBy };
    this.assertNoOverlap(scope, next);
    state.appointments[index] = next;
    return true;
  }

  async listAppointments(_tx: InMemoryAppointmentTx, scope: AppointmentScope, filter: AppointmentListFilter, visibility: AppointmentVisibility): Promise<AppointmentRow[]> {
    return this.state(scope).appointments
      .filter((row) => ms(row.startsAt) < ms(filter.to) && ms(row.endsAt) > ms(filter.from))
      .filter((row) => filter.professionalMemberId === undefined || row.professionalMemberId === filter.professionalMemberId)
      .filter((row) => !filter.status || filter.status.length === 0 || filter.status.includes(row.status))
      .filter((row) => this.visible(row, visibility))
      .sort((a, b) => ms(a.startsAt) - ms(b.startsAt) || compare(a.professionalMemberId, b.professionalMemberId) || compare(a.id, b.id))
      .map((row) => ({ ...row }));
  }

  async findBlockingOverlap(_tx: InMemoryAppointmentTx, scope: AppointmentScope, professionalMemberId: string, startsAt: string, endsAt: string, excludeId: string | null): Promise<BusyRow | null> {
    if (this.skipNextOverlapPrechecks > 0) {
      this.skipNextOverlapPrechecks -= 1;
      return null;
    }
    return (await this.busyOf(scope, professionalMemberId, startsAt, endsAt)).find((row) => row.id !== excludeId) ?? null;
  }

  async listBusy(_tx: InMemoryAppointmentTx, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<BusyRow[]> {
    return this.busyOf(scope, professionalMemberId, from, to);
  }

  private async busyOf(scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<BusyRow[]> {
    return this.state(scope).appointments
      .filter((row) => row.professionalMemberId === professionalMemberId && isBlockingStatus(row.status) && ms(row.startsAt) < ms(to) && ms(row.endsAt) > ms(from))
      .sort((a, b) => ms(a.startsAt) - ms(b.startsAt) || compare(a.id, b.id))
      .map((row) => ({ id: row.id, startsAt: row.startsAt, endsAt: row.endsAt }));
  }

  async getWorkingHours(_tx: InMemoryAppointmentTx, scope: AppointmentScope, professionalMemberId: string): Promise<WorkingHoursRow | null> {
    const found = this.state(scope).workingHours.get(professionalMemberId);
    return found && found.intervals.length > 0 ? clone(found) : null;
  }

  async replaceWorkingHours(_tx: InMemoryAppointmentTx, scope: AppointmentScope, professionalMemberId: string, hours: WorkingHoursRow): Promise<void> {
    this.state(scope).workingHours.set(professionalMemberId, clone(hours));
  }

  async listTimeOff(_tx: InMemoryAppointmentTx, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<TimeOffRow[]> {
    return this.state(scope).timeOff
      .filter((row) => row.professionalMemberId === professionalMemberId && ms(row.startsAt) < ms(to) && ms(row.endsAt) > ms(from))
      .sort((a, b) => ms(a.startsAt) - ms(b.startsAt) || compare(a.id, b.id))
      .map((row) => ({ ...row }));
  }

  async insertTimeOff(_tx: InMemoryAppointmentTx, scope: AppointmentScope, row: TimeOffRow): Promise<void> {
    this.state(scope).timeOff.push({ ...row });
  }

  async findTimeOff(_tx: InMemoryAppointmentTx, scope: AppointmentScope, id: string, ownerId: string | null, _lock = true): Promise<TimeOffRow | null> {
    const found = this.state(scope).timeOff.find((row) => row.id === id && (ownerId === null || row.professionalMemberId === ownerId));
    return found ? { ...found } : null;
  }

  async deleteTimeOff(_tx: InMemoryAppointmentTx, scope: AppointmentScope, id: string): Promise<boolean> {
    const state = this.state(scope);
    const before = state.timeOff.length;
    state.timeOff = state.timeOff.filter((row) => row.id !== id);
    return state.timeOff.length < before;
  }

  async listProfessionals(_tx: InMemoryAppointmentTx, scope: AppointmentScope, unitIds: readonly string[] | null): Promise<Array<{ id: string; name: string | null }>> {
    const prefix = `${keyOf(scope)}\u0000`;
    return [...this.members].filter((key) => key.startsWith(prefix))
      .map((key) => ({ id: key.slice(prefix.length), profile: this.memberProfiles.get(key) ?? { name: null, businessUnitIds: [] } }))
      .filter(({ profile }) => unitIds === null || profile.businessUnitIds.length === 0 || profile.businessUnitIds.some((unit) => unitIds.includes(unit)))
      .map(({ id, profile }) => ({ id, name: profile.name }))
      .sort((a, b) => (a.name === null ? 1 : 0) - (b.name === null ? 1 : 0) || compare(a.name ?? '', b.name ?? '') || compare(a.id, b.id));
  }

  async opportunityExists(_tx: InMemoryAppointmentTx, scope: AppointmentScope, opportunityId: string): Promise<boolean> {
    return this.opportunities.has(`${keyOf(scope)}\u0000${opportunityId}`);
  }

  async linkOpportunity(_tx: InMemoryAppointmentTx, scope: AppointmentScope, row: Pick<AppointmentRow, 'id' | 'crmOpportunityId' | 'version' | 'updatedAt' | 'updatedBy'>, expectedVersion: number): Promise<boolean> {
    const state = this.state(scope);
    const index = state.appointments.findIndex((existing) => existing.id === row.id && existing.version === expectedVersion && existing.crmOpportunityId === null);
    if (index < 0) return false;
    state.appointments[index] = { ...state.appointments[index]!, crmOpportunityId: row.crmOpportunityId, version: row.version, updatedAt: row.updatedAt, updatedBy: row.updatedBy };
    return true;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type InMemoryAppointmentBackend = AppointmentBackend<InMemoryAppointmentTx> & { readonly repository: InMemoryAppointmentRepository };

export function inMemoryAppointmentBackend(repository = new InMemoryAppointmentRepository()): InMemoryAppointmentBackend {
  const tx: InMemoryAppointmentTx = Object.freeze({ inMemory: true as const });
  return {
    repository,
    async transaction<T>(_scope: AppointmentScope, work: (transaction: InMemoryAppointmentTx) => Promise<T>): Promise<T> {
      const before = repository.snapshot();
      try {
        return await work(tx);
      } catch (error) {
        repository.restore(before);
        throw error;
      }
    },
  };
}
