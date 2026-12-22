/**
 * F5-D4: maquininha/TEF do PDV por porta (`CardTerminalProvider`), adaptador do simulador, serviço com reconciliação pela
 * chave idempotente, rotina `reconsulta-tef` e saúde. Ver o README da F5-D4 para o que um provedor real precisa atender.
 */
export * from './card-terminal.port.js';
export * from './card-fee.js';
export * from './tef.types.js';
export * from './tef-env.js';
export * from './tef.repository.js';
export * from './tef.service.js';
export * from './tef-simulator.adapter.js';
export { TEF_RECHECK_EVERY_MS, TEF_RECHECK_JOB, createTefRecheckJob, defaultTefRecheckRuntime, tefEnvOf, tefRecheckOperationsJob } from './tef-recheck.job.js';
export type { TefRecheckRuntime } from './tef-recheck.job.js';
export { tefHealthEntry } from './tef.health.js';
