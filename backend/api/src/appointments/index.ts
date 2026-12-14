/**
 * F5-E2: agenda tipada (domínio). `createAppointmentService` monta o serviço sobre o backend (Postgres pelo
 * `postgresAppointmentBackend(app.database)` ou em memória pelo `inMemoryAppointmentBackend()`).
 *
 * Porta para a E3 (OS → agenda): `AppointmentService.create(ctx, { …, serviceOrderId }, idempotencyKey)` grava o
 * agendamento ligado à OS (FK composta para `service_orders`); conflito → o mesmo 409 APPOINTMENT_PROFESSIONAL_CONFLICT.
 */
import { AppointmentService } from './appointment.service.js';

import type { AppointmentDependencies } from './appointment.service.js';

export * from './appointment.types.js';
export { AppointmentService, canonicalJson, parseInstant } from './appointment.service.js';
export type { AppointmentDependencies } from './appointment.service.js';
export { addDays, coverageOf, dayBounds, freeSlots, isCalendarDate, mergeIntervals, overlaps, validateWorkingIntervals, weekdayOf, workingWindows } from './availability.js';
export type { CoverageResult, TimeInterval } from './availability.js';
export { PostgresAppointmentRepository, postgresAppointmentBackend } from './appointment.repository.js';
export type {
  AppointmentBackend,
  AppointmentListFilter,
  AppointmentRepository,
  AppointmentRequestOperation,
  AppointmentRequestRow,
  AppointmentRow,
  AppointmentUpdate,
  AppointmentVisibility,
  BusyRow,
  TimeOffRow,
  WorkingHoursRow,
} from './appointment.repository.js';
export { InMemoryAppointmentRepository, inMemoryAppointmentBackend } from './in-memory-appointment.repository.js';
export type { InMemoryAppointmentBackend, InMemoryAppointmentTx } from './in-memory-appointment.repository.js';

export function createAppointmentService<Tx>(deps: AppointmentDependencies<Tx>): AppointmentService<Tx> {
  return new AppointmentService(deps);
}
