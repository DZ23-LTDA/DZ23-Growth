import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-E3: inutilização de numeração da NF-e e da NFC-e (só onde o serviço existe; CT-e e MDF-e recusam com
 * FISCAL_VOID_NOT_AVAILABLE e a fonte). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver o histórico, a disponibilidade e as lacunas da série: fiscal: ver (leitura; as lacunas só leem o emissor);
 *   - prévia e inutilizar: fiscal: excluir — pelos perfis prontos, só dono e administrador (A1). A prévia traz as
 *     consequências, a disponibilidade do emissor e o previewHash da confirmação vinculada (regra 6); inutilizar exige
 *     justificativa (15–255), previewHash e idempotencyKey (mesma chave + mesmo pedido = o mesmo resultado).
 * A inutilização é da EMPRESA (não há dono de operação de origem): perfil "só os seus" → 403 FISCAL_VOID_OWN_ONLY.
 * Só a empresa da sessão (RLS); inutilização de outra empresa não aparece.
 */
const VOID = 'F4-E3 (regra 6): inutilizar só com prévia + previewHash; "homologada" só com o protocolo; recusa faixa com nota viva (409 FISCAL_VOID_RANGE_HAS_DOCUMENT) e faixa sobreposta (409 FISCAL_VOID_RANGE_OVERLAP).';

export const fiscalNumberVoidRouteAccess: RouteAccessFragment = {
  name: 'f4-inutilizacao',
  routes: {
    'GET /api/fiscal/v2/number-voids': deny([['fiscal', 'view']], 'F4-E3: histórico de inutilizações da empresa (só a empresa da sessão).'),
    'GET /api/fiscal/v2/number-voids/availability': deny([['fiscal', 'view']], 'F4-E3: o emissor ainda faz inutilização deste modelo? (capacidade e data final; nunca chutada).'),
    'GET /api/fiscal/v2/number-voids/gaps': deny([['fiscal', 'view']], 'F4-E3: lacunas da série informadas pelo emissor (a numeração é do emissor).'),
    'POST /api/fiscal/v2/number-voids/preview': deny([['fiscal', 'delete']], 'F4-E3: prévia (consequências, disponibilidade, notas vivas, sobreposição, previewHash).'),
    'POST /api/fiscal/v2/number-voids': deny([['fiscal', 'delete']], VOID),
  },
};
