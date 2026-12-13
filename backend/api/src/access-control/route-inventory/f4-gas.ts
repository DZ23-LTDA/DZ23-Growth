import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M6: unidade consumidora, leituras do medidor e a prévia da NFGas do ciclo do contrato. Tudo decide pelo perfil ANTES
 * do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Nenhum recurso novo:
 *   - ler unidade e leituras: fiscal: ver;
 *   - gravar a unidade consumidora (instalação e medidor): fiscal_setup: editar;
 *   - registrar leitura (só-inserção, chave de envio): fiscal: criar (lançamento de quem fatura);
 *   - prévia da NFGas: fiscal: criar ("só os seus" pelo dono do contrato).
 * FIX-O9: unidades e leituras são cadastros da empresa inteira (sem dono por registro): na leitura, "só os seus" recebe 403
 * ACCESS_OWN_ONLY (`requireCompanyWideAccess`; escopo em `f4-own-scope.ts`).
 * FIX-O10 (6): registrar leitura também é dado da empresa (alimenta o faturamento): "fiscal: criar só os seus" recebe 403
 * ACCESS_OWN_ONLY (`requireCompanyWideAccess`). A prévia continua "só os seus" pelo dono do contrato.
 * Só a empresa da sessão (RLS). Emitir a NFGas é o `POST /api/fiscal/v2/documents` da D4 (origem `contrato_ciclo`, tipo nfgas).
 */
export const fiscalGasRouteAccess: RouteAccessFragment = {
  name: 'f4-gas',
  routes: {
    'GET /api/fiscal/v2/gas/units': deny([['fiscal', 'view']], 'F4-M6: unidades consumidoras (instalação e medidor) da empresa.'),
    'GET /api/fiscal/v2/gas/units/:id': deny([['fiscal', 'view']], 'F4-M6: unidade consumidora.'),
    'PUT /api/fiscal/v2/gas/contracts/:contractId/unit': deny([['fiscal_setup', 'edit']],
      'F4-M6: grava a unidade consumidora do contrato (regras 520/521/522 do MOC NFGas 1.00g; versão conferida).'),
    'GET /api/fiscal/v2/gas/units/:id/readings': deny([['fiscal', 'view']], 'F4-M6: leituras do medidor da unidade (consumo em 4 casas).'),
    'POST /api/fiscal/v2/gas/units/:id/readings': deny([['fiscal', 'create']],
      'F4-M6: registra a leitura (só-inserção; atual ≥ anterior; anterior = última leitura; chave de envio). Dado da empresa: "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'POST /api/fiscal/v2/gas/nfgas/preview': deny([['fiscal', 'create']],
      'F4-M6 (regra 6): prévia da NFGas do ciclo e da leitura; previewHash, impostos com a fonte e lacunas; nada gravado. "Só os seus" pelo dono do contrato.'),
  },
};
