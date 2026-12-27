import type { GenerationGate } from '../../api/src/billing/index.js';

/** Empresa com a assinatura do DZ23 em dia: as rotinas agendadas geram normal. */
export const assinaturaEmDia: GenerationGate = { begin: async () => ({ holding: false, blocks: () => false }) };
