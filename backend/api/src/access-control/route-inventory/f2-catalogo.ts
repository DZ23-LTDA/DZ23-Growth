import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-B4: API do catálogo e reajuste de preço em lote. Tudo decide pelo perfil em `products`
 * ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Item com dono confere
 * também "só os seus" (lista filtrada pelo dono; detalhe/edição/exclusão negam o item de outro).
 * O reajuste em lote exige editar TODOS os produtos (perfil "só os seus" recebe 403 ACCESS_OWN_ONLY).
 */
export const catalogRouteAccess: RouteAccessFragment = {
  name: 'f2-catalogo',
  routes: {
    'GET /api/catalog/items': deny([['products', 'view']], 'F2-B4: perfil com "só os seus" em produtos vê só os itens dele (lista e total).'),
    'POST /api/catalog/items': deny([['products', 'create']]),
    'GET /api/catalog/items/:id': deny([['products', 'view']], 'F2-B4: depois da ação, confere o dono do item ("só os seus").'),
    'PATCH /api/catalog/items/:id': deny([['products', 'edit']], 'F2-B4: depois da ação, confere o dono do item ("só os seus").'),
    'DELETE /api/catalog/items/:id': deny([['products', 'delete']], 'F2-B4: depois da ação, confere o dono do item ("só os seus").'),
    'POST /api/catalog/items/:id/duplicate': deny([['products', 'create']], 'F2-B4: também precisa ver o item de origem.'),
    'GET /api/catalog/categories': deny([['products', 'view']]),
    'POST /api/catalog/categories': deny([['products', 'create']]),
    'PATCH /api/catalog/categories/:id': deny([['products', 'edit']]),
    'DELETE /api/catalog/categories/:id': deny([['products', 'delete']]),
    'POST /api/catalog/price-adjustments/preview': deny([['products', 'edit']], 'F2-B4: reajuste em lote exige editar todos os produtos (sem "só os seus").'),
    'POST /api/catalog/price-adjustments': deny([['products', 'edit']], 'F2-B4: reajuste em lote exige editar todos os produtos (sem "só os seus").'),
  },
};
