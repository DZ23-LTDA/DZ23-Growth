import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D3: venda do PDV v2 (ADR-0008 §2.2, §2.3, §2.6; plano da F5, tarefa D3). Tudo decide pelo perfil ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_* antes de qualquer leitura que revele existência.
 *   - vender e prévia da venda: caixa (pos): criar, no turno que a pessoa abriu ("só os seus"; turno alheio → 404 igual ao
 *     inexistente, conferido SOB a trava do turno);
 *   - ver a lista e o detalhe: caixa (pos): ver; "só os seus" vê só as vendas dos turnos que abriu (venda alheia → 404);
 *   - prévia do cancelamento e cancelar (estornar) venda: caixa (pos): EXCLUIR (`pos.delete`, ADR-0008 §2.2), com prévia e
 *     previewHash (regra 6); "só os seus" só vendas do próprio turno.
 * Só a empresa da sessão e as unidades da sessão (RLS + filtro explícito; lista de unidades vazia = só registros sem unidade);
 * venda, turno ou terminal de outra empresa → 404 igual ao inexistente.
 */
const OWN = 'F5-D3: "só os seus" pelo dono do turno (ADR-0008 H13); alheio ou de outra empresa → 404 igual ao inexistente.';

export const posSaleV2RouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-venda',
  routes: {
    'POST /api/pos/v2/sales/preview': deny([['pos', 'create']], `${OWN} Totais e disponível calculados no servidor (nada gravado).`),
    'POST /api/pos/v2/sales': deny([['pos', 'create']], `${OWN} Chave derivada pos-v2:<deviceId>:<clientSaleId> com impressão digital (outro corpo → 409 POS_IDEMPOTENCY_CONFLICT).`),
    'GET /api/pos/v2/sales': deny([['pos', 'view']], `${OWN} Lista paginada em ordem estável (created_at DESC, id DESC); a do "só os seus" vem filtrada.`),
    'GET /api/pos/v2/sales/:id': deny([['pos', 'view']], OWN),
    'GET /api/pos/v2/sales/:id/receipt': deny([['pos', 'view']], `${OWN} FIX-F6-FINAL: comprovante; o nome do cliente só para quem vê clientes, CPF sempre mascarado.`),
    'GET /api/pos/v2/terminals/:id/receipt-header': deny([['pos', 'view']], 'FIX-F6-FINAL: nome, documento e endereço da empresa e o fuso, para imprimir sem internet; terminal de outra empresa ou unidade → 404.'),
    'POST /api/pos/v2/sales/:id/receipt/prints': deny([['pos', 'view']], `${OWN} FIX-F6-FINAL: imprimir não muda a venda; grava a trilha e devolve a via.`),
    'GET /api/pos/v2/sales/:id/cancel-preview': deny([['pos', 'delete']], `${OWN} Prévia do estorno (dinheiro devolvido no turno atual, cobranças do cartão a desfazer) e previewHash.`),
    'POST /api/pos/v2/sales/:id/cancel': deny([['pos', 'delete']], `${OWN} Exige previewHash (prévia velha → 409 POS_SALE_PREVIEW_STALE), motivo de 10 a 500 caracteres e idempotencyKey.`),
  },
};
