/*
 * F6-E1: envio agendado de relatórios — ocorrências no fuso, autorização vinculada à prévia, reserva antes do provedor e uma
 * entrega por ocorrência e destinatário. A rotina fica em `delivery.job.ts` (importada só pelo worker). Ver ADR-0009 §2.9.
 */
export { InMemoryReportScheduleBackend } from './in-memory-schedule.repository.js';
export { postgresReportScheduleBackend } from './schedule.repository.js';
export type { ReportScheduleBackend, ScheduleMember, StoredDelivery, StoredSchedule } from './schedule.repository.js';
export { definitionSendImpact } from './recipient-reach.js';
export type { DefinitionSendImpact } from './recipient-reach.js';
export { ReportScheduleService, ReportScheduleServiceError, assertReportsAuthorize } from './schedule.service.js';
export type { AuthorizationSummary, ReportDeliveryView, ReportScheduleView, ScheduleCapabilities, ScheduleContext } from './schedule.service.js';
export { readReportsEmailEnv, reportsEmailEnvIssues } from './schedule-env.js';
