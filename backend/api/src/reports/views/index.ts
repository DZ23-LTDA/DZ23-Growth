/*
 * F6-D1: visões salvas (filtros e comparação de um relatório da biblioteca ou personalizado, sempre com o acesso de quem abre)
 * e a gravação no Postgres das peças da D1 (definições do construtor e visões). Ver ADR-0009 §2.6 e §2.7.
 */
export { InMemoryViewsRepository } from './in-memory-views.repository.js';
export type { InMemoryViewsTx } from './in-memory-views.repository.js';
export { postgresDefinitionsRepository, postgresViewsRepository } from './views.repository.js';
export type { NewView, StoredView, ViewChange, ViewChangeOutcome, ViewCreateOutcome, ViewTarget, ViewsRepository } from './views.repository.js';
export { ReportViewsService, viewCapabilities } from './views.service.js';
export type { ReportViewsServiceOptions, ViewOutput, ViewSharePreview } from './views.service.js';
