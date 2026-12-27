import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D6: venda offline do PDV (ADR-0008 §2.6–§2.10; plano da F5, tarefa D6). Tudo decide pelo perfil ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_* antes de qualquer leitura que revele existência.
 *   - registrar o aparelho, heartbeat e enviar a venda da fila: caixa (pos): criar (só com a venda offline ligada na empresa);
 *     a venda do turno de outra pessoa, para quem vê "só os seus" → 403 ACCESS_OWN_ONLY (a rodada daquela sessão para; outra
 *     pessoa com permissão envia);
 *   - desativar o aparelho: caixa (pos): aprovar, da empresa inteira, com motivo;
 *   - ver aparelhos e pendências do caixa: caixa (pos): ver ("só os seus": só as vendas dos turnos que a pessoa abriu);
 *   - prévia da resolução: caixa (pos): editar ou excluir; "baixar agora": editar (custo médio do momento); estornar: excluir
 *     (prévia e previewHash do cancelamento da D3).
 *   - aprovar ou contestar a venda que ficou abaixo da alçada: vendas (sales): aprovar, da empresa inteira, e nunca quem vendeu.
 * Só a empresa da sessão e as unidades da sessão (RLS + filtro explícito; lista de unidades vazia = só registros sem unidade);
 * aparelho, venda offline ou terminal de outra empresa → 404 igual ao inexistente.
 */
const OWN = 'F5-D6: "só os seus" pelo dono do turno da venda (ADR-0008 H13); alheio ou de outra empresa → 404 igual ao inexistente.';

export const posOfflineSyncRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-sincronizacao',
  routes: {
    'POST /api/pos/v2/devices': deny([['pos', 'create']], 'F5-D6: registra o aparelho no terminal (só com offline_sales_enabled); trocar de terminal só com a fila vazia (409 POS_DEVICE_QUEUE_NOT_EMPTY).'),
    'GET /api/pos/v2/devices': deny([['pos', 'view']], 'F5-D6: aparelhos do terminal com o último heartbeat (pendências e venda mais antiga).'),
    'POST /api/pos/v2/devices/:id/heartbeat': deny([['pos', 'create']], 'F5-D6: telemetria do aparelho (pendingCount, oldestSoldAt) a cada 60 s; sem trilha.'),
    'POST /api/pos/v2/devices/:id/deactivate': deny([['pos', 'approve']], 'F5-D6: pos.approve da empresa inteira e motivo (10–500); "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'POST /api/pos/v2/devices/:id/sales': deny([['pos', 'create']], 'F5-D6: venda da fila offline com a chave derivada pos-v2:<deviceId>:<clientSaleId> (a mesma da online); resposta aceita | pendencia_estoque | recusada (recusada fica guardada).'),
    'GET /api/pos/v2/offline-sales': deny([['pos', 'view']], `${OWN} Pendências do caixa em ordem estável (received_at DESC, id DESC).`),
    'GET /api/pos/v2/offline-sales/:id/resolve-preview': deny([['pos', 'edit'], ['pos', 'delete']], `${OWN} Basta editar ou excluir.`),
    'POST /api/pos/v2/offline-sales/:id/stock-now': deny([['pos', 'edit']], `${OWN} Baixa a pendência pelo custo médio do momento; prévia velha → 409 POS_OFFLINE_PREVIEW_STALE.`),
    'POST /api/pos/v2/offline-sales/:id/reverse': deny([['pos', 'delete']], `${OWN} Estorna a venda pendente (prévia e previewHash do cancelamento, motivo de 10 a 500).`),
    'POST /api/pos/v2/offline-sales/:id/approve': deny([['sales', 'approve']], 'SEG-13: aprova a venda sem internet abaixo da alçada; empresa inteira e outra pessoa que não quem vendeu.'),
    'POST /api/pos/v2/offline-sales/:id/contest': deny([['sales', 'approve']], 'SEG-13: contesta a venda sem internet abaixo da alçada, com motivo (10–500); a venda não muda.'),
  },
};
