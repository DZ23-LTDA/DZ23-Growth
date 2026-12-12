import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-F1: notas recebidas (distribuição DF-e pelo `open_notas_br`), recurso `fiscal_received`. Decide pelo perfil ANTES
 * de qualquer leitura (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - listar e ver o detalhe: fiscal_received: ver (comprador, financeiro, contador, somente leitura, dono, admin);
 *   - capturar agora: fiscal_received: editar — respeita o intervalo mínimo da fonte (429 com Retry-After); nunca
 *     manifesta (a manifestação é a F2, com prévia e confirmação).
 * F4-F2: manifestação do destinatário (REQ-F4-013):
 *   - prévia e manifestação: fiscal_received: editar (ANTES de ler o corpo); conclusiva só por pessoa, com prévia e
 *     confirmação vinculada ao previewHash; fora do prazo → 409 com o prazo e a fonte;
 *   - histórico e download do XML guardado: fiscal_received: ver;
 *   - ciência automática por estabelecimento: fiscal_setup: ver; ligar/desligar: fiscal_setup: aprovar (PEND-34).
 * Recebida de outra empresa → 404 (RLS).
 */
const NOTE = 'F4-F1: notas recebidas da empresa (RLS); recebida de outra empresa → 404.';
const MANIFEST = 'F4-F2: manifestação do destinatário (NT 2020.001; Ajuste SINIEF 07/05 cl. 15-A a 15-C); recebida de outra empresa → 404.';

export const fiscalReceivedRouteAccess: RouteAccessFragment = {
  name: 'f4-notas-recebidas',
  routes: {
    'GET /api/fiscal/v2/received': deny([['fiscal_received', 'view']], `${NOTE} Contadores "a manifestar" e "vence em 7 dias".`),
    'GET /api/fiscal/v2/received/:id': deny([['fiscal_received', 'view']], NOTE),
    'GET /api/fiscal/v2/received/suppliers': deny([['fiscal_received', 'view']],
      'F4-SRV-TELAS: IBS/CBS das recebidas por fornecedor no período, só autorizadas com XML guardado (lido do XML; informativo).'),
    'POST /api/fiscal/v2/received/capture': deny([['fiscal_received', 'edit']],
      'F4-F1: captura agora pelo cursor do estabelecimento; intervalo mínimo da fonte (NT 2015.002 §3.5) → 429; nenhuma manifestação.'),
    'GET /api/fiscal/v2/received/capture-targets': deny([['fiscal_received', 'edit']],
      'FIX-O13: estabelecimentos ativos (id, CNPJ, matriz) que a captura consulta, para quem manifesta sem ver as configurações fiscais.'),
    'GET /api/fiscal/v2/received/:id/manifestation/preview': deny([['fiscal_received', 'edit']],
      `${MANIFEST} Prévia com o prazo e a fonte, a sequência e o previewHash.`),
    'POST /api/fiscal/v2/received/:id/manifestation': deny([['fiscal_received', 'edit']],
      `${MANIFEST} Confirmação vinculada ao previewHash; "registrado" só com o protocolo do evento; conclusiva só por pessoa.`),
    'GET /api/fiscal/v2/received/:id/manifestations': deny([['fiscal_received', 'view']], `${MANIFEST} Histórico com protocolo.`),
    'GET /api/fiscal/v2/received/:id/downloads/:fileId': deny([['fiscal_received', 'view']],
      'F4-F2: link curto do XML guardado da nota recebida (xml_recebido ou xml_evento), pelo recurso fiscal_received.'),
    'GET /api/fiscal/v2/received/settings/:establishmentId': deny([['fiscal_setup', 'view']],
      'F4-F2: ciência automática das notas recebidas do estabelecimento (padrão desligada, PEND-34).'),
    'PUT /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge': deny([['fiscal_setup', 'approve']],
      'F4-F2: liga/desliga a ciência automática (só ciência, nunca conclusiva); decisão da dona (PEND-34), com prévia.'),
  },
};
