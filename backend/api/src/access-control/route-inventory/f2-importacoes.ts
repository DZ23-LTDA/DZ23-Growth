import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-E1: importação por planilha. Toda rota decide pelo perfil ANTES do corpo: `data_imports` com a
 * ação (o envio do arquivo decide no `preParsing`, antes de ler o multipart, e exige também criar em
 * algum destino). Depois, com o lote ou o destino conhecido, confere a ação no recurso de destino
 * (clientes → customers, fornecedores → suppliers, produtos/serviços → products; F3-C7: títulos →
 * finance_receivables OU finance_payables, com a direção de cada linha e o escopo de conta/centro do perfil
 * conferidos na prévia; saldos iniciais → bank_accounts com `edit`) e o dono do lote.
 */
export const importsRouteAccess: RouteAccessFragment = {
  name: 'f2-importacoes',
  routes: {
    'POST /api/imports': deny([['data_imports', 'create']], 'F2-E1: no preParsing, antes de ler o arquivo; depois, create no recurso de destino (customers, suppliers ou products; F3-C7: finance_receivables/finance_payables nos títulos, bank_accounts edit nos saldos iniciais).'),
    'GET /api/imports/:id': deny([['data_imports', 'view']], 'F2-E1: depois, view no recurso de destino do lote e dono do lote ("só os seus").'),
    'GET /api/imports/:id/rows': deny([['data_imports', 'view']], 'F2-E1: depois, view no recurso de destino do lote.'),
    'GET /api/imports/:id/errors.csv': deny([['data_imports', 'view']], 'F2-E1: depois, view no recurso de destino do lote.'),
    'PATCH /api/imports/:id/mapping': deny([['data_imports', 'create']], 'F2-E1: depois, create no recurso de destino do lote.'),
    'POST /api/imports/:id/commit': deny([['data_imports', 'create']], 'F2-E1: depois, create no destino (e edit com duplicateMode=atualizar; registro de outro dono com "só os seus" é pulado). F3-C7: título e saldo inicial nunca são atualizados pela planilha.'),
    'DELETE /api/imports/:id': deny([['data_imports', 'delete']], 'F2-E1: depois, delete no destino; registro que quem pede não pode excluir fica, com o motivo. F3-C7: título pede delete (e approve se houve baixa) na direção; saldo inicial pede bank_accounts edit.'),
    'GET /api/imports/templates/:file': deny([['data_imports', 'view']]),
    'GET /api/legacy-migration-report': deny([['settings', 'edit']], 'F2-FIX16: o que o corte do legado não trouxe (contagem e lista); só quem administra a empresa.'),
  },
};
