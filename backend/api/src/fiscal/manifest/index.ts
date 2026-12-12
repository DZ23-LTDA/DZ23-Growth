/**
 * F4-M3 (adendo DEC-69, REQ-F4-109): manifesto (origem do MDF-e, modelo 58), leitor de origem e compositor para a
 * emissão da D4 (sem imposto), eventos de encerramento (110112) e inclusão de condutor (110114) pela porta do provedor,
 * e a rotina `manifestos-abertos` (alerta do sino). Rotas em `plugins/fiscal-manifests.ts`; frota em `fiscal/fleet/*`.
 */
export * from './manifest.types.js';
export * from './manifest.repository.js';
export * from './in-memory-manifest.repository.js';
export * from './manifest.service.js';
export * from './mdfe-origin-reader.js';
export * from './mdfe-document.builder.js';
export * from './mdfe-composer.js';
export * from './mdfe-events.service.js';
export * from './open-manifests.job.js';
