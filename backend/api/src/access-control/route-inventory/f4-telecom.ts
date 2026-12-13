import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M5: cadastros da NFCom e a prévia da NFCom do ciclo do contrato. Tudo decide pelo perfil ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_*. Nenhum recurso novo:
 *   - ler os cadastros: fiscal: ver (quem monta a nota);
 *   - gravar perfil do serviço e assinante do contrato: fiscal_setup: editar (configuração, como a frota da M3);
 *   - prévia da NFCom: fiscal: criar ("só os seus" pelo dono do contrato; contrato de outra pessoa → 404).
 * FIX-O9: perfis e assinantes são cadastros da empresa inteira (sem dono por registro): na leitura, "só os seus" recebe 403
 * ACCESS_OWN_ONLY (`requireCompanyWideAccess`; escopo em `f4-own-scope.ts`).
 * Só a empresa da sessão (RLS). Emitir a NFCom é o `POST /api/fiscal/v2/documents` da D4 (origem `contrato_ciclo`, tipo nfcom).
 */
export const fiscalTelecomRouteAccess: RouteAccessFragment = {
  name: 'f4-telecom',
  routes: {
    'GET /api/fiscal/v2/telecom/product-profiles': deny([['fiscal', 'view']], 'F4-M5: perfis da NFCom por serviço (cClass, pré-pago, uMed, FUST/FUNTTEL marcado).'),
    'PUT /api/fiscal/v2/telecom/product-profiles/:productId': deny([['fiscal_setup', 'edit']],
      'F4-M5: grava o perfil da NFCom do serviço (versão conferida; cClass 7 dígitos, conferido na tabela oficial na emissão).'),
    'GET /api/fiscal/v2/telecom/subscribers': deny([['fiscal', 'view']], 'F4-M5: assinantes da NFCom por contrato (grupo assinante do MOC NFCom 1.00a).'),
    'PUT /api/fiscal/v2/telecom/subscribers/:contractId': deny([['fiscal_setup', 'edit']], 'F4-M5: grava o assinante do contrato (versão conferida).'),
    'POST /api/fiscal/v2/telecom/nfcom/preview': deny([['fiscal', 'create']],
      'F4-M5 (regra 6): prévia da NFCom do ciclo; previewHash, impostos com a fonte e lacunas (FUST/FUNTTEL pendente_fonte); nada gravado. "Só os seus" pelo dono do contrato.'),
  },
};
