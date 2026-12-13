/**
 * F4-M5 (REQ-F4-112; adendo DEC-69, Parte M): NFCom (modelo 62) a partir do ciclo de contrato — cadastros fiscais
 * próprios (perfil por serviço, assinante por contrato), enriquecedor do ciclo, construtor do corpo do `open_notas_br` e o
 * compositor da D4. Rotas em `plugins/fiscal-telecom.ts`; emitir é o `POST /api/fiscal/v2/documents` da D4 com
 * `origin: { kind: 'contrato_ciclo', id: '<contrato>:<ciclo>' }` e `type: 'nfcom'`.
 */
export * from './nfcom.types.js';
export * from './nfcom-profile.repository.js';
export * from './nfcom-setup.service.js';
export * from './nfcom-origin.enricher.js';
export * from './nfcom-document.builder.js';
export * from './nfcom-composer.js';
