/**
 * F4-G1: arquivo fiscal imutável (XML autorizado, XML de eventos e PDF) guardado pelo DZ23, com guarda legal e recusa
 * de apagar. Rotas em `plugins/fiscal-files.ts`; rotina `arquivo-fiscal-pendente` em `archive-pending.job.ts`.
 */
export * from './archive.types.js';
export * from './archive.repository.js';
export * from './in-memory-archive.repository.js';
export * from './archive.service.js';
export * from './xml-inspector.js';
