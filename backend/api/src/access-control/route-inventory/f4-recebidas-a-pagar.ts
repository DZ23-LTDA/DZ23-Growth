import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-F3 (REQ-F4-014) e F4-H4 (REQ-F4-060/061): conta a pagar sugerida da nota recebida e o vínculo nota × liquidação. Tudo
 * decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver a sugestão: notas recebidas (fiscal_received): ver;
 *   - lançar a conta: notas recebidas: criar E contas a pagar (finance_payables): criar — as duas, porque a rota grava o
 *     título da F3 (uma conta por nota; 409 PAYABLE_ALREADY_CREATED);
 *   - vínculo nota × liquidação: notas fiscais (fiscal): ver; "só os seus" recebe 403 ACCESS_OWN_ONLY (o título é da empresa);
 *   - importar produtos da nota (FIX-O8): prévia com notas recebidas: ver E produtos (products): ver; confirmar com notas recebidas: criar
 *     E produtos: criar — cria/vincula no catálogo, sem tocar em estoque (F5); "só os seus" em qualquer dos dois → 403 ACCESS_OWN_ONLY.
 * Só a empresa da sessão (RLS forçada em fiscal_settlement_links e nas tabelas da F3).
 */
const CREATE = 'F4-F3: grava o título a pagar pelo razão da F3 (origem nota_recebida) e liga à nota; outra chave → 409 PAYABLE_ALREADY_CREATED.';
const LINKS = 'F4-H4: perfil "só os seus" recebe 403 ACCESS_OWN_ONLY (falha fechada).';
const IMPORT = 'FIX-O8: catálogo + notas recebidas; idempotente (idempotencyKey) e vinculado à prévia (previewHash); sem estoque (F5).';

export const fiscalReceivedPayablesRouteAccess: RouteAccessFragment = {
  name: 'f4-recebidas-a-pagar',
  routes: {
    'GET /api/fiscal/v2/received/:id/payable-suggestion': deny([['fiscal_received', 'view']]),
    'POST /api/fiscal/v2/received/:id/payable': deny([['fiscal_received', 'create'], ['finance_payables', 'create']], CREATE),
    'GET /api/fiscal/v2/documents/:id/settlement-links': deny([['fiscal', 'view']], LINKS),
    'GET /api/fiscal/v2/received/:id/product-import': deny([['fiscal_received', 'view'], ['products', 'view']], IMPORT),
    'POST /api/fiscal/v2/received/:id/product-import': deny([['fiscal_received', 'create'], ['products', 'create']], IMPORT),
  },
};
