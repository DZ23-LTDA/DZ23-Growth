import { createReleaseGates } from '../../api/src/fiscal/release-gates/index.js';

/**
 * Trava da Reforma que ainda não começou, para o teste que emite com o relógio real e prova outra coisa (cancelamento, arquivo, envio,
 * vínculo). A trava de verdade tem prova própria em `r27-trava-*`; a produção só usa `productionReleaseGates`.
 */
export const gatesBeforeReform = createReleaseGates({ formato: 'dz23-liberacao-fiscal/1', vigoraDesde: '2099-01-01', modelos: ['nfe'], liberacoes: [] });
