import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B6: ficha técnica versionada e produção simples (ADR-0007 §2.2, §2.9 (f), §2.10). Tudo decide pelo perfil ANTES do
 * corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Só a empresa da sessão (RLS). A ficha é da empresa (sem
 * unidade); a ordem de produção é do depósito: depósito de unidade fora do acesso do usuário some da leitura e dá 404 na
 * escrita, igual ao inexistente (o dono vê todas as unidades; membro sem unidade só vê depósito sem unidade).
 * Significado das ações (F5-A1): editar = ficha técnica; criar = ordem de produção (rascunho, prévia, conclusão);
 * excluir = cancela produção em rascunho; aprovar = estorna a produção concluída (regra 6: prévia + previewHash). Custo
 * (estimado e real) só para quem pode ver custo (R-F5-08).
 */
const UNIT = 'F5-B6: só depósitos da empresa e das unidades do usuário; de outra empresa ou unidade → 404.';
const COST = 'Custo só com inventory.edit, purchases.view ou leitura do financeiro sem "só os seus" (R-F5-08, R-F5-20).';
const BOM = 'F5-B6: ficha técnica da empresa (sem unidade); de outra empresa → 404.';

export const inventoryProductionRouteAccess: RouteAccessFragment = {
  name: 'f5-producao',
  routes: {
    'GET /api/inventory/v2/boms': deny([['inventory', 'view']], `${BOM} product_id, versão DESC, id DESC.`),
    'GET /api/inventory/v2/boms/:id': deny([['inventory', 'view']], BOM),
    'POST /api/inventory/v2/boms': deny([['inventory', 'edit']], `${BOM} Versão nova idempotente; componente = produto → 422 BOM_SELF_REFERENCE; ciclo → 422 BOM_CYCLE.`),
    'GET /api/inventory/v2/production-orders': deny([['inventory', 'view']], `${UNIT} created_at DESC, id DESC. ${COST}`),
    'GET /api/inventory/v2/production-orders/:id': deny([['inventory', 'view']], `${UNIT} ${COST}`),
    'POST /api/inventory/v2/production-orders': deny([['inventory', 'create']], `${UNIT} Idempotente; sem ficha vigente → 409 PRODUCTION_BOM_MISSING.`),
    'GET /api/inventory/v2/production-orders/:id/preview': deny([['inventory', 'create']], `${UNIT} Custo estimado fora do previewHash. ${COST}`),
    'POST /api/inventory/v2/production-orders/:id/complete': deny([['inventory', 'create']], `${UNIT} previewHash velho → 409 INVENTORY_PREVIEW_STALE; consumos e acabado na mesma transação.`),
    'POST /api/inventory/v2/production-orders/:id/cancel': deny([['inventory', 'delete']], `${UNIT} Só rascunho.`),
    'GET /api/inventory/v2/production-orders/:id/reverse-preview': deny([['inventory', 'approve']], `${UNIT} ${COST}`),
    'POST /api/inventory/v2/production-orders/:id/reverse': deny([['inventory', 'approve']], `${UNIT} Pelo valor exato, uma vez; previewHash velho → 409 INVENTORY_PREVIEW_STALE.`),
  },
};
